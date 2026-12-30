import { clientId, routeId, serviceId, tableId } from '@system-atlas/schema';
import type { Diagnostic, Flow, Node, Step } from '@system-atlas/schema';
import type { FileFacts, FnFact, MountFact, NetFact, RouteFact, SqlFact } from './facts.ts';
import { cmp, isUnder } from './paths.ts';

// link + buildGraph (steps 4 and 5). Always recomputed from facts, never cached.

export interface LinkInput {
  facts: Map<string, FileFacts>; // key = relative posix path
  clientDirs: string[];
  serverDirs: string[];
  moduleOf: (file: string) => string;
  resolveImport: (from: string, spec: string) => string | null;
}

export interface LinkOutput {
  nodes: Node[];
  flows: Flow[];
  diagnostics: Diagnostic[];
  nodesOmitted: number;
}

interface Sym {
  file: string;
  key: string;
}

interface RouteRec {
  method: string;
  fullPath: string;
  file: string;
  line: number;
  statuses: number[];
  sql: SqlFact[];
  appFile: string;
}

const DB_PACKAGES = new Set(['knex', '@prisma/client', 'sequelize']);

// Own-key lookup only: a name like "toString" must not hit Object.prototype (review F6).
function own<T>(rec: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function objectMember(facts: FileFacts, base: string | null | undefined, name: string): string | undefined {
  if (!base) return undefined;
  const key = `${base}.${name}`;
  return own(facts.fns, key) !== undefined ? key : undefined;
}

function requireMember(facts: FileFacts, name: string): string | null | undefined {
  const explicit = own(facts.commonJsMembers, name);
  if (explicit !== undefined) return explicit;
  // exports.default can also represent module.exports itself.
  const named = name === 'default' ? facts.esmDefault : own(facts.exports, name);
  if (named !== undefined) return named;
  return objectMember(facts, facts.commonJsDefault ?? facts.esmDefault, name);
}

function joinPaths(prefix: string, path: string): string {
  const segs = [...prefix.split('/'), ...path.split('/')].filter((s) => s !== '');
  return `/${segs.join('/')}`;
}

function splitPath(path: string): string[] {
  return path.split('/').filter((s) => s !== '');
}

function matchScore(callPath: string, routePath: string): number {
  const a = splitPath(callPath);
  const b = splitPath(routePath);
  if (a.length !== b.length) return -1;
  let exact = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as string;
    const y = b[i] as string;
    if (x === y) exact++;
    else if (!x.startsWith(':') && !y.startsWith(':')) return -1;
  }
  return exact;
}

function compareLoc(a: { file: string; line: number }, b: { file: string; line: number }): number {
  return cmp(a.file, b.file) || a.line - b.line;
}

const MAX_MOUNT_DEPTH = 100;
// hostile repo: routers that mount each other many times fan out exponentially (review R7).
// Run-wide caps, plain counters, fixed traversal order, so the cut is the same on every run.
// MAX_MOUNT_VISITS is a WORK budget (review R8): a visit costs 1 and every mount fact looked at costs 1.
// MAX_ROUTES counts every route fact looked at (dynamic ones too), checked BEFORE any string work.
const MAX_MOUNT_VISITS = 10_000;
const MAX_ROUTES = 20_000;
// MAX_MATCH_WORK (A-12): one unit per client call versus route comparison, per run. About 3 s at the
// measured speed; a realistic app (500 routes x 2,000 calls = 1 million) is far below it.
const MAX_MATCH_WORK = 10_000_000;

export function link(input: LinkInput): LinkOutput {
  const { facts, clientDirs, serverDirs } = input;
  const diagnostics: Diagnostic[] = [];
  // limit.hit: one diagnostic per limit name per run, only when a cut really dropped something
  const hitLimits = new Set<string>();
  const limitHit = (name: string, value: number): void => {
    if (hitLimits.has(name)) return;
    hitLimits.add(name);
    diagnostics.push({ code: 'limit.hit', severity: 'warn', args: [name, value] });
  };
  const files = [...facts.keys()].sort(cmp);
  const f = (file: string): FileFacts | undefined => facts.get(file);
  const clientFiles = files.filter((file) => clientDirs.some((d) => isUnder(file, d)));
  const serverFiles = files.filter((file) => serverDirs.some((d) => isUnder(file, d)));
  for (const file of serverFiles) {
    for (const { method, path, line } of f(file)?.unfollowedRoutes ?? []) {
      diagnostics.push({ code: 'route.unfollowed', severity: 'warn', file, line, args: [method, path] });
    }
  }

  // --- name resolution, one hop deep ---
  const resolveSymbol = (file: string, obj: string | undefined, name: string): Sym | null => {
    const ff = f(file);
    if (!ff) return null;
    if (obj === undefined) {
      if (
        own(ff.fns, name) !== undefined ||
        own(ff.axiosInstances, name) !== undefined ||
        ff.routers.some((r) => r.name === name) ||
        ff.apps.some((a) => a.name === name)
      ) {
        return { file, key: name };
      }
    } else if (own(ff.fns, `${obj}.${name}`) !== undefined) {
      return { file, key: `${obj}.${name}` };
    }
    const imp = ff.imports.find((i) => i.local === (obj ?? name));
    if (!imp) return null;
    const target = input.resolveImport(file, imp.source);
    const tf = target ? f(target) : undefined;
    if (!target || !tf) return null;
    if (imp.requireKind === 'bare') {
      const key = obj === undefined ? tf.commonJsDefault ?? tf.esmDefault : requireMember(tf, name);
      return key ? { file: target, key } : null;
    }
    if (imp.requireKind === 'member') {
      const binding = requireMember(tf, imp.imported);
      const key = obj === undefined ? binding : objectMember(tf, binding, name);
      return key ? { file: target, key } : null;
    }
    if (imp.imported === '*') {
      if (obj === undefined) return null;
      const key = own(tf.exports, name);
      return key ? { file: target, key } : null;
    }
    if (obj === undefined) {
      const key = own(tf.exports, imp.imported);
      return key ? { file: target, key } : null;
    }
    const isDefault = imp.imported === 'default';
    if (isDefault && tf.esmDefault === undefined) {
      const key = own(tf.commonJsMembers, name);
      if (key !== undefined) return key === null ? null : { file: target, key };
    }
    const base = isDefault && tf.esmDefault !== undefined ? tf.esmDefault : own(tf.exports, imp.imported);
    const key = objectMember(tf, base, name);
    return key ? { file: target, key } : null;
  };
  const fnOf = (s: Sym | null): FnFact | undefined => (s ? own(f(s.file)?.fns ?? {}, s.key) : undefined);
  const resolveCallText = (file: string, text: string): Sym | null => {
    const dot = text.indexOf('.');
    return dot === -1 ? resolveSymbol(file, undefined, text) : resolveSymbol(file, text.slice(0, dot), text.slice(dot + 1));
  };

  // --- db.unknown: query builders / ORMs give no tables in M1 ---
  for (const file of files) {
    const hit = f(file)?.imports.find((i) => DB_PACKAGES.has(i.source));
    if (hit) diagnostics.push({ code: 'db.unknown', severity: 'info', file, args: [hit.source] });
  }

  // --- client side ---
  interface ClientFn {
    id: string;
    file: string;
    key: string;
    fn: FnFact;
    net: NetFact[];
  }
  const clientFns: ClientFn[] = [];
  for (const file of clientFiles) {
    const ff = f(file);
    if (!ff) continue;
    for (const [key, fn] of Object.entries(ff.fns)) {
      if (key.includes('.') && fn.kind !== 'object-literal-method') continue;
      const net: NetFact[] = [];
      for (const request of fn.requests) {
        if (request.kind === 'network') {
          net.push(request);
          continue;
        }
        const target = resolveSymbol(file, request.namespace, request.receiver);
        if (!target) continue;
        const instances = f(target.file)?.axiosInstances;
        const base = instances ? own(instances, target.key) : undefined;
        if (base === undefined) continue;
        const { method, url, line, absolute } = request;
        const effectiveUrl = absolute || url === null ? url : base === null ? null : joinPaths(base, url);
        net.push({ method, url: effectiveUrl, line });
      }
      if (fn.component || net.length > 0) clientFns.push({ id: clientId(file, key), file, key, fn, net });
    }
  }
  const clientById = new Map(clientFns.map((c) => [c.id, c]));
  const idOfSym = (s: Sym | null): string | undefined => {
    if (!s) return undefined;
    const id = clientId(s.file, s.key);
    return clientById.has(id) ? id : undefined;
  };
  const netFns = clientFns.filter((c) => c.net.length > 0);

  if (netFns.length === 0) {
    // E23: zero network calls
    let routeFactCount = 0;
    for (const file of serverFiles) routeFactCount += f(file)?.routes.length ?? 0;
    const axiosImportFileCount = clientFiles.filter((file) => f(file)?.importsAxios).length;
    if (routeFactCount > 0 || axiosImportFileCount > 0) {
      diagnostics.push({ code: 'fetch.none', severity: 'warn', args: [routeFactCount, axiosImportFileCount] });
    }
    return { nodes: [], flows: [], diagnostics, nodesOmitted: 0 };
  }

  const callersOf = new Map<string, Set<string>>(); // net fn id -> component ids that call it
  const childrenOf = new Map<string, string[]>(); // component id -> child component ids (source order)
  const parentsOf = new Map<string, Set<string>>();
  for (const c of clientFns) {
    if (!c.fn.component) continue;
    for (const call of c.fn.calls) {
      const target = idOfSym(resolveCallText(c.file, call));
      if (target && clientById.get(target)?.net.length) {
        if (!callersOf.has(target)) callersOf.set(target, new Set());
        callersOf.get(target)?.add(c.id);
      }
    }
    const kids: string[] = [];
    for (const tag of c.fn.renders) {
      const kid = idOfSym(resolveCallText(c.file, tag));
      if (kid && clientById.get(kid)?.fn.component && !kids.includes(kid)) kids.push(kid);
    }
    childrenOf.set(c.id, kids);
    for (const k of kids) {
      if (!parentsOf.has(k)) parentsOf.set(k, new Set());
      parentsOf.get(k)?.add(c.id);
    }
  }
  const entryIds = new Set<string>();
  for (const file of clientFiles) {
    for (const tag of f(file)?.rootRenders ?? []) {
      const id = idOfSym(resolveCallText(file, tag));
      if (id && clientById.get(id)?.fn.component) entryIds.add(id);
    }
  }

  const keep = new Set<string>(netFns.map((c) => c.id));
  const seeds = new Set<string>(entryIds);
  for (const callers of callersOf.values()) for (const c of callers) seeds.add(c);
  for (const c of netFns) if (c.fn.component) seeds.add(c.id);
  const queue = [...seeds];
  for (const s of seeds) keep.add(s);
  while (queue.length > 0) {
    const id = queue.pop() as string;
    for (const p of parentsOf.get(id) ?? []) {
      if (!keep.has(p)) {
        keep.add(p);
        queue.push(p);
      }
    }
  }

  // --- server side: apps, routers, mounts ---
  const apps: { file: string; name: string; line: number }[] = [];
  for (const file of serverFiles) {
    for (const a of f(file)?.apps ?? []) apps.push({ file, name: a.name, line: a.line });
  }
  const isRouter = (s: Sym | null): s is Sym => !!s && !!f(s.file)?.routers.some((r) => r.name === s.key);

  const visitedOwners = new Set<string>(); // "file#owner" of every owner a visit started on: all its route facts are reached
  const dynamicSeen = new Set<string>();
  const routes = new Map<string, RouteRec>();
  const warnDynamic = (file: string, line: number, args: (string | number)[]) => {
    const k = `${file}:${line}`;
    if (dynamicSeen.has(k)) return;
    dynamicSeen.add(k);
    diagnostics.push({ code: 'route.dynamic', severity: 'warn', file, line, args });
  };

  // R10: many routes that share one handler must not redo the work. The SQL facts of a handler are
  // deduplicated with a Set (verb + table), and the result is computed once per distinct list of
  // handler references (memo). Inline handlers are small and belong to one route, so no memo for them.
  const handlerMemo = new Map<string, { statuses: number[]; sql: SqlFact[] }>();
  const computeInfo = (file: string, route: { handlers: import('./facts.ts').HandlerFact[] }) => {
    const statuses = new Set<number>();
    const sql: SqlFact[] = [];
    const seen = new Set<string>();
    const add = (st: number[], q: SqlFact[]) => {
      st.forEach((x) => statuses.add(x));
      for (const s of q) {
        const k = `${s.verb}\0${s.table}`;
        if (seen.has(k)) continue;
        seen.add(k);
        sql.push(s);
      }
    };
    for (const h of route.handlers) {
      if (h.kind === 'inline') add(h.statuses, h.sql);
      else {
        const fn = fnOf(resolveSymbol(file, h.obj, h.name));
        if (fn) add(fn.statuses, fn.sql);
      }
    }
    return { statuses: [...statuses].sort((a, b) => a - b), sql };
  };
  const handlerInfo = (file: string, route: { handlers: import('./facts.ts').HandlerFact[] }) => {
    let key: string | null = `${file}\0`;
    for (const h of route.handlers) {
      if (h.kind === 'inline') {
        key = null;
        break;
      }
      key += `${h.obj === undefined ? '-' : `+${h.obj}`}\0${h.name}\u0001`;
    }
    if (key === null) return computeInfo(file, route);
    let info = handlerMemo.get(key);
    if (!info) {
      info = computeInfo(file, route);
      handlerMemo.set(key, info);
    }
    return { statuses: [...info.statuses], sql: info.sql };
  };

  // Route and mount facts grouped by owner, once per file (review R8): a visit must not scan the
  // facts of other owners in the same file.
  const byOwner = new Map<string, { routes: RouteFact[]; mounts: MountFact[] }>();
  const factsOf = (file: string, owner: string): { routes: RouteFact[]; mounts: MountFact[] } => {
    const key = `${file}\0${owner}`;
    let rec = byOwner.get(key);
    if (!rec) {
      rec = { routes: [], mounts: [] };
      const ff = f(file);
      for (const r of ff?.routes ?? []) if (r.owner === owner) rec.routes.push(r);
      for (const m of ff?.mounts ?? []) if (m.owner === owner) rec.mounts.push(m);
      byOwner.set(key, rec);
    }
    return rec;
  };

  const done = new Set<string>();
  let work = 0; // visits + mount facts looked at (R8)
  let routeWork = 0; // route facts looked at, dynamic ones too (R8)
  const visit = (file: string, owner: string, prefix: string, app: { file: string }, path: Set<string>): void => {
    const here = `${file}#${owner}`;
    if (path.has(here)) return;
    // same router under the same accumulated prefix is never walked twice (review R7).
    // Checked before the caps: a repeat drops nothing, so it must not report a limit.
    const memoKey = `${here}@${prefix}`;
    if (done.has(memoKey)) return;
    // hostile repo: a chain of thousands of nested routers would overflow the stack (review R2)
    if (path.size >= MAX_MOUNT_DEPTH) {
      limitHit('mountDepth', MAX_MOUNT_DEPTH);
      return;
    }
    if (work >= MAX_MOUNT_VISITS) {
      limitHit('mountVisits', MAX_MOUNT_VISITS);
      return;
    }
    done.add(memoKey);
    work++;
    path.add(here);
    if (!f(file)) return;
    visitedOwners.add(here);
    const mine = factsOf(file, owner);
    for (const r of mine.routes) {
      // cap first, before joinPaths / routeId (R8)
      if (routeWork >= MAX_ROUTES) {
        limitHit('routes', MAX_ROUTES);
        break;
      }
      routeWork++;
      if (r.path === null) {
        warnDynamic(file, r.line, [r.method]);
        continue;
      }
      const fullPath = joinPaths(prefix, r.path);
      const id = routeId(r.method, fullPath);
      if (routes.has(id)) continue;
      const info = handlerInfo(file, r);
      routes.set(id, { method: r.method, fullPath, file, line: r.line, appFile: app.file, ...info });
    }
    for (const m of mine.mounts) {
      if (work >= MAX_MOUNT_VISITS) {
        limitHit('mountVisits', MAX_MOUNT_VISITS);
        break;
      }
      work++;
      let child: Sym | null;
      if (m.target.kind === 'ident') child = resolveSymbol(file, undefined, m.target.name);
      else if (m.target.kind === 'member') child = resolveSymbol(file, m.target.obj, m.target.name);
      else if (m.target.kind === 'require') {
        const t = input.resolveImport(file, m.target.source);
        const key = t ? (f(t) ? own(f(t)?.exports ?? {}, 'default') : undefined) : undefined;
        child = t && key ? { file: t, key } : null;
      } else {
        // mount through a function: not resolved (E16). Part of the result is missing, so warn.
        warnDynamic(file, m.line, [m.prefix ?? '?']);
        continue;
      }
      if (!isRouter(child)) continue; // middleware or something we cannot follow
      if (m.prefix === null) {
        warnDynamic(file, m.line, ['mount']);
        continue;
      }
      visit(child.file, child.key, joinPaths(prefix, m.prefix), app, new Set(path));
    }
  };
  for (const a of apps) visit(a.file, a.name, '', a, new Set());

  // routes that no app reaches
  let unreachable = 0;
  for (const file of serverFiles) {
    const ff = f(file);
    if (!ff) continue;
    for (const r of ff.routes) {
      const known = ff.routers.some((x) => x.name === r.owner) || ff.apps.some((x) => x.name === r.owner);
      if (!known || visitedOwners.has(`${file}#${r.owner}`)) continue;
      if (r.path === null) {
        warnDynamic(file, r.line, [r.method]);
        continue;
      }
      unreachable++;
      diagnostics.push({
        code: 'route.unreachable',
        severity: 'warn',
        file,
        line: r.line,
        args: [r.method, r.path],
      });
    }
  }
  let dynamicRoutes = 0;
  for (const file of serverFiles) {
    const ff = f(file);
    for (const r of ff?.routes ?? []) {
      const known = ff?.routers.some((x) => x.name === r.owner) || ff?.apps.some((x) => x.name === r.owner);
      if (known && r.path === null) dynamicRoutes++;
    }
  }

  // --- match client calls to routes ---
  const routeList = [...routes.entries()]
    .map(([id, r]) => ({ id, ...r }))
    .sort(compareLoc);
  const matches = new Map<string, Set<string>>(); // route id -> net fn ids
  type IndexedRoute = { id: string; fullPath: string; idx: number };
  const routeIndex = new Map<string, IndexedRoute[]>(); // key: method NUL segment count NUL first segment (or ":" for a parameter)
  const routeByLength = new Map<string, IndexedRoute[]>(); // method NUL segment count -> all such routes, for a dynamic first segment
  routeList.forEach((r, idx) => {
    const segs = splitPath(r.fullPath);
    const first = segs[0] ?? '';
    const key = `${r.method}\0${segs.length}\0${first.startsWith(':') ? ':' : first}`;
    const entry = { id: r.id, fullPath: r.fullPath, idx };
    const list = routeIndex.get(key);
    if (list) list.push(entry);
    else routeIndex.set(key, [entry]);
    const lenKey = `${r.method}\0${segs.length}`;
    const all = routeByLength.get(lenKey);
    if (all) all.push(entry);
    else routeByLength.set(lenKey, [entry]);
  });
  let matchWork = 0; // call-versus-route comparisons so far (A-12)
  let matchCut = false; // budget used up: the calls from here on are not examined
  const sortedNet = [...netFns].sort((a, b) => compareLoc({ file: a.file, line: a.fn.line }, { file: b.file, line: b.fn.line }));
  for (const c of sortedNet) {
    for (const n of c.net) {
      if (n.url === null || n.method === null) {
        diagnostics.push({ code: 'fetch.dynamic', severity: 'warn', file: c.file, line: n.line, args: [n.method ?? '?'] });
        continue;
      }
      // Candidates come from the index (method + segment count + first literal segment), not from
      // every route (review R9). The winner is the same as before: best score, then first in routeList.
      const segs = splitPath(n.url);
      const first = segs[0] ?? '';
      const lists: IndexedRoute[][] = [];
      for (const method of n.method === 'ALL' ? ['ALL'] : [n.method, 'ALL']) {
        const key = `${method}\0${segs.length}`;
        if (first.startsWith(':')) {
          lists.push(routeByLength.get(key) ?? []);
        } else {
          lists.push(routeIndex.get(`${key}\0${first}`) ?? []);
          lists.push(routeIndex.get(`${key}\0:`) ?? []); // routes whose first segment is a parameter
        }
      }
      let best: { id: string; score: number; idx: number } | undefined;
      for (const list of lists) {
        if (matchCut) break;
        for (const r of list) {
          if (matchWork >= MAX_MATCH_WORK) {
            matchCut = true;
            break;
          }
          matchWork++;
          const score = matchScore(n.url, r.fullPath);
          if (score >= 0 && (!best || score > best.score || (score === best.score && r.idx < best.idx))) {
            best = { id: r.id, score, idx: r.idx };
          }
        }
      }
      if (matchCut) {
        // A-12: this call and all later ones are not examined: not matched, no flow, no per-call
        // fetch.unmatched (that would be tens of thousands of diagnostics). One limit.hit for the run.
        limitHit('matchWork', MAX_MATCH_WORK);
        continue;
      }
      if (!best) {
        diagnostics.push({ code: 'fetch.unmatched', severity: 'warn', file: c.file, line: n.line, args: [n.method, n.url] });
        continue;
      }
      if (!matches.has(best.id)) matches.set(best.id, new Set());
      matches.get(best.id)?.add(c.id);
    }
  }

  // --- nodes ---
  interface Draft {
    node: Omit<Node, 'order'>;
    sortFile: string;
    sortLine: number;
  }
  const drafts: Draft[] = [];
  for (const c of clientFns) {
    if (!keep.has(c.id)) continue;
    const isApi = c.net.length > 0;
    drafts.push({
      node: {
        id: c.id,
        title: c.fn.component ? c.key : `${c.key}()`,
        file: `${c.file}:${c.fn.line}`,
        kind: 'client',
        tier: 0,
        module: input.moduleOf(c.file),
        ...(isApi ? { meta: { parsesJson: c.fn.parsesJson } } : {}),
      },
      sortFile: c.file,
      sortLine: c.fn.line,
    });
  }
  for (const a of apps) {
    drafts.push({
      node: {
        id: serviceId(a.file),
        title: 'Express app',
        file: `${a.file}:${a.line}`,
        kind: 'service',
        tier: 2,
        module: input.moduleOf(a.file),
      },
      sortFile: a.file,
      sortLine: a.line,
    });
  }
  const tables = new Set<string>();
  for (const r of routeList) {
    drafts.push({
      node: {
        id: r.id,
        title: `${r.method} ${r.fullPath}`,
        file: `${r.file}:${r.line}`,
        kind: 'service',
        tier: 2,
        module: input.moduleOf(r.file),
        meta: { statuses: r.statuses },
      },
      sortFile: r.file,
      sortLine: r.line,
    });
    for (const s of r.sql) tables.add(s.table);
  }
  for (const t of tables) {
    drafts.push({
      node: { id: tableId(t), title: t, file: 'sqlite', kind: 'db', tier: 4, module: 'data' },
      sortFile: 'sqlite',
      sortLine: 0,
    });
  }
  // de-duplicate by id (first wins), then sort by (tier, file, line, id)
  const seenIds = new Set<string>();
  const unique = drafts.filter((d) => (seenIds.has(d.node.id) ? false : (seenIds.add(d.node.id), true)));
  unique.sort(
    (a, b) =>
      a.node.tier - b.node.tier ||
      cmp(a.sortFile, b.sortFile) ||
      a.sortLine - b.sortLine ||
      cmp(a.node.id, b.node.id),
  );
  const nextOrder = new Map<number, number>();
  const nodes: Node[] = unique.map((d) => {
    const order = nextOrder.get(d.node.tier) ?? 0;
    nextOrder.set(d.node.tier, order + 1);
    return { ...d.node, order };
  });
  const orderOf = new Map(nodes.map((n) => [n.id, n.tier * 100000 + n.order]));
  const byOrder = (a: string, b: string): number => (orderOf.get(a) ?? 0) - (orderOf.get(b) ?? 0);

  // --- flows ---
  const flows: Flow[] = [];
  for (const r of routeList) {
    const fnIds = [...(matches.get(r.id) ?? [])].sort(byOrder);
    if (fnIds.length === 0) continue; // a request flow exists only when a call is matched
    const steps: Step[] = [];
    const seenSteps = new Set<string>();
    const push = (s: Step) => {
      const k = `${s.from}\0${s.to}\0${s.label}`;
      if (seenSteps.has(k)) return;
      seenSteps.add(k);
      steps.push(s);
    };
    const appId = serviceId(r.appFile);
    const title = `${r.method} ${r.fullPath}`;
    for (const fnId of fnIds) {
      for (const caller of [...(callersOf.get(fnId) ?? [])].sort(byOrder)) {
        if (fnId !== caller) push({ from: caller, to: fnId, label: 'call' });
      }
    }
    for (const fnId of fnIds) push({ from: fnId, to: appId, label: title });
    push({ from: appId, to: r.id, label: 'route' });
    for (const s of r.sql) push({ from: r.id, to: tableId(s.table), label: s.verb });
    flows.push({ id: `request:${title}`, kind: 'request', name: title, steps });
  }
  const usedFlowIds = new Set(flows.map((x) => x.id));
  const renderers = clientFns
    .filter((c) => keep.has(c.id) && c.fn.component)
    .sort((a, b) => byOrder(a.id, b.id));
  for (const c of renderers) {
    const kids = (childrenOf.get(c.id) ?? []).filter((k) => keep.has(k));
    if (kids.length === 0) continue;
    let id = `render:${c.key}`;
    if (usedFlowIds.has(id)) id = `render:${c.file}#${c.key}`;
    usedFlowIds.add(id);
    flows.push({
      id,
      kind: 'render',
      name: c.key,
      steps: kids.map((k) => ({ from: c.id, to: k, label: 'render' })),
    });
  }

  const omittedComponents = clientFns.filter((c) => c.fn.component && !keep.has(c.id)).length;
  return { nodes, flows, diagnostics, nodesOmitted: omittedComponents + unreachable + dynamicRoutes };
}
