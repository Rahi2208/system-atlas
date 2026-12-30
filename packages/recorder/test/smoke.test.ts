// M3.1 smoke check (coder). Only proves the code runs: start team-chat, answer through the Vite proxy, stop.
// The full test suite for the spec is the tester's job.
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { AtlasError, planStart, readAllSpans, readSpans, startApp } from '../src/index.ts';
import { onlyFile, waitSpans } from './helpers.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FIXTURE = join(HERE, '..', '..', '..', 'fixtures', 'team-chat');
const OWN_MODULES = join(HERE, '..', 'node_modules');
const made: string[] = [];
afterAll(async () => {
  for (const d of made) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

/** a copy of team-chat with a throwaway node_modules whose entries link to this repo's installed packages */
async function project(): Promise<string> {
  const dir = join(await realpath(await mkdtemp(join(tmpdir(), 'atlas-rec-'))), 'proj');
  made.push(dir);
  await cp(FIXTURE, dir, { recursive: true });
  await mkdir(join(dir, 'node_modules'));
  for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) {
    await symlink(join(OWN_MODULES, name), join(dir, 'node_modules', name), 'junction');
  }
  return dir;
}

it('plans team-chat from run.json', async () => {
  const root = await project();
  const plan = await planStart(root);
  expect('processes' in plan && plan.processes.map((p) => [p.name, p.entry, p.args])).toEqual([
    ['server', 'server/index.js', []],
    ['client', 'node_modules/vite/bin/vite.js', ['--host', '127.0.0.1', '--port', '5173', '--strictPort']],
  ]);
});

it('missing run.json is app.unsupported', async () => {
  const root = await project();
  await rm(join(root, '.system-atlas'), { recursive: true });
  expect(await planStart(root)).toEqual({ code: 'app.unsupported', severity: 'error', args: ['run.json'] });
});

it('starts team-chat, serves through the proxy, stops and leaves nothing', async () => {
  const root = await project();
  const before = (await readdir(root)).sort();
  const server = await readdir(join(root, 'server'));
  const app = await startApp({ rootDir: root, trust: true });
  try {
    const res = await fetch('http://127.0.0.1:5173/api/messages');
    expect(res.status).toBe(200);
    // port busy while it runs
    await expect(startApp({ rootDir: root, trust: true })).rejects.toMatchObject({ code: 'app.portBusy', args: [3001] });
  } finally {
    await app.stop();
  }
  await expect(fetch('http://127.0.0.1:5173/')).rejects.toThrow();
  await expect(fetch('http://127.0.0.1:3001/api/messages')).rejects.toThrow();
  expect((await readdir(root)).sort()).toEqual(before); // the user's folder is untouched (no chat.db)
  expect(await readdir(join(root, 'server'))).toEqual(server);
  await expect(readdir(app.copyDir)).rejects.toThrow();
});

it('trust gate and a start failure', async () => {
  const root = await project();
  await expect(startApp({ rootDir: root, trust: false as true })).rejects.toBeInstanceOf(AtlasError);
  await rm(join(root, 'node_modules', 'express'));
  const err = await startApp({ rootDir: root, trust: true, readyTimeoutMs: 5000 }).catch((e: unknown) => e);
  expect(err).toMatchObject({ code: 'app.startFailed', args: ['server', 'exit', expect.stringContaining('express')] });
});

// M3.2 smoke (coder): the real team-chat gives http + express + sqlite spans for a POST and a DELETE (204),
// and a canary in the body, query, header and cookie never reaches the spans file.
it('spans: team-chat POST and DELETE give http, express and sqlite spans, and no canary is written', async () => {
  const root = await project();
  const app = await startApp({ rootDir: root, trust: true });
  try {
    expect(app.spansFiles).toEqual({ server: join(app.copyDir, '.atlas', 'spans-0.jsonl') });
    const base = 'http://127.0.0.1:3001/api/messages';
    const post = await fetch(`${base}?secretq=CANARY_QUERY`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer CANARY_HEADER', cookie: 'sid=CANARY_COOKIE', 'user-agent': 'CANARY_UA' },
      body: JSON.stringify({ author: 'CANARY_BODY_AUTHOR', text: 'CANARY_BODY_TEXT' }),
    });
    expect(post.status).toBe(201);
    const { id } = (await post.json()) as { id: number };
    expect((await fetch(`${base}/${id}`, { method: 'DELETE' })).status).toBe(204);
    const r = await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s['http.status_code'] === 204) && x.spans.some((s) => s['http.status_code'] === 201));
    const http = r.spans.filter((s) => s.kind === 1);
    expect(http.map((s) => [s['http.method'], s['http.route'], s['http.status_code']])).toEqual(
      expect.arrayContaining([
        ['POST', '/api/messages', 201],
        ['DELETE', '/api/messages/:id', 204],
      ]),
    );
    expect(r.spans.some((s) => s.name.startsWith('request handler'))).toBe(true); // express
    const db = r.spans.filter((s) => s['db.system'] === 'sqlite').map((s) => s['db.statement']);
    expect(db).toEqual(expect.arrayContaining(['INSERT INTO messages (author, text) VALUES (?, ?)', 'DELETE FROM messages WHERE id = ?']));
    expect(r.invalid).toBe(0);
    expect(r.hookError).toBe(false);
    expect(await readFile(onlyFile(app), 'utf8')).not.toMatch(/CANARY|secretq|Bearer|sid=/i);
  } finally {
    await app.stop();
  }
});

it('spans: false starts the app without the hook', async () => {
  const root = await project();
  const app = await startApp({ rootDir: root, trust: true, spans: false });
  try {
    expect((await fetch('http://127.0.0.1:3001/api/messages')).status).toBe(200);
    expect((await readAllSpans(app.spansFiles)).spans).toEqual([]);
  } finally {
    await app.stop();
  }
});

// M3.2 fix pass (coder): A-M3-14 and A-M3-15, small checks. The full suite is the tester's job.
it('spans: a request to a path with no route gives a span without http.route and no path segment in the file', async () => {
  const root = await project();
  const app = await startApp({ rootDir: root, trust: true });
  try {
    expect((await fetch('http://127.0.0.1:3001/CANARY_PATH_SEG/CANARY_ID_42')).status).toBe(404);
    const r = await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s['http.status_code'] === 404));
    const span = r.spans.find((s) => s.kind === 1 && s['http.status_code'] === 404);
    expect(span).toBeDefined();
    expect(span).not.toHaveProperty('http.route');
    expect(await readFile(onlyFile(app), 'utf8')).not.toMatch(/CANARY/i);
  } finally {
    await app.stop();
  }
});

it('readSpans: the hookError marker gives hook.failed (warn, args [code])', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atlas-rec-')));
  made.push(dir);
  const file = join(dir, 'spans.jsonl');
  await writeFile(file, JSON.stringify({ marker: 'hookError', code: 'ERR_MODULE_NOT_FOUND' }) + '\n');
  const r = await readSpans(file);
  expect(r.hookError).toBe(true);
  expect(r.diagnostics).toEqual([{ code: 'hook.failed', severity: 'warn', args: ['ERR_MODULE_NOT_FOUND'] }]);
});
