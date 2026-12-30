import { basename, join, resolve } from 'node:path';
import { SCHEMA_VERSION } from '@system-atlas/schema';
import type { Diagnostic, Graph } from '@system-atlas/schema';
import { DEFAULT_CACHE_PARTS, FactsCache, cacheKey, ensureDefaultCacheIgnore, unsafeCachePart } from './cache.ts';
import { AtlasError } from './errors.ts';
import { emptyFacts } from './facts.ts';
import type { FileFacts } from './facts.ts';
import { link } from './link.ts';
import { cmp, isUnder } from './paths.ts';
import { parseFile } from './parse.ts';
import { createResolver, readAliases } from './resolve.ts';
import { DEFAULT_MAX_FILE_BYTES, ReadRefused, errorReason, readLimited } from './safe-read.ts';
import type { TsconfigAliases } from './resolve.ts';
import { scanFiles } from './scan.ts';
import { assertDirectory, detectStackFrom, findPackages, projectName } from './stack.ts';

export interface AnalyzeOptions {
  rootDir: string;
  cacheDir?: string;
  maxFiles?: number;
  maxFileBytes?: number;
  signal?: AbortSignal;
}

export interface AnalyzeResult {
  graph: Graph;
  diagnostics: Diagnostic[];
  stats: { filesRead: number; cacheHits: number; nodesOmitted: number; ms: number };
}

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 } as const;

export function sortDiagnostics(list: Diagnostic[]): Diagnostic[] {
  return [...list].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      cmp(a.file ?? '', b.file ?? '') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      cmp(a.code, b.code) ||
      cmp(JSON.stringify(a.args), JSON.stringify(b.args)),
  );
}

export async function analyze(opts: AnalyzeOptions): Promise<AnalyzeResult> {
  const started = performance.now();
  const rootAbs = resolve(opts.rootDir);
  // NaN, fractional, Infinity, zero or negative fall back to the documented default and say so
  // with option.invalid (review R3; M2.0 makes zero invalid too)
  const optionDiagnostics: Diagnostic[] = [];
  const positiveInt = (name: string, value: number | undefined, fallback: number): number => {
    if (value === undefined) return fallback;
    if (Number.isSafeInteger(value) && value > 0) return value;
    optionDiagnostics.push({
      code: 'option.invalid',
      severity: 'info',
      args: [name, typeof value === 'number' && Number.isFinite(value) ? value : String(value)],
    });
    return fallback;
  };
  const maxFiles = positiveInt('maxFiles', opts.maxFiles, 5000);
  const maxFileBytes = positiveInt('maxFileBytes', opts.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  const defaultCache = !opts.cacheDir;
  const cacheDir = opts.cacheDir ? resolve(opts.cacheDir) : join(rootAbs, ...DEFAULT_CACHE_PARTS);
  const signal = opts.signal;
  const checkAbort = (): void => {
    if (signal?.aborted) throw new AtlasError('aborted');
  };

  checkAbort();
  await assertDirectory(rootAbs);

  // 1. detectStack
  const packages = await findPackages(rootAbs);
  checkAbort();
  const stack = await detectStackFrom(rootAbs, packages);
  const name = projectName(rootAbs, packages);
  const project: Graph['project'] = { name, stack: { frontend: stack.frontend, backend: stack.backend } };
  const finish = (graph: Graph, diagnostics: Diagnostic[], stats: Omit<AnalyzeResult['stats'], 'ms'>): AnalyzeResult => ({
    graph,
    diagnostics: sortDiagnostics(diagnostics),
    stats: { ...stats, ms: Math.round(performance.now() - started) },
  });

  if (!stack.supported) {
    const graph: Graph = { schemaVersion: SCHEMA_VERSION, project, nodes: [], flows: [] };
    return finish(
      graph,
      [...optionDiagnostics, ...stack.reasons, { code: 'graph.empty', severity: 'info', args: [] }],
      { filesRead: 0, cacheHits: 0, nodesOmitted: 0 },
    );
  }

  // 2. scanFiles
  const scan = await scanFiles(rootAbs, { maxFiles, maxFileBytes, signal });
  const diagnostics: Diagnostic[] = [...optionDiagnostics, ...scan.diagnostics];

  // 3. parseFile (per file, cached)
  // The default cache dir is inside the (untrusted) target. If a part of it is a symlink, or its real
  // path is outside the root, the cache is off for this run (review F4). A cacheDir given by the
  // caller is the caller's own choice and is used as is.
  let cacheOn: string | undefined = cacheDir;
  if (defaultCache) {
    const bad = await unsafeCachePart(rootAbs, DEFAULT_CACHE_PARTS);
    if (bad !== undefined) {
      cacheOn = undefined;
      diagnostics.push({ code: 'cache.disabled', severity: 'info', file: bad.part, args: [bad.reason] });
    }
  }
  const cache = new FactsCache(cacheOn);
  const facts = new Map<string, FileFacts>();
  let filesRead = 0;
  let cacheHits = 0;
  for (const file of scan.files) {
    checkAbort();
    let buf: Buffer;
    try {
      buf = await readLimited(file.abs, maxFileBytes);
    } catch (err) {
      // File vanished, is unreadable, too big now, or became a symlink: skip it. A size or symlink
      // refusal is not "unreadable" (the spec lists file.unreadable for the other reasons only).
      if (!(err instanceof ReadRefused && (err.kind === 'tooLarge' || err.kind === 'symlink'))) {
        diagnostics.push({ code: 'file.unreadable', severity: 'warn', file: file.rel, args: [errorReason(err)] });
      }
      continue;
    }
    filesRead++;
    const key = cacheKey(buf);
    let ff = await cache.get(key);
    if (ff) {
      cacheHits++;
    } else {
      const text = buf.toString('utf8').replace(/^\uFEFF/, '');
      let parsed: FileFacts | undefined;
      try {
        parsed = parseFile(text, file.rel);
      } catch {
        parsed = undefined; // e.g. RangeError on a deeply nested file (review R2)
      }
      if (parsed) {
        ff = parsed;
        await cache.set(key, ff);
      } else {
        // zero facts + the usual parse.failed; NOT cached, so a fixed parser can retry
        ff = { ...emptyFacts(), failed: { line: 1, code: 0 } };
      }
    }
    if (ff.failed) {
      diagnostics.push({
        code: 'parse.failed',
        severity: 'error',
        file: file.rel,
        line: ff.failed.line,
        args: [ff.failed.code],
      });
    }
    facts.set(file.rel, ff);
  }
  checkAbort();

  if (defaultCache && cacheOn !== undefined) await ensureDefaultCacheIgnore(rootAbs);

  // 4 + 5. link and buildGraph (always recomputed)
  const fileSet = new Set(facts.keys());
  const aliases: TsconfigAliases[] = [];
  const dirs = new Set<string>(['.', ...packages.map((p) => p.dir)]);
  for (const dir of [...dirs].sort(cmp)) {
    try {
      const text = (await readLimited(join(rootAbs, dir, 'tsconfig.json'), maxFileBytes)).toString('utf8');
      const a = readAliases(dir, text);
      if (a) aliases.push(a);
    } catch {
      // no tsconfig here
    }
  }
  const pkgDirs = [...dirs].sort((a, b) => b.length - a.length);
  const moduleOf = (file: string): string => {
    const dir = pkgDirs.find((d) => isUnder(file, d) && d !== file) ?? '.';
    return dir === '.' ? basename(rootAbs) : basename(dir);
  };

  const linked = link({
    facts,
    clientDirs: stack.clientDirs,
    serverDirs: stack.serverDirs,
    moduleOf,
    resolveImport: createResolver(fileSet, aliases),
  });
  diagnostics.push(...linked.diagnostics);
  // E23: the graph is empty only when the stack is unsupported (returned above) or no client network
  // call was found (link returns no nodes exactly then). graph.empty is emitted exactly in those cases.
  if (linked.nodes.length === 0) diagnostics.push({ code: 'graph.empty', severity: 'info', args: [] });

  const graph: Graph = {
    schemaVersion: SCHEMA_VERSION,
    project,
    nodes: linked.nodes,
    flows: linked.flows,
  };
  return finish(graph, diagnostics, { filesRead, cacheHits, nodesOmitted: linked.nodesOmitted });
}
