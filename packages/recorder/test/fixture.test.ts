// The real fixture (M3-5): fixtures/team-chat starts from its committed run.json, answers through the Vite proxy,
// the 204 bug is there, and stop() leaves nothing (E3/E28/E8). This test is about the fixture, so it uses its
// own ports 3001 and 5173 (the recorder test files run one after the other).
import { cp, mkdir, readdir, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { planStart, startApp } from '../src/index.ts';
import { IS_WINDOWS, accepts, cleanupAfterAll, hashTree, isAlive, psTable, tmp } from './helpers.ts';

cleanupAfterAll();

const FIXTURE = fileURLToPath(new URL('../../../fixtures/team-chat', import.meta.url));
const OWN_MODULES = fileURLToPath(new URL('../node_modules', import.meta.url));

async function project(): Promise<string> {
  const dir = join(await tmp(), 'team-chat');
  await cp(FIXTURE, dir, { recursive: true });
  await mkdir(join(dir, 'node_modules'));
  for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) {
    await symlink(join(OWN_MODULES, name), join(dir, 'node_modules', name), 'junction');
  }
  return dir;
}

describe('M3-5 team-chat starts and stops', () => {
  it('happy-path: both processes start in order, the proxy answers, the 204 bug is in the server, stop() leaves nothing, the original is unchanged', async () => {
    const root = await project();
    const before = await hashTree(root);
    const plan = await planStart(root);
    expect('processes' in plan && plan.processes.map((p) => [p.name, p.port])).toEqual([['server', 3001], ['client', 5173]]);
    const app = await startApp({ rootDir: root, trust: true, readyTimeoutMs: 60_000 });
    let tree: number[] = [];
    try {
      expect((await fetch('http://127.0.0.1:5173/api/messages')).status).toBe(200); // through the Vite proxy
      const sent = await fetch('http://127.0.0.1:3001/api/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ author: 'tester', text: 'hello' }),
      });
      expect(sent.status).toBeLessThan(300);
      const list = (await (await fetch('http://127.0.0.1:3001/api/messages')).json()) as { id: number }[];
      expect(list.length).toBeGreaterThan(0);
      const del = await fetch(`http://127.0.0.1:3001/api/messages/${list[0]?.id}`, { method: 'DELETE' });
      expect(del.status, 'the 204 bug: the server answers 204 with no body').toBe(204);
      expect(await del.text()).toBe('');
      expect(await accepts(3001)).toBe(true);
      if (!IS_WINDOWS) {
        const table = psTable();
        const seed = table.filter((r) => r.cmd.includes(app.copyDir));
        expect(seed.length).toBeGreaterThanOrEqual(2); // server + vite
        const set = new Set(seed.map((r) => r.pid));
        for (let grew = true; grew; ) {
          grew = false;
          for (const r of table) {
            if (!set.has(r.pid) && (set.has(r.ppid) || seed.some((s) => s.pgid === r.pgid))) {
              set.add(r.pid);
              grew = true;
            }
          }
        }
        tree = [...set];
      }
    } finally {
      await app.stop();
    }
    expect(await accepts(3001)).toBe(false);
    expect(await accepts(5173)).toBe(false);
    expect(tree.filter((p) => isAlive(p))).toEqual([]);
    await expect(stat(app.copyDir)).rejects.toThrow();
    expect(await hashTree(root), 'original (with its node_modules links and no chat.db)').toBe(before);
    expect((await readdir(join(root, 'server'))).includes('chat.db')).toBe(false);
  });

  it('E9: team-chat with port 3001 already taken -> app.portBusy [3001] and port 5173 is not touched', async () => {
    const root = await project();
    const { occupy } = await import('./helpers.ts');
    const blocker = await occupy(3001);
    try {
      await expect(startApp({ rootDir: root, trust: true })).rejects.toMatchObject({ code: 'app.portBusy', args: [3001] });
      expect(await accepts(5173)).toBe(false);
    } finally {
      blocker.close();
    }
  });
});
