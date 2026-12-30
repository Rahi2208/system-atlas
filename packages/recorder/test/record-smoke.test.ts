// M3.3b smoke (coder): the real team-chat through recordApp, with the graph of fixtures/team-chat/expected-graph.json
// (the analyzer output equals that file: packages/analyzer/test/m3-fixture.test.ts). The full suite is the tester's job.
// Local runs on a root container need ATLAS_NO_SANDBOX=1 and ATLAS_CHROMIUM_PATH; CI sets neither.
import { cp, mkdir, readFile, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createRedactor, parentRedactable } from '@system-atlas/runner';
import { GraphSchema, RuntimeRecordingSchema } from '@system-atlas/schema';
import type { RuntimeRecording } from '@system-atlas/schema';
import { recordApp } from '../src/index.ts';
import { FIXTURE_TEAM_CHAT, RECORDER_MODULES, cleanupAfterAll, tmp } from './helpers.ts';

cleanupAfterAll();

describe('recordApp smoke: team-chat', () => {
  let rec: RuntimeRecording;
  let json: string;
  let root: string;
  let workRoot: string;

  beforeAll(async () => {
    root = join(await tmp(), 'team-chat');
    workRoot = await tmp('atlas-wr-');
    await cp(FIXTURE_TEAM_CHAT, root, { recursive: true });
    await mkdir(join(root, 'node_modules'));
    for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) {
      await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
    }
    const text = (await readFile(join(FIXTURE_TEAM_CHAT, 'expected-graph.json'), 'utf8')).replace(/\r\n/g, '\n');
    const graph = GraphSchema.parse(JSON.parse(text));
    rec = await recordApp({ rootDir: root, trust: true, graph, workRoot });
    json = JSON.stringify(rec);
  }, 180_000);

  it('M3.3b: the recording passes RuntimeRecordingSchema and says what the run was (best-effort guard, no isolation)', () => {
    expect(RuntimeRecordingSchema.parse(JSON.parse(json))).toEqual(rec);
    expect(rec).toMatchObject({ schemaVersion: 1, isolation: 'none', cpuEnforced: false, memoryEnforced: false, networkBlocked: 'best-effort', guard: 'best-effort', truncated: false });
    expect(rec.guardNotCovered).toEqual(expect.arrayContaining(['speculation-prefetch', 'worker-websocket', 'reporting-delivery']));
    expect(rec.workerApisRemoved).toEqual(['WebSocket', 'WebSocketStream', 'WebTransport']);
    expect(rec.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
  });

  it('M3.3b: actions a1 send and a2 delete (no a0); POST flow 201 with INSERT; DELETE flow with server step 204 ok', () => {
    expect(rec.actions.map((a) => [a.id, a.label])).toEqual([
      ['a1', 'send'],
      ['a2', 'delete'],
    ]);
    const post = rec.flows.find((f) => f.flowId === 'request:POST /api/messages');
    expect(post?.actionId).toBe('a1');
    expect(post?.steps.map((s) => s.label)).toEqual(['call', 'POST /api/messages', 'route', 'INSERT']);
    expect(post?.steps[1]).toMatchObject({ httpStatus: 201, status: 'ok', link: 'trace' });
    expect(post?.steps[3]?.durationMs).toBeGreaterThan(0);
    const del = rec.flows.find((f) => f.flowId === 'request:DELETE /api/messages/:id');
    expect(del?.actionId).toBe('a2');
    expect(del?.steps[2]).toMatchObject({ from: 'service:server/index.js#app', to: 'route:DELETE /api/messages/:id', label: 'route', httpStatus: 204, status: 'ok', link: 'trace' });
    expect(del?.clientErrors).toHaveLength(1);
    expect(del?.clientErrors[0]).toMatchObject({ nodeId: 'client:client/src/api.js#deleteMessage', file: 'client/src/api.js' });
    expect(del?.clientErrors[0]?.message).toContain('Unexpected end of JSON input');
  });

  it('M3.3b: health for every graph node: deleteMessage error (the client error), the DELETE route and the table ok, the rest ok or unseen', async () => {
    const graph = GraphSchema.parse(JSON.parse((await readFile(join(FIXTURE_TEAM_CHAT, 'expected-graph.json'), 'utf8')).replace(/\r\n/g, '\n')));
    expect(rec.health.map((h) => h.nodeId)).toEqual(graph.nodes.map((n) => n.id));
    const by = Object.fromEntries(rec.health.map((h) => [h.nodeId, h]));
    expect(by['client:client/src/api.js#deleteMessage']?.status).toBe('error');
    expect(by['route:DELETE /api/messages/:id']?.status).toBe('ok');
    expect(by['db:sqlite#messages']?.status).toBe('ok');
    for (const h of rec.health) {
      if (h.nodeId !== 'client:client/src/api.js#deleteMessage') expect(['ok', 'unseen'], h.nodeId).toContain(h.status);
      expect(h.p95Ms === undefined, h.nodeId).toBe(h.hits === 0);
    }
  });

  it('M3.3b: no copy path, project path, spans.sources or canary in the recording (the M2 redactor leaves the JSON unchanged)', async () => {
    const redact = createRedactor({ copyDir: workRoot, rootDir: root, env: undefined, parentEnv: parentRedactable() });
    expect(redact.plain(json)).toBe(json);
    for (const p of [workRoot, await realpath(workRoot), root, await realpath(root)]) expect(json).not.toContain(p);
    for (const word of ['sources', 'system-atlas-', 'CANARY']) expect(json).not.toContain(word);
  });
});
