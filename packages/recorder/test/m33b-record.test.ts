// M3.3b RECORD (tester): ONE real team-chat run through recordApp, with canaries planted in the app copy, then many independent checks on it.
// Plus a few cheap runs on a tiny page app for the lifecycle (abort, a dying browser, the caps).
// Spec ids: M3.3-5, M3.3-6, M3.3b SPEC (exit proof), A-M3-34 / A-M3-40 (labels), E7 (nothing private in the JSON), E8 (original untouched), M3 criteria 3 and 5.
// Local runs on a root container need ATLAS_NO_SANDBOX=1 and ATLAS_CHROMIUM_PATH in the SHELL; no test sets or hard-codes them.
// Waits are on conditions with a ceiling (waitFor), never a fixed time.
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createRedactor, parentRedactable } from '@system-atlas/runner';
import { GraphSchema, RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Graph, RuntimeRecording } from '@system-atlas/schema';
import { atlasRoots } from '../src/atlas-root.ts';
import { AtlasError, GUARD_NOT_COVERED, PAGE_APIS_REMOVED, WORKER_APIS_REMOVED, recordApp } from '../src/index.ts';
import { FIXTURE_TEAM_CHAT, IS_WINDOWS, RECORDER_MODULES, accepts, cleanupAfterAll, hashTree, isAlive, makeProject, pidsWithCmd, psTable, readLines, tmp, trackBrowsers, waitFor, freePort } from './helpers.ts';

cleanupAfterAll();

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const graphOf = async (): Promise<Graph> => GraphSchema.parse(JSON.parse((await readFile(join(FIXTURE_TEAM_CHAT, 'expected-graph.json'), 'utf8')).replace(/\r\n/g, '\n')));
const CANARIES = ['CANARY_BODY', 'CANARY_QS', 'CANARY_HDR', 'CANARY_COOKIE', 'CANARY_DELQS', 'CANARY_URLQ', 'CANARY_HASH', 'CANARYENVVALUE1', 'CANARY_SQLPARAM'];

/** replace one line (1-based) of a text, checking that it is the line we think it is */
function editLine(text: string, line: number, from: string, to: string): string {
  const lines = text.split('\n');
  const cur = lines[line - 1] ?? '';
  if (!cur.includes(from)) throw new Error(`fixture changed: line ${line} is "${cur}", expected it to contain "${from}"`);
  lines[line - 1] = cur.replace(from, to);
  return lines.join('\n');
}

describe('RECORD: the real team-chat with canaries (M3 criteria 3 and 5, exit proof of M3.3b)', () => {
  let rec: RuntimeRecording;
  let json: string;
  let root: string;
  let workRoot: string;
  let rootHashBefore: string;
  let fixtureHashBefore: string;
  let graphBytesBefore: string;
  let graph: Graph;
  let tracker: { stop(): number[] };
  let ms = 0;
  const env = { VITE_ATLAS_TOKEN: 'CANARYENVVALUE1', SERVER_TOKEN_X: 'CANARYSERVERENV2' };

  beforeAll(async () => {
    root = join(await tmp(), 'team-chat');
    workRoot = await tmp('atlas-wr-');
    await cp(FIXTURE_TEAM_CHAT, root, { recursive: true });
    await mkdir(join(root, 'node_modules'));
    for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
    // canaries, planted WITHOUT moving a line (the graph of expected-graph.json must still fit): query, header, body (-> SQL parameter), cookie,
    // a URL with query + hash and an env value inside the error text
    const api = join(root, 'client', 'src', 'api.js');
    let t = (await readFile(api, 'utf8')).replace(/\r\n/g, '\n');
    t = editLine(t, 7, "fetch('/api/messages',", "fetch('/api/messages?token=CANARY_QS',");
    t = editLine(t, 9, "'Content-Type': 'application/json'", "'Content-Type': 'application/json', 'X-Canary': 'CANARY_HDR'");
    t = editLine(t, 10, 'JSON.stringify(message)', "JSON.stringify({ ...message, text: 'CANARY_BODY' })");
    t = editLine(t, 16, '${id}`', '${id}?secret=CANARY_DELQS`');
    t = editLine(t, 18, 'return res.json();', "return res.json().catch((e) => { throw new Error(e.message + ' at http://127.0.0.1:5173/src/x.js?t=CANARY_URLQ#CANARY_HASH env=' + import.meta.env.VITE_ATLAS_TOKEN); });");
    await writeFile(api, t);
    const html = join(root, 'client', 'index.html');
    await writeFile(html, (await readFile(html, 'utf8')).replace('<div id="root"></div>', `<div id="root"></div><script>document.cookie = 'sid=CANARY_COOKIE; path=/';</script>`));

    graph = await graphOf();
    rootHashBefore = await hashTree(root);
    fixtureHashBefore = await hashTree(FIXTURE_TEAM_CHAT);
    graphBytesBefore = sha(await readFile(join(FIXTURE_TEAM_CHAT, 'expected-graph.json')));
    tracker = IS_WINDOWS ? { stop: () => [] } : trackBrowsers();
    const t0 = Date.now();
    rec = await recordApp({ rootDir: root, trust: true, graph, workRoot, env });
    ms = Date.now() - t0;
    json = JSON.stringify(rec);
  }, 180_000);

  it('M3.3b happy-path: the recording passes the schema and survives a JSON round trip unchanged; it says what the run was', () => {
    expect(RuntimeRecordingSchema.parse(JSON.parse(json))).toEqual(rec);
    expect(JSON.stringify(RuntimeRecordingSchema.parse(JSON.parse(json)))).toBe(json);
    expect(rec).toMatchObject({ schemaVersion: 1, isolation: 'none', cpuEnforced: false, memoryEnforced: false, networkBlocked: 'best-effort', guard: 'best-effort', truncated: false });
    expect(rec.diagnostics.filter((d) => d.severity !== 'info'), JSON.stringify(rec.diagnostics)).toEqual([]);
    expect(ms, 'recordApp ms').toBeLessThan(120_000);
  });

  it('M3.3b exit proof: actions a1 send (submit) then a2 delete, no a0; POST flow 201 + INSERT > 0 ms; DELETE flow: server step 204 ok, link trace', () => {
    expect(rec.actions.map((a) => [a.id, a.label, a.kind])).toEqual([['a1', 'send', 'submit'], ['a2', 'delete', 'click']]);
    // after the send the page reloads the list: the SAME action (same traceId) also made a GET, so a1 has two flows, ordered by span start
    expect(rec.flows.map((f) => [f.actionId, f.flowId])).toEqual([['a1', 'request:POST /api/messages'], ['a1', 'request:GET /api/messages'], ['a2', 'request:DELETE /api/messages/:id']]);
    const post = rec.flows[0];
    const del = rec.flows[2];
    expect(post?.steps.map((s) => [s.from, s.to, s.label])).toEqual(graph.flows.find((f) => f.id === 'request:POST /api/messages')!.steps.map((s) => [s.from, s.to, s.label]));
    expect(post?.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(post?.steps[1]).toMatchObject({ httpStatus: 201, link: 'trace' });
    expect(post?.steps[1]?.durationMs).toBeGreaterThan(0);
    expect(post?.steps[2]?.durationMs).toBeGreaterThan(0);
    expect(post?.steps[3]?.durationMs).toBeGreaterThan(0);
    expect(del?.steps.map((s) => [s.from, s.to, s.label])).toEqual(graph.flows.find((f) => f.id === 'request:DELETE /api/messages/:id')!.steps.map((s) => [s.from, s.to, s.label]));
    expect(del?.steps[2]).toMatchObject({ label: 'route', httpStatus: 204, status: 'ok', link: 'trace' });
    expect(del?.steps[1]).toMatchObject({ httpStatus: 204, status: 'ok' });
    expect(del?.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'ok', 'ok']); // A-M3-41
    expect(del?.steps[3]?.durationMs).toBeGreaterThan(0);
  });

  it('M3.3b exit proof: the DELETE client error is on deleteMessage with its file and line; the message keeps the useful text and loses the URL query, the hash and the env value', () => {
    const del = rec.flows.find((f) => f.actionId === 'a2');
    expect(del?.clientErrors).toHaveLength(1);
    const e = del?.clientErrors[0];
    expect(e).toMatchObject({ nodeId: 'client:client/src/api.js#deleteMessage', file: 'client/src/api.js', line: 18 });
    expect(e?.message).toContain('Unexpected end of JSON input');
    expect(e?.message).toContain('http://127.0.0.1:5173/src/x.js');
    expect(e?.message).not.toMatch(/CANARY/);
    expect(e?.message).not.toContain('?t=');
    expect(rec.flows.find((f) => f.actionId === 'a1')?.clientErrors).toEqual([]);
  });

  it('M3.3b health: one entry per graph node in graph order; deleteMessage error; DELETE route and the table ok; everything else ok or unseen; POST/DELETE flow nodes seen', () => {
    expect(rec.health.map((h) => h.nodeId)).toEqual(graph.nodes.map((n) => n.id));
    const by = Object.fromEntries(rec.health.map((h) => [h.nodeId, h]));
    expect(by['client:client/src/api.js#deleteMessage']).toMatchObject({ status: 'error' });
    expect(by['route:DELETE /api/messages/:id']?.status).toBe('ok');
    expect(by['db:sqlite#messages']?.status).toBe('ok');
    expect(by['route:POST /api/messages']?.status).toBe('ok');
    expect(by['client:client/src/api.js#sendMessage']?.status).toBe('ok');
    for (const h of rec.health) {
      if (h.nodeId !== 'client:client/src/api.js#deleteMessage') expect(['ok', 'unseen'], h.nodeId).toContain(h.status);
      expect(h.p95Ms === undefined, h.nodeId).toBe(h.hits === 0);
      expect(h.status === 'unseen', h.nodeId).toBe(h.hits === 0);
    }
    // the table is touched by INSERT (a1), SELECT (the reload after the send) and DELETE (a2): 3 hits; the app node by 3 client->app and 3 app->route steps
    expect(by['db:sqlite#messages']?.hits).toBe(3);
    expect(by['service:server/index.js#app']?.hits).toBe(6);
  });

  it('A-M3-34 / A-M3-40 labels: networkBlocked best-effort, guard best-effort, guardNotCovered = the exported list (+ custom-chromium when ATLAS_CHROMIUM_PATH is set), the removed-API lists, browserSandbox is truthful', () => {
    expect(rec.networkBlocked).toBe('best-effort');
    expect(rec.guard).toBe('best-effort');
    const custom = process.env['ATLAS_CHROMIUM_PATH'] !== undefined && process.env['ATLAS_CHROMIUM_PATH'] !== '';
    expect(rec.guardNotCovered).toEqual([...GUARD_NOT_COVERED, ...(custom ? ['custom-chromium'] : [])]);
    expect(rec.guardNotCovered).toEqual(expect.arrayContaining(['speculation-prefetch', 'worker-websocket', 'reporting-delivery', 'webrtc-network', 'webtransport-network', 'navigation-bare-tcp', 'shared-worker-hops']));
    expect(rec.pageApisRemoved).toEqual([...PAGE_APIS_REMOVED]);
    expect(rec.pageApisRemoved).toEqual(expect.arrayContaining(['SharedWorker', 'WebSocketStream', 'RTCPeerConnection', 'WebTransport']));
    expect(rec.workerApisRemoved).toEqual([...WORKER_APIS_REMOVED]);
    expect(rec.workerApisRemoved).toEqual(['WebSocket', 'WebSocketStream', 'WebTransport']);
    expect(rec.browserSandbox).toBe(process.env['ATLAS_NO_SANDBOX'] !== '1'); // false only when the env var switched it off
  });

  it('E7 / M3 criterion 5: no canary (body, query, header, cookie, SQL parameter, env value, URL query and hash in an error) is anywhere in the JSON', () => {
    for (const c of CANARIES) expect(json, c).not.toContain(c);
    expect(json).not.toMatch(/canary/i);
  });

  it('A-M3-51: the recording has no path of the tool\'s own install (given or real, either slash, as JSON text too)', async () => {
    const roots = new Set<string>();
    for (const r of atlasRoots()) for (const x of [r, await realpath(r)]) roots.add(x);
    expect(roots.size).toBeGreaterThan(0);
    for (const r of roots) {
      for (const v of [r, r.replace(/\\/g, '/'), r.replace(/\//g, '\\'), JSON.stringify(r).slice(1, -1)]) expect(json, v).not.toContain(v);
    }
  });

  it('E7: no copy folder, work folder, project root, tmp path, absolute path, `sources`, query or hash fragment in the JSON', async () => {
    const paths = new Set<string>([workRoot, await realpath(workRoot), root, await realpath(root), join(root, '..')]);
    for (const p of paths) {
      expect(json, p).not.toContain(p);
      expect(json, p.replace(/\\/g, '/')).not.toContain(p.replace(/\\/g, '/'));
      expect(json, JSON.stringify(p).slice(1, -1)).not.toContain(JSON.stringify(p).slice(1, -1)); // a Windows path as it looks inside JSON
    }
    for (const word of ['sources', 'spans', 'system-atlas-', 'atlas-rec-t-', 'atlas-wr-', 'node_modules', '.system-atlas']) expect(json, word).not.toContain(word);
    expect(json).not.toMatch(/(^|["'\s(=])\/(home|tmp|root|var|usr|opt|etc|private|Users|mnt)\//); // POSIX absolute paths
    expect(json).not.toMatch(/[A-Za-z]:\\\\/); // C:\\ (as JSON)
    expect(json).not.toMatch(/file:\/\//);
    expect(json).not.toContain('?'); // no query anywhere
    expect(json).not.toMatch(/#[^A-Za-z]/); // a hash that is not a node-id suffix (client:file#fn)
    expect(json).not.toMatch(/[?&][A-Za-z_]+=/);
  });

  it('E7: the M2 redactor leaves the whole JSON unchanged (copy path, project path, env values, parent env)', () => {
    const redact = createRedactor({ copyDir: workRoot, rootDir: root, env, parentEnv: parentRedactable() });
    expect(redact.plain(json)).toBe(json);
  });

  it('E7: only the schema keys exist, at every level (nothing of the observation or the spans result leaks along)', () => {
    const keys = (o: object): string[] => Object.keys(o).sort();
    expect(keys(rec)).toEqual(['actions', 'browserSandbox', 'cpuEnforced', 'diagnostics', 'flows', 'guard', 'guardNotCovered', 'health', 'isolation', 'memoryEnforced', 'networkBlocked', 'pageApisRemoved', 'schemaVersion', 'truncated', 'workerApisRemoved']);
    for (const a of rec.actions) expect(keys(a)).toEqual(['id', 'kind', 'label', 'selector']);
    for (const f of rec.flows) {
      expect(keys(f)).toEqual(['actionId', 'clientErrors', 'flowId', 'steps']);
      for (const s of f.steps) expect(keys(s).filter((k) => !['httpStatus'].includes(k))).toEqual(['durationMs', 'from', 'label', 'link', 'status', 'to']);
    }
    for (const a of rec.actions) expect(a.selector).toMatch(/^role=\w+\[name="[^"]*"\] >> nth=\d+$/);
  });

  it('M3.3b lifecycle E8: the project folder, the fixture folder and expected-graph.json are byte-identical after the run; the copy is gone; the ports are free', async () => {
    expect(await hashTree(root), 'the project folder changed').toBe(rootHashBefore);
    expect(await hashTree(FIXTURE_TEAM_CHAT), 'the fixture folder changed').toBe(fixtureHashBefore);
    expect(sha(await readFile(join(FIXTURE_TEAM_CHAT, 'expected-graph.json'))), 'expected-graph.json changed').toBe(graphBytesBefore);
    const gone = await waitFor(async () => ((await readdir(workRoot)).length === 0 ? true : undefined), 15_000, 100);
    expect(gone, `the copy was not removed: ${(await readdir(workRoot)).join(', ')}`).toBe(true);
    for (const port of [3001, 5173]) {
      const free = await waitFor(async () => ((await accepts(port)) ? undefined : true), 15_000, 100);
      expect(free, `port ${port} still accepts connections`).toBe(true);
    }
  });

  it.skipIf(IS_WINDOWS)('M3.3b lifecycle: no app process of this run and no browser process of this run is left (ps)', async () => {
    const apps = await waitFor(() => (pidsWithCmd(workRoot).length === 0 ? true : undefined), 15_000, 100);
    expect(apps, `app processes left: ${pidsWithCmd(workRoot).join(',')}`).toBe(true);
    const mine = tracker.stop();
    expect(mine.length, 'the tracker saw no browser at all (the check would prove nothing)').toBeGreaterThan(0);
    const chrome = await waitFor(() => (mine.filter((p) => isAlive(p)).length === 0 ? true : undefined), 15_000, 100);
    expect(chrome, `browser processes left: ${mine.filter((p) => isAlive(p)).join(',')}`).toBe(true);
  });
});

// ---------------------------------------------------------------- cheap runs on a tiny page app
const PAGE_APP = (log: string, buttons: string): string => `
const http = require('node:http'); const fs = require('node:fs');
const log = (l) => fs.appendFileSync(${JSON.stringify(log)}, l + '\\n');
const PAGE = ${JSON.stringify(`<!doctype html><html><body>${buttons}</body></html>`)};
http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  log('GET ' + u.pathname);
  if (u.pathname === '/') { r.setHeader('content-type', 'text/html'); return r.end(PAGE); }
  if (u.pathname === '/hold') return; // never answers
  r.end('ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;
const btn = (name: string): string => `<button onclick="fetch('/${name}').catch(function () {})">${name}</button>`;

interface Tiny {
  root: string;
  workRoot: string;
  web: number;
  log: string;
  hashBefore: string;
  tracker: { stop(): number[] };
}
async function tiny(buttons: string[]): Promise<Tiny> {
  const dir = await tmp();
  const log = join(dir, 'life.log');
  await writeFile(log, '');
  const web = await freePort();
  const root = await makeProject({ processes: [{ name: 'web', port: web, code: PAGE_APP(log, buttons.map(btn).join('')) }] });
  const workRoot = join(dir, 'work');
  await mkdir(workRoot);
  return { root, workRoot, web, log, hashBefore: await hashTree(root), tracker: IS_WINDOWS ? { stop: () => [] } : trackBrowsers() };
}
async function expectClean(e: Tiny): Promise<void> {
  expect(await hashTree(e.root), 'the original folder changed (E8)').toBe(e.hashBefore);
  const gone = await waitFor(async () => ((await readdir(e.workRoot)).length === 0 ? true : undefined), 15_000, 100);
  expect(gone, `the copy was not removed: ${(await readdir(e.workRoot)).join(', ')}`).toBe(true);
  const free = await waitFor(async () => ((await accepts(e.web)) ? undefined : true), 15_000, 100);
  expect(free, `port ${e.web} still accepts connections`).toBe(true);
  if (IS_WINDOWS) return; // ps is POSIX: the process-tree gap on Windows stays (A-13)
  const nodes = await waitFor(() => (pidsWithCmd(e.workRoot).length === 0 ? true : undefined), 15_000, 100);
  expect(nodes, `processes of this run are left: ${pidsWithCmd(e.workRoot).join(',')}`).toBe(true);
  const mine = e.tracker.stop();
  const chrome = await waitFor(() => (mine.filter((p) => isAlive(p)).length === 0 ? true : undefined), 15_000, 100);
  expect(chrome, `browser processes of this run are left: ${mine.filter((p) => isAlive(p)).join(',')}`).toBe(true);
}
const emptyGraph = async (): Promise<Graph> => ({ ...(await graphOf()), nodes: (await graphOf()).nodes.slice(0, 2), flows: [] });

describe('RECORD lifecycle on a tiny page app (E3, E8, M3.3-2)', () => {
  it('M3.3b caps: maxActions 1 gives one action, truncated true and limit.hit actions; the recording still passes the schema', async () => {
    const e = await tiny(['one', 'two', 'three']);
    const r = await recordApp({ rootDir: e.root, trust: true, workRoot: e.workRoot, graph: await emptyGraph(), maxActions: 1 });
    expect(RuntimeRecordingSchema.safeParse(r).success).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.actions.map((a) => a.id)).toEqual(['a1']);
    expect(r.diagnostics).toContainEqual({ code: 'limit.hit', severity: 'warn', args: ['actions', 1] });
    expect(r.flows).toEqual([]); // untraced routes in the graph: nothing is guessed
    expect(r.health.every((h) => h.status === 'unseen')).toBe(true);
    await expectClean(e);
  }, 120_000);

  it('M3.3b caps: no cap hit -> truncated false and every button ran once', async () => {
    const e = await tiny(['one', 'two']);
    const r = await recordApp({ rootDir: e.root, trust: true, workRoot: e.workRoot, graph: await emptyGraph() });
    expect(r.truncated).toBe(false);
    expect(r.actions.map((a) => a.label)).toEqual(['one', 'two']);
    expect(readLines(e.log).filter((l) => l === 'GET /one')).toHaveLength(1);
    await expectClean(e);
  }, 120_000);

  it('M3.3b caps: a tiny totalTimeoutMs gives truncated true (the run ends on the cap, not on a hang) and a limit.hit totalTimeout', async () => {
    const e = await tiny(['one', 'two', 'three']);
    const r = await recordApp({ rootDir: e.root, trust: true, workRoot: e.workRoot, graph: await emptyGraph(), totalTimeoutMs: 1 });
    expect(r.truncated).toBe(true);
    expect(r.diagnostics).toContainEqual({ code: 'limit.hit', severity: 'warn', args: ['totalTimeout', 1] });
    await expectClean(e);
  }, 120_000);

  it('M3.3b lifecycle: abort while a click waits -> AtlasError aborted; nothing is left (app, browser, copy, port)', async () => {
    const e = await tiny(['hold']);
    const ac = new AbortController();
    const watcher = (async () => {
      const seen = await waitFor(() => (readLines(e.log).includes('GET /hold') ? true : undefined), 60_000, 50);
      expect(seen).toBe(true);
      ac.abort();
    })();
    const err = await recordApp({ rootDir: e.root, trust: true, workRoot: e.workRoot, graph: await emptyGraph(), signal: ac.signal }).then(
      () => undefined,
      (x: unknown) => x,
    );
    await watcher;
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('aborted');
    await expectClean(e);
  }, 120_000);

  it('M3.3b lifecycle: an already aborted signal -> AtlasError aborted, nothing started that stays', async () => {
    const e = await tiny(['one']);
    const ac = new AbortController();
    ac.abort();
    const err = await recordApp({ rootDir: e.root, trust: true, workRoot: e.workRoot, graph: await emptyGraph(), signal: ac.signal }).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('aborted');
    await expectClean(e);
  }, 120_000);

  it.skipIf(IS_WINDOWS)('M3.3b lifecycle: the renderer is killed while a click waits (a driver exception): recordApp ends with a recording or an AtlasError, never a hang, and nothing is left', async () => {
    const e = await tiny(['hold']);
    const killer = (async () => {
      const seen = await waitFor(() => (readLines(e.log).includes('GET /hold') ? true : undefined), 60_000, 50);
      expect(seen).toBe(true);
      const descendant = (pid: number): boolean => {
        const byPid = new Map(psTable().map((p) => [p.pid, p.ppid]));
        for (let cur = byPid.get(pid), i = 0; cur !== undefined && cur > 1 && i < 50; cur = byPid.get(cur), i++) if (cur === process.pid) return true;
        return false;
      };
      const renderers = await waitFor(() => {
        const rows = psTable().filter((p) => /--type=renderer/.test(p.cmd) && /chrom|headless/i.test(p.cmd) && descendant(p.pid));
        return rows.length > 0 ? rows : undefined;
      }, 10_000, 50);
      expect(renderers, 'no renderer process found to kill').toBeDefined();
      for (const p of renderers ?? []) process.kill(p.pid, 'SIGKILL');
    })();
    const out = await recordApp({ rootDir: e.root, trust: true, workRoot: e.workRoot, graph: await emptyGraph() }).then(
      (r) => ({ r }),
      (err: unknown) => ({ err }),
    );
    await killer;
    if ('err' in out) expect(out.err).toBeInstanceOf(AtlasError);
    else expect(RuntimeRecordingSchema.safeParse(out.r).success).toBe(true);
    await expectClean(e);
  }, 120_000);
});
