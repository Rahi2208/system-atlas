// Test helpers for packages/findings (tester, M4.1, tests-first). Nothing here is production code.
// Data comes from the committed fixtures; hand-made graphs are built here so every case is explicit.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';
import { GraphSchema, RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Graph, RecordedFlow, RuntimeRecording } from '@system-atlas/schema';

export const IS_WINDOWS = process.platform === 'win32';
export const FIXTURES = fileURLToPath(new URL('../../../fixtures/', import.meta.url));

// the team-chat DELETE case (spec "Context")
export const NODE = 'client:client/src/api.js#deleteMessage';
export const ROUTE = 'route:DELETE /api/messages/:id';
export const FLOW = 'request:DELETE /api/messages/:id';
export const APP = 'service:server/index.js#app';

const readJson = (p: string): unknown => JSON.parse(readFileSync(p, 'utf8').replace(/\r\n/g, '\n'));
/** a FRESH parsed copy every call, so a test can edit it */
export const graphOf = (name: string): Graph => GraphSchema.parse(readJson(join(FIXTURES, name, 'expected-graph.json')));
export const golden = (): RuntimeRecording => RuntimeRecordingSchema.parse(readJson(join(FIXTURES, 'team-chat', 'expected-recording.json')));
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.getOwnPropertyNames(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

// ---------------------------------------------------------------- golden recording edits
export const deleteFlow = (rec: RuntimeRecording): RecordedFlow => {
  const f = rec.flows.find((x) => x.flowId === FLOW);
  if (!f) throw new Error('golden has no DELETE flow');
  return f;
};
/** the client -> app step of a recorded flow */
export const appStep = (f: RecordedFlow): RecordedFlow['steps'][number] => {
  const s = f.steps.find((x) => x.to.startsWith('service:'));
  if (!s) throw new Error('no client->app step');
  return s;
};
export const setHealth = (rec: RuntimeRecording, nodeId: string, status: 'ok' | 'slow' | 'error' | 'unseen'): void => {
  const h = rec.health.find((x) => x.nodeId === nodeId);
  if (!h) throw new Error(`no health for ${nodeId}`);
  h.status = status;
};
/** the golden where the app COPES: 204 and no client error, node health ok */
export function copingRecording(): RuntimeRecording {
  const rec = golden();
  deleteFlow(rec).clientErrors = [];
  setHealth(rec, NODE, 'ok');
  return rec;
}

// ---------------------------------------------------------------- hand-made graphs (E61, sort order, hostile strings)
export interface Pair {
  fn: string; // function name
  file?: string; // default client/src/api.js
  line?: number; // default 10
  method?: string; // default DELETE
  path: string; // /api/x/:id
  statuses?: number[]; // default [204]
  parsesJson?: boolean; // default true
}

export function handGraph(pairs: Pair[]): Graph {
  const nodes: Graph['nodes'] = [{ id: APP, title: 'Express app', file: 'server/index.js:4', kind: 'service', tier: 2, order: 0, module: 'server' }];
  const flows: Graph['flows'] = [];
  const seen = new Set<string>();
  pairs.forEach((p, i) => {
    const file = p.file ?? 'client/src/api.js';
    const method = p.method ?? 'DELETE';
    const fnId = `client:${file}#${p.fn}`;
    const routeNode = `route:${method} ${p.path}`;
    if (!seen.has(fnId)) {
      seen.add(fnId);
      nodes.push({ id: fnId, title: `${p.fn}()`, file: `${file}:${p.line ?? 10}`, kind: 'client', tier: 0, order: i, module: 'client', meta: { parsesJson: p.parsesJson ?? true } });
    }
    nodes.push({ id: routeNode, title: `${method} ${p.path}`, file: `server/routes.js:${20 + i}`, kind: 'service', tier: 2, order: i + 1, module: 'server', meta: { statuses: p.statuses ?? [204] } });
    flows.push({
      id: `request:${method} ${p.path}`,
      kind: 'request',
      name: `${method} ${p.path}`,
      steps: [
        { from: fnId, to: APP, label: `${method} ${p.path}` },
        { from: APP, to: routeNode, label: 'route' },
      ],
    });
  });
  return GraphSchema.parse({ schemaVersion: 1, project: { name: 'hand', stack: { frontend: 'react', backend: 'express' } }, nodes, flows });
}

export interface RecFlow {
  flowId: string | null;
  fnId: string;
  httpStatus?: number;
  stepStatus?: 'ok' | 'error';
  link?: 'trace' | 'time';
  errors?: { message: string; file?: string; line?: number; nodeId?: string }[];
}
/** a recording built on the golden's labels, with the flows given here (so only the flows differ) */
export function handRecording(flows: RecFlow[]): RuntimeRecording {
  const base = golden();
  base.actions = flows.map((_, i) => ({ id: `a${i + 1}`, kind: 'click' as const, label: `act${i + 1}`, selector: '' }));
  base.flows = flows.map((f, i) => ({
    actionId: `a${i + 1}`,
    flowId: f.flowId,
    steps: [
      { from: 'client:client/src/App.jsx#App', to: f.fnId, label: 'call', durationMs: 5, status: 'ok' as const, link: 'trace' as const },
      {
        from: f.fnId,
        to: APP,
        label: 'x',
        durationMs: 5,
        status: f.stepStatus ?? ('ok' as const),
        ...(f.httpStatus === undefined ? {} : { httpStatus: f.httpStatus }),
        link: f.link ?? ('trace' as const),
      },
    ],
    clientErrors: f.errors ?? [],
  }));
  base.health = [];
  return RuntimeRecordingSchema.parse(base);
}

// ---------------------------------------------------------------- temp dirs, hashing (readIgnore tests)
const made: string[] = [];
export async function tmp(prefix = 'atlas-find-t-'): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}
export function cleanupAfterAll(): void {
  afterAll(async () => {
    for (const d of made) await rm(d, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  });
}

/** names + kinds + content hash of every file + link targets, so ANY change in the folder changes the hash (FIFO and devices are not opened) */
export async function hashTree(root: string): Promise<string> {
  const h = createHash('sha256');
  const walk = async (dir: string, rel: string): Promise<void> => {
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      const full = join(dir, name);
      const r = `${rel}/${name}`;
      const st = await lstat(full);
      if (st.isSymbolicLink()) h.update(`L ${r} -> ${await readlink(full)}\n`);
      else if (st.isDirectory()) {
        h.update(`D ${r}\n`);
        await walk(full, r);
      } else if (st.isFile()) h.update(`F ${r} ${st.size} ${createHash('sha256').update(await readFile(full)).digest('hex')}\n`);
      else h.update(`O ${r}\n`);
    }
  };
  await walk(root, '');
  return h.digest('hex');
}

export async function writeIgnore(root: string, content: string | Buffer): Promise<string> {
  await mkdir(join(root, '.system-atlas'), { recursive: true });
  const p = join(root, '.system-atlas', 'ignore.json');
  await writeFile(p, content);
  return p;
}

/** make a symlink; null when this machine cannot (Windows without the privilege) */
export async function tryLink(target: string, path: string): Promise<string | null> {
  try {
    await symlink(target, path, 'file');
    return null;
  } catch (e) {
    return (e as Error).message.slice(0, 80);
  }
}
export function tryMkfifo(path: string): string | null {
  if (IS_WINDOWS) return 'no FIFO on Windows';
  try {
    execFileSync('mkfifo', [path]);
    return null;
  } catch (e) {
    return `mkfifo failed: ${(e as Error).message.slice(0, 60)}`;
  }
}

export const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ rule: 'no-json-on-204', file: 'client/src/api.js', by: 'dev', at: '2026-11-26', ...over });
