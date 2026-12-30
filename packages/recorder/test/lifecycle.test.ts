// M3.3a LIFECYCLE (tester): observeApp ALWAYS closes the browser and stops the app, whatever goes wrong; the copy is removed and
// the user's folder is untouched (E8). Spec ids: M3.3-1 (browser.missing), M3.3-2 (browser closed in finally), M3-1 (whole tree killed), E3, E8, E28.
// Process checks use `ps` (POSIX). On Windows they are skipped with a reason: the A-13 gap (no process-tree proof on Windows) stays.
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AtlasError, observeApp } from '../src/index.ts';
import type { ObserveOpts, ObserveResult } from '../src/index.ts';
import { IS_WINDOWS, accepts, cleanupAfterAll, isAlive, trackBrowsers, freePort, hashTree, makeProject, pidsWithCmd, psTable, readLines, tmp, waitFor, withEnv } from './helpers.ts';

cleanupAfterAll();

const BUTTONS: Record<string, string> = {
  hold: `<button onclick="fetch('/hold').catch(function () {})">hold</button>`,
  die: `<button onclick="fetch('/die').catch(function () {})">die</button>`,
  after: `<button onclick="fetch('/after').catch(function () {})">after</button>`,
};
const PAGE_APP = (log: string, buttons: string[]): string => `
const http = require('node:http'); const fs = require('node:fs');
const log = (l) => fs.appendFileSync(${JSON.stringify(log)}, l + '\\n');
const PAGE = ${JSON.stringify('<!doctype html><html><body>' + buttons.map((b) => BUTTONS[b]).join('') + '</body></html>')};
http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  log('GET ' + u.pathname);
  if (u.pathname === '/') { r.setHeader('content-type', 'text/html'); return r.end(PAGE); }
  if (u.pathname === '/hold') return; // never answers
  if (u.pathname === '/die') { r.end('bye'); setTimeout(() => process.exit(1), 20); return; }
  r.end('ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

interface Env {
  root: string;
  workRoot: string;
  web: number;
  log: string;
  hashBefore: string;
  tracker: { stop(): number[] };
}

async function setup(buttons: string[] = ['hold']): Promise<Env> {
  const dir = await tmp();
  const log = join(dir, 'life.log');
  await writeFile(log, '');
  const web = await freePort();
  const root = await makeProject({ processes: [{ name: 'web', port: web, code: PAGE_APP(log, buttons) }] });
  const workRoot = join(dir, 'work');
  await mkdir(workRoot);
  return { root, workRoot, web, log, hashBefore: await hashTree(root), tracker: IS_WINDOWS ? { stop: () => [] } : trackBrowsers() };
}

/** After a run (finished or thrown): nothing of it is left. Every wait has a bound; the condition is what we assert on. */
async function expectClean(e: Env): Promise<void> {
  expect(await hashTree(e.root), 'the original project folder changed (E8)').toBe(e.hashBefore);
  const gone = await waitFor(async () => ((await readdir(e.workRoot)).length === 0 ? true : undefined), 15_000, 100);
  expect(gone, `the copy was not removed: ${(await readdir(e.workRoot)).join(', ')}`).toBe(true);
  const free = await waitFor(async () => ((await accepts(e.web)) ? undefined : true), 15_000, 100);
  expect(free, `port ${e.web} still accepts connections`).toBe(true);
  if (IS_WINDOWS) return; // ps is POSIX: the A-13 gap stays on Windows
  const nodes = await waitFor(() => (pidsWithCmd(e.workRoot).length === 0 ? true : undefined), 15_000, 100);
  expect(nodes, `processes of this run are left: ${pidsWithCmd(e.workRoot).join(',')}`).toBe(true);
  const mine = e.tracker.stop();
  const chrome = await waitFor(() => (mine.filter((p) => isAlive(p)).length === 0 ? true : undefined), 15_000, 100);
  expect(chrome, `browser processes of this run are left: ${mine.filter((p) => isAlive(p)).join(',')}`).toBe(true);
}

/** is this pid a descendant of this test process? (so we only ever kill renderers of OUR browser) */
function descendant(pid: number): boolean {
  const byPid = new Map(psTable().map((p) => [p.pid, p.ppid]));
  for (let cur = byPid.get(pid), i = 0; cur !== undefined && cur > 1 && i < 50; cur = byPid.get(cur), i++) if (cur === process.pid) return true;
  return false;
}

const observe = (e: Env, extra: Partial<ObserveOpts> = {}): Promise<ObserveResult> => observeApp({ rootDir: e.root, trust: true, workRoot: e.workRoot, ...extra });

describe('LIFECYCLE: observeApp closes the browser and stops the app, always (M3.3-2, E3, E8)', () => {
  it('happy path: after a normal run nothing is left, the copy is gone, the original is unchanged', async () => {
    const e = await setup();
    const r = await observe(e, { maxActions: 1 });
    expect(r.observations).toHaveLength(1);
    await expectClean(e);
  }, 120_000);

  it('M3.3-2: the app dies in the middle of the run (a click makes it exit): the run still ends (resolve or a clear error) and nothing is left', async () => {
    const e = await setup(['die', 'after']);
    const out = await observe(e).then(
      (r) => ({ r }),
      (err: unknown) => ({ err }),
    );
    // the page's buttons are die, after. `die` kills the app, then `after` fails to connect.
    if ('r' in out) {
      expect(out.r.observations.map((o) => o.action.label)).toEqual(expect.arrayContaining(['die']));
      const after = out.r.observations.find((o) => o.action.label === 'after');
      if (after !== undefined) expect(after.requests.every((q) => q.failed || q.status === null || q.status === 200)).toBe(true);
    } else {
      expect(out.err).toBeInstanceOf(AtlasError); // a clear error, never a raw crash
    }
    expect(readLines(e.log)).toContain('GET /die');
    await expectClean(e);
  }, 120_000);

  it('M3.3-2: abort through AbortSignal while the run is in progress: rejects with AtlasError aborted, and nothing is left', async () => {
    const e = await setup();
    const ac = new AbortController();
    // abort on a CONDITION: the moment the page's first click reaches the app (/hold is the first button)
    const watcher = (async () => {
      const seen = await waitFor(() => (readLines(e.log).includes('GET /hold') ? true : undefined), 60_000, 50);
      expect(seen).toBe(true);
      ac.abort();
    })();
    const t0 = Date.now();
    const err = await observe(e, { signal: ac.signal }).then(
      () => undefined,
      (x: unknown) => x,
    );
    await watcher;
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('aborted');
    expect(Date.now() - t0, 'abort did not end the run in time').toBeLessThan(40_000);
    await expectClean(e);
  }, 120_000);

  it('M3.3-2: a signal that is already aborted: rejects, starts nothing that stays', async () => {
    const e = await setup();
    const ac = new AbortController();
    ac.abort();
    const err = await observe(e, { signal: ac.signal }).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('aborted');
    await expectClean(e);
  }, 120_000);

  it.skipIf(IS_WINDOWS)('M3.3-2: the browser page crashes (its renderer is killed while a click is waiting): the run ends, nothing is left', async () => {
    const e = await setup();
    const killer = (async () => {
      const seen = await waitFor(() => (readLines(e.log).includes('GET /hold') ? true : undefined), 60_000, 50);
      expect(seen).toBe(true);
      // renderer processes of THIS run: browser processes that were not there before and are `--type=renderer`
      const renderers = await waitFor(() => {
        const rows = psTable().filter((p) => /--type=renderer/.test(p.cmd) && /chrom|headless/i.test(p.cmd) && descendant(p.pid));
        return rows.length > 0 ? rows : undefined;
      }, 10_000, 50);
      expect(renderers, 'no renderer process found to kill').toBeDefined();
      for (const p of renderers ?? []) process.kill(p.pid, 'SIGKILL');
    })();
    const out = await observe(e).then(
      (r) => ({ r }),
      (err: unknown) => ({ err }),
    );
    await killer;
    if ('err' in out) expect(out.err).toBeInstanceOf(AtlasError);
    else expect(out.r.observations.length).toBeGreaterThanOrEqual(1);
    await expectClean(e);
  }, 120_000);
});

describe('LIFECYCLE: browser.missing (M3.3-1)', () => {
  const noPath = (hint: string, extra: string[]): void => {
    for (const bad of [homedir(), process.cwd(), tmpdirOf(), ...extra]) expect(hint, `hint holds "${bad}"`).not.toContain(bad);
    expect(hint).not.toMatch(/[A-Za-z]:\\/); // a Windows drive path
    expect(hint).not.toMatch(/(^|[\s"'(=])\/[^\s/]+\/[^\s/]+/); // a POSIX path with two or more parts
    expect(hint).not.toMatch(/\n\s+at /); // no stack
    expect(hint.length).toBeLessThanOrEqual(220);
  };
  const tmpdirOf = (): string => (process.env['TMPDIR'] ?? '/tmp').replace(/\/+$/, '');

  it('M3.3-1: ATLAS_CHROMIUM_PATH points to a file that does not exist: AtlasError browser.missing with a short hint (no stack, no absolute path), the app is stopped', async () => {
    const e = await setup();
    const missing = join(await tmp(), 'no-such-dir', 'chrome-missing-binary');
    const err = await withEnv({ ATLAS_CHROMIUM_PATH: missing }, () => observe(e)).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(err).toBeInstanceOf(AtlasError);
    const a = err as AtlasError;
    expect(a.code).toBe('browser.missing');
    // The old test "empty PLAYWRIGHT_BROWSERS_PATH" is gone: Playwright reads that variable when it is IMPORTED, so setting it inside a
    // test did nothing, and on CI the browser IS installed. A missing executable path proves the same thing and never depends on the machine.
    expect(String(a.args[0])).toMatch(/not installed|did not start/i);
    expect(a.args.length).toBeGreaterThanOrEqual(1); // the hint, and (CI fix of the coder) a short redacted excerpt of Chromium's own reason
    expect(a.args.length).toBeLessThanOrEqual(2);
    expect(a.message).toBe('browser.missing'); // the message is the code, not a stack
    for (const arg of a.args) {
      expect(typeof arg).toBe('string');
      noPath(String(arg), [missing, 'no-such-dir']);
    }
    await expectClean(e);
  }, 120_000);
});
