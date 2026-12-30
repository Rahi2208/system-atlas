import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { GraphSchema } from '@system-atlas/schema';
import type { Flow, Graph } from '@system-atlas/schema';
import { AtlasError, detectStack } from '../src/index.ts';
import { canonical, cleanupTmpAfterAll, codes, copyFixture, fixture, run, tmp } from './helpers.ts';

cleanupTmpAfterAll();
const execFileP = promisify(execFile);

const expectedOf = (name: string): Graph =>
  GraphSchema.parse(JSON.parse(readFileSync(join(fixture(name), 'expected-graph.json'), 'utf8')));

// Spec gap: M1.4 does not define request flow `id`, `name` or the order of the flows list.
// So flows are compared on what the spec defines: kind + steps (+ id for the render flow, which M1.4 names).
const flowView = (f: Flow): string =>
  JSON.stringify(f.kind === 'render' ? { id: f.id, kind: f.kind, steps: f.steps } : { kind: f.kind, steps: f.steps });
const flowViews = (flows: Flow[]): string[] => flows.map(flowView).sort();

function expectGraphMatches(actual: Graph, expected: Graph): void {
  expect(actual.schemaVersion).toBe(expected.schemaVersion);
  expect(actual.project).toEqual(expected.project);
  expect(actual.nodes).toEqual(expected.nodes); // ids, order, meta, module, file:line, sorted by (tier, order, id)
  expect(flowViews(actual.flows)).toEqual(flowViews(expected.flows));
  expect(new Set(actual.flows.map((f) => f.id)).size).toBe(actual.flows.length); // ids unique
  expect(GraphSchema.safeParse(actual).success).toBe(true);
}

describe('M1.7 detectStack on the 4 fixtures (E17, E4)', () => {
  it('E4: detectStack team-chat is supported (client/ + server/ layout)', async () => {
    const s = await detectStack(fixture('team-chat'));
    expect(s).toMatchObject({ supported: true, frontend: 'react', backend: 'express' });
    expect(s.clientDirs).toEqual(['client']);
    expect(s.serverDirs).toEqual(['server']);
  });
  it('E4: detectStack todo-clean is supported', async () => {
    const s = await detectStack(fixture('todo-clean'));
    expect(s).toMatchObject({ supported: true, frontend: 'react', backend: 'express' });
  });
  it('E4: detectStack broken-start is supported (a syntax error does not change the stack)', async () => {
    const s = await detectStack(fixture('broken-start'));
    expect(s).toMatchObject({ supported: true, frontend: 'react', backend: 'express' });
  });
  it('E17: detectStack unsupported-stack is NOT supported and says why', async () => {
    const s = await detectStack(fixture('unsupported-stack'));
    expect(s.supported).toBe(false);
    expect(s.frontend).toBeNull();
    expect(s.backend).toBeNull();
    expect(s.reasons.map((r) => r.code)).toContain('stack.unsupported');
  });
});

describe('M1.4 team-chat (happy-path)', () => {
  it('happy-path M1.4: analyze(team-chat) matches expected-graph.json', async () => {
    const r = await run(fixture('team-chat'));
    expectGraphMatches(r.graph, expectedOf('team-chat'));
  });

  it('M1.4: team-chat has no warn or error diagnostics', async () => {
    const r = await run(fixture('team-chat'));
    expect(r.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
  });

  it('M1.4: the 204 bug is visible in the graph (deleteMessage parsesJson + DELETE route statuses [204])', async () => {
    const { graph } = await run(fixture('team-chat'));
    const del = graph.nodes.find((n) => n.id === 'client:client/src/api.js#deleteMessage');
    const route = graph.nodes.find((n) => n.id === 'route:DELETE /api/messages/:id');
    expect(del?.meta?.parsesJson).toBe(true);
    expect(route?.meta?.statuses).toEqual([204]);
  });

  it('M1.4: every flow step points at an existing node', async () => {
    const { graph } = await run(fixture('team-chat'));
    const ids = new Set(graph.nodes.map((n) => n.id));
    for (const f of graph.flows) for (const s of f.steps) expect([s.from, s.to].every((i) => ids.has(i))).toBe(true);
  });

  it('M1.4: the 3 api.js order values follow the line order in api.js', async () => {
    const { graph } = await run(fixture('team-chat'));
    const api = graph.nodes.filter((n) => n.file.startsWith('client/src/api.js:'));
    const byLine = [...api].sort((a, b) => Number(a.file.split(':')[1]) - Number(b.file.split(':')[1]));
    expect(byLine.map((n) => n.order)).toEqual([3, 4, 5]);
  });

  it('M1.4: nodes are sorted by (tier, order, id)', async () => {
    const { graph } = await run(fixture('team-chat'));
    const keys = graph.nodes.map((n) => [n.tier, n.order, n.id] as const);
    const sorted = [...keys].sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
    expect(keys).toEqual(sorted);
  });
});

describe('M1.5 other fixtures', () => {
  it('happy-path M1.5: analyze(todo-clean) matches expected-graph.json', async () => {
    const r = await run(fixture('todo-clean'));
    expectGraphMatches(r.graph, expectedOf('todo-clean'));
  });

  it('M1.5: todo-clean has no warn/error diagnostics', async () => {
    const r = await run(fixture('todo-clean'));
    expect(r.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
  });

  it('E22: analyze(broken-start) does not throw and reports parse.failed (error) for server/index.js', async () => {
    const r = await run(fixture('broken-start'));
    const pf = r.diagnostics.filter((d) => d.code === 'parse.failed');
    expect(pf).toHaveLength(1);
    expect(pf[0]).toMatchObject({ severity: 'error', file: 'server/index.js' });
  });

  it('M1.5 broken-start: route.unreachable for both routes in server/routes.js', async () => {
    const r = await run(fixture('broken-start'));
    const ru = r.diagnostics.filter((d) => d.code === 'route.unreachable');
    expect(ru).toHaveLength(2);
    expect(ru.every((d) => d.file === 'server/routes.js')).toBe(true);
    expect(ru.map((d) => d.line).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([6, 10]);
  });

  it('M1.5 broken-start: fetch.unmatched for each client call (2)', async () => {
    const r = await run(fixture('broken-start'));
    expect(codes(r).filter((c) => c === 'fetch.unmatched')).toHaveLength(2);
  });

  it('M1.5 broken-start: client nodes kept, no app node, no route nodes, no request flows', async () => {
    const r = await run(fixture('broken-start'));
    expectGraphMatches(r.graph, expectedOf('broken-start'));
    expect(r.graph.nodes.some((n) => n.kind === 'service')).toBe(false);
    expect(r.graph.flows.filter((f) => f.kind === 'request')).toEqual([]);
  });

  it('E17/E23 M1.5: analyze(unsupported-stack) returns an empty graph with stack.unsupported + graph.empty', async () => {
    const r = await run(fixture('unsupported-stack'));
    expect(r.graph.nodes).toEqual([]);
    expect(r.graph.flows).toEqual([]);
    expect(codes(r).sort()).toEqual(['graph.empty', 'stack.unsupported']);
    expectGraphMatches(r.graph, expectedOf('unsupported-stack'));
  });
});

describe('determinism and bad folders', () => {
  it('determinism: two runs on team-chat (fresh caches) give byte-identical JSON', async () => {
    const a = await run(fixture('team-chat'));
    const b = await run(fixture('team-chat'));
    expect(canonical(a)).toBe(canonical(b));
    expect(JSON.stringify(a.graph)).toBe(JSON.stringify(b.graph));
  });

  it('determinism: warm cache run gives the same graph bytes as a cold run', async () => {
    const cold = await run(fixture('todo-clean'));
    const cacheDir = await tmp('atlas-warm-');
    await run(fixture('todo-clean'), { cacheDir });
    const warm = await run(fixture('todo-clean'), { cacheDir });
    expect(JSON.stringify(warm.graph)).toBe(JSON.stringify(cold.graph));
    expect(JSON.stringify(warm.diagnostics)).toBe(JSON.stringify(cold.diagnostics));
  });

  it('determinism: relative rootDir gives the same graph as absolute', async () => {
    const abs = await run(fixture('team-chat'));
    const rel = await run(fixture('team-chat').replace(process.cwd(), '.'));
    expect(JSON.stringify(rel.graph)).toBe(JSON.stringify(abs.graph));
  });

  it('M1.3: missing folder throws AtlasError folder.notFound', async () => {
    const err = await run('/definitely/not/here/atlas').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('folder.notFound');
  });

  it('M1.3: a file instead of a folder throws AtlasError folder.notDirectory', async () => {
    const err = await run(join(fixture('team-chat'), 'client', 'package.json')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('folder.notDirectory');
  });

  it('M1.3: stats are numbers and filesRead counts the 10 team-chat source files', async () => {
    const r = await run(fixture('team-chat'));
    expect(r.stats.filesRead).toBe(10);
    expect(r.stats.cacheHits).toBe(0);
    expect(r.stats.nodesOmitted).toBe(0);
    expect(r.stats.ms).toBeGreaterThanOrEqual(0);
  });

  it('E19: fixtures have no node_modules and are analyzed without install', async () => {
    for (const name of ['team-chat', 'todo-clean', 'broken-start', 'unsupported-stack']) {
      for (const sub of ['', 'client', 'server']) {
        await expect(stat(join(fixture(name), sub, 'node_modules'))).rejects.toThrow();
      }
    }
    const r = await run(fixture('team-chat'));
    expect(r.graph.nodes.length).toBeGreaterThan(0);
  });
});

describe('M1.8 item 3: pnpm analyze dev script', () => {
  const script = fileURLToPath(new URL('../src/dev-analyze.ts', import.meta.url));
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const runScript = (dir: string) =>
    execFileP(process.execPath, ['--import', 'tsx', script, dir], { cwd: root, maxBuffer: 10_000_000 });

  it('M1.8: dev script prints {graph, diagnostics, stats} that matches the team-chat expected graph, exit 0', async () => {
    const copy = await copyFixture('team-chat');
    const { stdout } = await runScript(copy);
    const out = JSON.parse(stdout) as { graph: Graph; diagnostics: unknown[]; stats: { ms: number } };
    expect(Object.keys(out).sort()).toEqual(['diagnostics', 'graph', 'stats']);
    // the copy lives in a temp folder, so project.name is the temp folder name; everything else must match
    const expected = expectedOf('team-chat');
    expectGraphMatches(
      { ...out.graph, project: { ...out.graph.project, name: expected.project.name } },
      expected,
    );
  }, 60_000);

  it('M1.8: dev script exits 1 on a missing folder', async () => {
    const err = await runScript('/definitely/not/here/atlas').catch((e: { code?: number; stderr?: string }) => e);
    expect((err as { code?: number }).code).toBe(1);
    expect(String((err as { stderr?: string }).stderr)).toContain('folder.notFound');
  }, 60_000);
});
