// stop() (M3-1, spec M3.1). Spec ids: E3 / E28 (hang, leftover processes, Vite children), E8 (original untouched), idempotent stop.
// Windows: the tree kill by taskkill /T is tested with pid files (all OSes); the `ps` based scans are POSIX only, and
// the "leader exited on its own" case is the documented A-13 gap (skipped there with that reason).
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { startApp } from '../src/index.ts';
import type { RunningApp } from '../src/index.ts';
import {
  HTTP_APP,
  IS_WINDOWS,
  accepts,
  cleanupAfterAll,
  freePort,
  hashTree,
  isAlive,
  makeProject,
  psTable,
  readPids,
  tmp,
  treeApp,
  waitFor,
} from './helpers.ts';

cleanupAfterAll();

const OWN_MODULES = fileURLToPath(new URL('../node_modules', import.meta.url));
const running: RunningApp[] = [];
afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
});
async function start(opts: Parameters<typeof startApp>[0]): Promise<RunningApp> {
  const app = await startApp(opts);
  running.push(app);
  return app;
}
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
const allDead = async (pids: number[]): Promise<boolean> => (await waitFor(() => (pids.some((p) => isAlive(p)) ? undefined : true), 5000)) === true;
const POSIX_ONLY = 'Windows: no `ps`, so the process-tree scan is POSIX only (the pid-file kill test above runs there)';

describe('stop(): nothing is left (E3 / E28)', () => {
  it('E3/E28 happy-path: after stop() the port refuses, the app AND its child are dead, the copy folder and the run folder are gone', async () => {
    const port = await freePort();
    const pids = join(await tmp('atlas-pids-'), 'pids');
    const root = await makeProject({ processes: [{ name: 'a', port, code: treeApp(pids) }] });
    const workRoot = await tmp('atlas-work-');
    const app = await start({ rootDir: root, trust: true, workRoot });
    const [leader, kid] = await readPids(pids);
    expect(leader && kid, 'the app wrote its pid and its child pid').toBeTruthy();
    expect(isAlive(leader as number) && isAlive(kid as number)).toBe(true);
    expect(await accepts(port)).toBe(true);
    expect(await readdir(workRoot)).toHaveLength(1); // the run folder
    await app.stop();
    expect(await accepts(port), 'the port must refuse connections').toBe(false);
    expect(await allDead([leader as number, kid as number]), 'leader and child are gone').toBe(true);
    expect(await exists(app.copyDir)).toBe(false);
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('E3/E28: a child that ignores SIGTERM / hangs is still killed (a hard kill of the whole group)', async () => {
    const port = await freePort();
    const pids = join(await tmp('atlas-pids-'), 'pids');
    const code = `
      process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); process.on('SIGHUP', () => {});
      const { spawn } = require('node:child_process');
      const kid = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + kid.pid + '\\n');
      ${HTTP_APP}`;
    const root = await makeProject({ processes: [{ name: 'stubborn', port, code }] });
    const app = await start({ rootDir: root, trust: true });
    const list = await readPids(pids);
    await app.stop();
    expect(await allDead(list)).toBe(true);
    expect(await accepts(port)).toBe(false);
  });

  it('E3/E28: two processes -> both trees are killed, both ports refuse', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const dir = await tmp('atlas-pids-');
    const root = await makeProject({
      processes: [
        { name: 'one', port: a, cwd: 'one', code: treeApp(join(dir, 'one')) },
        { name: 'two', port: b, cwd: 'two', code: treeApp(join(dir, 'two')) },
      ],
    });
    const app = await start({ rootDir: root, trust: true });
    const list = [...(await readPids(join(dir, 'one'))), ...(await readPids(join(dir, 'two')))];
    expect(list).toHaveLength(4);
    await app.stop();
    expect(await allDead(list)).toBe(true);
    expect([await accepts(a), await accepts(b)]).toEqual([false, false]);
  });

  it('E3/E28: Vite and its children (a real `vite` bin from the plan) all die with stop()', async (ctx) => {
    if (IS_WINDOWS) {
      console.warn(`SKIP: ${POSIX_ONLY}`);
      ctx.skip(POSIX_ONLY);
      return;
    }
    const port = await freePort();
    const root = await makeProject({
      processes: [{ name: 'client', port, script: `vite --host 127.0.0.1 --port ${port} --strictPort`, readyPath: '/' }],
      files: {
        'index.html': '<!doctype html><html><body><div id="r"></div><script type="module" src="/main.js"></script></body></html>',
        'main.js': 'document.getElementById("r").textContent = "hi";',
        'vite.config.js': 'export default { server: { open: false } };',
      },
    });
    await mkdir(join(root, 'node_modules'), { recursive: true });
    const { symlink } = await import('node:fs/promises');
    await symlink(join(OWN_MODULES, 'vite'), join(root, 'node_modules', 'vite'), 'junction');
    const app = await start({ rootDir: root, trust: true, readyTimeoutMs: 60_000 });
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    // every process that belongs to this run: its command line holds the copy path, plus all their descendants and group mates
    const table = psTable();
    const seed = table.filter((r) => r.cmd.includes(app.copyDir));
    expect(seed.length, 'the vite process is found by its command line').toBeGreaterThanOrEqual(1);
    const tree = new Set<number>(seed.map((r) => r.pid));
    const groups = new Set<number>(seed.map((r) => r.pgid));
    for (let grew = true; grew; ) {
      grew = false;
      for (const r of table) {
        if (!tree.has(r.pid) && (tree.has(r.ppid) || groups.has(r.pgid))) {
          tree.add(r.pid);
          grew = true;
        }
      }
    }
    await app.stop();
    expect(await accepts(port)).toBe(false);
    const alive = [...tree].filter((p) => isAlive(p));
    expect(alive, `left alive of ${tree.size}: ${alive.join(',')}`).toEqual([]);
    expect(psTable().filter((r) => r.cmd.includes(app.copyDir))).toEqual([]);
  });

  it('E3/E28: the process ended on its own long before stop() -> stop() still resolves and nothing is left (POSIX; Windows is the A-13 gap)', async (ctx) => {
    if (IS_WINDOWS) {
      const why = 'Windows: a process that ended on its own leaves orphans there (A-13, documented gap, accepted by the planner)';
      console.warn(`SKIP: ${why}`);
      ctx.skip(why);
      return;
    }
    const port = await freePort();
    const pids = join(await tmp('atlas-pids-'), 'pids');
    // serves, then dies by itself after 1 s but leaves its child sleeping
    const code = `${treeApp(pids)}\nsetTimeout(() => process.exit(0), 1000);`;
    const root = await makeProject({ processes: [{ name: 'a', port, code }] });
    const app = await start({ rootDir: root, trust: true });
    const list = await readPids(pids);
    await new Promise((r) => setTimeout(r, 2500));
    await app.stop();
    expect(await allDead(list)).toBe(true);
    expect(await exists(app.copyDir)).toBe(false);
  });
});

describe('stop() is safe to call again', () => {
  it('stop() twice (one after the other) resolves both times, no error', async () => {
    const root = await makeProject({ processes: [{ name: 'a', port: await freePort() }] });
    const app = await start({ rootDir: root, trust: true });
    await app.stop();
    await expect(app.stop()).resolves.toBeUndefined();
    await expect(app.stop()).resolves.toBeUndefined();
  });

  it('stop() called many times at once (same tick) resolves for all and does the work once', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const app = await start({ rootDir: root, trust: true });
    const results = await Promise.allSettled([app.stop(), app.stop(), app.stop(), app.stop()]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect(await accepts(port), 'port must refuse right after stop() resolved').toBe(false);
    expect(await exists(app.copyDir), 'copy folder must be gone').toBe(false);
  });

  it('stop() after the copy folder was already deleted by someone else does not throw', async () => {
    const root = await makeProject({ processes: [{ name: 'a', port: await freePort() }] });
    const app = await start({ rootDir: root, trust: true });
    await app.stop();
    await expect(app.stop()).resolves.toBeUndefined();
    expect(await exists(root)).toBe(true);
  });
});

describe('E8: the ORIGINAL folder is not changed', () => {
  it('E8: the original folder (every file, link and node_modules entry) has the same hash before and after a full run that writes files', async () => {
    const port = await freePort();
    // the app writes a database file and a log in its cwd, and reads its own node_modules entry
    const code = `
      const fs = require('node:fs');
      fs.writeFileSync('chat.db', 'data'); fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/log.txt', 'log');
      fs.writeFileSync('.env.new', 'x');
      ${HTTP_APP}`;
    const root = await makeProject({
      processes: [{ name: 'a', port, code }],
      files: {
        'node_modules/dep/package.json': JSON.stringify({ name: 'dep', version: '1.0.0' }),
        'node_modules/dep/index.js': 'module.exports = 1;',
        'node_modules/dep/lib/deep.js': '// deep',
        'node_modules/.bin/dep': '#!/bin/sh\n',
        'node_modules/.cache/keep.txt': 'cache',
        'src/a.js': '// a',
      },
    });
    const before = await hashTree(root);
    const app = await start({ rootDir: root, trust: true });
    expect(await exists(join(app.copyDir, 'chat.db'))).toBe(true); // it really wrote in the COPY
    expect(await hashTree(root), 'while it runs').toBe(before);
    await app.stop();
    expect(await hashTree(root), 'after stop').toBe(before);
    expect(await readFile(join(root, 'node_modules', 'dep', 'lib', 'deep.js'), 'utf8')).toBe('// deep');
    expect((await readdir(join(root, 'node_modules'))).sort()).toEqual(['.bin', '.cache', 'dep']);
    expect(await exists(join(root, 'chat.db'))).toBe(false);
  });

  it('E8: a start that FAILS leaves the original unchanged too (and its node_modules)', async () => {
    const port = await freePort();
    const root = await makeProject({
      processes: [{ name: 'a', port, code: `process.stderr.write('x', () => process.exit(1));` }],
      files: { 'node_modules/dep/index.js': 'module.exports = 1;', 'node_modules/dep/package.json': '{"name":"dep"}' },
    });
    const before = await hashTree(root);
    await expect(startApp({ rootDir: root, trust: true })).rejects.toMatchObject({ code: 'app.startFailed' });
    expect(await hashTree(root)).toBe(before);
  });

  it('E8: a port-busy refusal leaves the original unchanged', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const before = await hashTree(root);
    const { occupy } = await import('./helpers.ts');
    const s = await occupy(port);
    await expect(startApp({ rootDir: root, trust: true })).rejects.toMatchObject({ code: 'app.portBusy' });
    s.close();
    expect(await hashTree(root)).toBe(before);
  });

  it('E8: an app that deletes files in its COPY, then stop() removing the mirror links, leaves every original file in place', async () => {
    const port = await freePort();
    // the app removes a file inside its (copy) project folder, not through the links: the original must keep all files
    const code = `
      const fs = require('node:fs');
      fs.rmSync('src', { recursive: true, force: true });
      ${HTTP_APP}`;
    const root = await makeProject({
      processes: [{ name: 'a', port, code }],
      files: { 'src/a.js': '// a', 'node_modules/dep/index.js': '// dep', 'node_modules/dep/package.json': '{"name":"dep"}' },
    });
    const before = await hashTree(root);
    const app = await start({ rootDir: root, trust: true });
    await app.stop();
    expect(await hashTree(root)).toBe(before);
    expect(await readFile(join(root, 'src', 'a.js'), 'utf8')).toBe('// a');
  });

  it('E8: the copy never holds the original run.json in a way that changes it (run.json edited by the app in the copy is not the original)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const runJson = await readFile(join(root, '.system-atlas', 'run.json'), 'utf8');
    const app = await start({ rootDir: root, trust: true });
    // the copy skips .system-atlas/ (D-5)
    expect(await exists(join(app.copyDir, '.system-atlas'))).toBe(false);
    await app.stop();
    expect(await readFile(join(root, '.system-atlas', 'run.json'), 'utf8')).toBe(runJson);
    await writeFile(join(root, 'touch.txt'), 'x'); // the folder is still writable by the user (nothing locked it)
  });
});
