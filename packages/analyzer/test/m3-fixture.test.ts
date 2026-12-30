// M3-5 (tester, M3.1): the team-chat fixture change must not move the M1 contract.
// - expected-graph.json is byte-identical to `main`
// - the analyzer output still equals it
// - run.json is committed (not ignored), while the root `.system-atlas/` stays ignored
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RunConfigSchema } from '@system-atlas/schema';
import { analyze } from '../src/index.ts';
import { cleanupTmpAfterAll, tmp } from './helpers.ts';

cleanupTmpAfterAll();

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const EXPECTED = 'fixtures/team-chat/expected-graph.json';
const RUN_JSON = 'fixtures/team-chat/.system-atlas/run.json';

function git(args: string[]): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) };
  } catch (e) {
    const x = e as { status?: number; stdout?: string };
    return { code: x.status ?? -1, out: x.stdout ?? '' };
  }
}
const inGit = git(['rev-parse', '--is-inside-work-tree']).out.trim() === 'true';
const mainRef = ['main', 'origin/main'].find((r) => git(['rev-parse', '--verify', '--quiet', `${r}^{commit}`]).code === 0);

describe('M3-5 fixture contract', () => {
  it('M3-5: expected-graph.json is byte-identical to main (git diff main -- <file> is empty)', (ctx) => {
    if (!inGit || mainRef === undefined) {
      const why = 'no git checkout or no main branch here (a shallow CI checkout); the analyzer-equals-file test below still runs';
      console.warn(`SKIP: ${why}`);
      ctx.skip(why);
      return;
    }
    const d = git(['diff', mainRef, '--', EXPECTED]);
    expect(d.code).toBe(0);
    expect(d.out).toBe('');
    // and the committed blob equals the working file byte for byte (no CRLF conversion, no edit)
    const onMain = execFileSync('git', ['show', `${mainRef}:${EXPECTED}`], { cwd: REPO });
    expect(Buffer.compare(onMain, readFileSync(join(REPO, EXPECTED)))).toBe(0);
  });

  it('M3-5: the analyzer output for fixtures/team-chat still equals expected-graph.json (nodes, project, flows as kind + steps), with no diagnostics', async () => {
    const r = await analyze({ rootDir: join(REPO, 'fixtures', 'team-chat'), cacheDir: await tmp('atlas-cache-') });
    const expected = JSON.parse(readFileSync(join(REPO, EXPECTED), 'utf8')) as { schemaVersion: number; project: unknown; nodes: unknown; flows: { kind: string; steps: unknown }[] };
    const stable = (v: unknown): string =>
      JSON.stringify(v, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
    expect(r.graph.schemaVersion).toBe(expected.schemaVersion);
    expect(stable(r.graph.project)).toBe(stable(expected.project));
    expect(stable(r.graph.nodes)).toBe(stable(expected.nodes));
    const flows = (fs: { kind: string; steps: unknown }[]): string[] => fs.map((f) => JSON.stringify({ kind: f.kind, steps: f.steps })).sort();
    expect(flows(r.graph.flows)).toEqual(flows(expected.flows));
    expect(r.diagnostics).toEqual([]);
  });

  it('M3-5: run.json is committed: `git check-ignore` finds nothing and git tracks the file', (ctx) => {
    if (!inGit) {
      ctx.skip('not a git checkout');
      return;
    }
    const ign = git(['check-ignore', '-v', RUN_JSON]);
    expect(ign.code, `git check-ignore says: ${ign.out}`).toBe(1); // 1 = not ignored
    expect(ign.out).toBe('');
    expect(git(['ls-files', '--error-unmatch', RUN_JSON]).code, 'tracked by git').toBe(0);
  });

  it('M3-5: the root `.system-atlas/` (a user\'s own run folder) is STILL ignored; only fixtures/**/.system-atlas/ is let through', (ctx) => {
    if (!inGit) {
      ctx.skip('not a git checkout');
      return;
    }
    expect(git(['check-ignore', '-q', '.system-atlas/run.json']).code).toBe(0);
    expect(git(['check-ignore', '-q', 'packages/foo/.system-atlas/run.json']).code).toBe(0);
    expect(git(['check-ignore', '-q', 'fixtures/other/.system-atlas/run.json']).code, 'fixtures/**/ is let through').toBe(1);
  });

  it('M3-5: the committed run.json passes the strict RunConfigSchema and has the two processes of the spec (3001 server, then 5173 client)', () => {
    const cfg = RunConfigSchema.parse(JSON.parse(readFileSync(join(REPO, RUN_JSON), 'utf8')));
    expect(cfg.processes.map((p) => [p.name, p.cwd, p.script, p.port])).toEqual([
      ['server', 'server', 'start', 3001],
      ['client', 'client', 'dev', 5173],
    ]);
    expect(cfg.baseUrl).toBe('http://127.0.0.1:5173');
  });

  it('M3-5: the client dev script is exactly the one of the spec (Vite on 127.0.0.1:5173, strict port)', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'fixtures/team-chat/client/package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['dev']).toBe('vite --host 127.0.0.1 --port 5173 --strictPort');
    const cfg = readFileSync(join(REPO, 'fixtures/team-chat/client/vite.config.js'), 'utf8');
    expect(cfg).toContain('/api');
    expect(cfg).toContain('http://127.0.0.1:3001');
  });
});
