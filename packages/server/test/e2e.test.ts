/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): exit criterion 2. ONE real end-to-end run on a COPY of fixtures/team-chat: the real server, the real analyzer,
// the real recorder (Express + Vite + a headless Chromium), the real findings engine. No fakes.
// Local runs on a root container need ATLAS_NO_SANDBOX=1 and ATLAS_CHROMIUM_PATH (as in the recorder tests); CI sets neither.
// The fixture uses the ports of its run.json (3001 and 5173): this file must not run next to another file that uses them (vitest.config: fileParallelism false).
import { cp, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAtlasServer } from '../src/index.ts';
import { gatherFacts, tapStderr, withFacts } from './diag.ts';
import {
  FIXTURES,
  FINDING_FILE,
  FLOW_ID,
  NODE_ID,
  RECORDER_MODULES,
  RULE,
  call,
  canaries,
  cleanupAfterAll,
  drainLog,
  expectClean,
  expectError,
  expectedGraph,
  finished,
  hashTree,
  json,
  openSse,
  parseData,
  postJob,
  tmp,
  unwrap,
  waitFor,
  waitJob,
} from './helpers.ts';

cleanupAfterAll();

describe('exit criterion 2: team-chat through the real server and the real libraries', () => {
  it(
    'E2E: analysis done + graph equals expected-graph.json; one code/med/med finding; a record job (SSE steps) gives rec/high/high at client/src/api.js:18 with 2 candidates; ignore POST/DELETE; fixture untouched; no trust = record 403',
    async () => {
      const fixture = join(FIXTURES, 'team-chat');
      const fixtureHash = await hashTree(fixture);
      const root = join(await tmp(), 'team-chat');
      await cp(fixture, root, { recursive: true });
      await mkdir(join(root, 'node_modules'));
      for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
      const srv = await createAtlasServer({ rootDir: root, trust: true });
      const m = { port: srv.port, token: srv.token };
      drainLog();
      try {
        // 1. the automatic analysis (no POST) ends done; the graph is the golden one
        await waitFor(async () => {
          const r = await call(m, { path: '/api/session' });
          return r.status === 200 && json(r).jobs.running === null ? true : undefined;
        }, 'automatic analysis over', 120_000);
        const g = await call(m, { path: '/api/graph' });
        expect(g.status).toBe(200);
        const golden = JSON.parse((await readFile(join(fixture, 'expected-graph.json'), 'utf8')).replace(/\r\n/g, '\n'));
        expect(unwrap(json(g), 'graph')).toEqual(golden);
        expect(json(g).diagnostics).toEqual([]);
        expect(json(await call(m, { path: '/api/session' }))).toMatchObject({ trust: { granted: true }, project: { name: 'team-chat' }, isolation: 'none' });

        // 2. findings from the code alone: one finding, source code, med/med
        const f1 = json(await call(m, { path: '/api/findings' }));
        expect(f1.apiVersion).toBe(1);
        expect(f1.findings).toHaveLength(1);
        expect(f1.findings[0]).toMatchObject({ rule: RULE, source: 'code', severity: 'med', confidence: 'med', file: FINDING_FILE, ignored: false, nodeId: NODE_ID, flowId: FLOW_ID });
        expect(f1.nodes[NODE_ID]).toMatchObject({ title: 'deleteMessage()', kind: 'client' });
        expect(Object.keys(f1.nodes[NODE_ID]).sort()).toEqual(['file', 'kind', 'title']);
        expect(f1.flows[FLOW_ID]).toEqual({ name: 'DELETE /api/messages/:id' });
        expect(Object.keys(f1.nodes).sort()).toEqual([...new Set([...f1.findings.flatMap((f: any) => [f.nodeId, f.routeNodeId]), ...f1.findings.flatMap((f: any) => f.evidence.filter((e: any) => e.kind === 'graph').map((e: any) => e.ref))])].sort());

        // R4-1 (M4.3b): when the record/link part fails or times out, the message says WHY (last job, recorder diagnostics, observations, durations, stderr tail; redacted)
        const tap = tapStderr();
        let recordJobId: string | null = null;
        try {
          await withFacts(
            'record job -> rec finding (e2e)',
            async () => {
            // 3. a record job: SSE shows its steps, it ends done
            const sse = await openSse(m);
            await sse.waitForEvent((e) => e.event === 'hello', 'hello');
            const post = await postJob(m, 'record');
            expect(post.status).toBe(202);
            const id = json(post).jobId;
            recordJobId = id;
            const done = await waitJob(m, id, finished, 'record job finished', 170_000);
            expect(done, JSON.stringify(done.error ?? {})).toMatchObject({ status: 'done' });
            await sse.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === id && parseData(e).status === 'done', 'done on the stream');
            const steps = sse.events.filter((e) => e.event === 'job').map(parseData).filter((d) => d.jobId === id).map((d) => d.step).filter((x) => x !== null);
            const uniq = steps.filter((x, i) => steps.indexOf(x) === i);
            expect(uniq).toContain('record');
            expect(uniq.indexOf('link')).toBeGreaterThan(uniq.indexOf('record'));
            sse.close();

            // 4. the recording and the finding with the evidence: rec / high / high at client/src/api.js:18
            const rec = await call(m, { path: '/api/recording' });
            expect(rec.status).toBe(200);
            expect(unwrap(json(rec), 'recording').flows.length).toBeGreaterThan(0);
            const f2 = json(await call(m, { path: '/api/findings' }));
            expect(f2.findings).toHaveLength(1);
            expect(f2.findings[0]).toMatchObject({ rule: RULE, source: 'rec', severity: 'high', confidence: 'high', file: FINDING_FILE, line: 18, ignored: false, fixable: true });
            expect(f2.findings[0].candidates.map((c: any) => c.id)).toEqual(['guard-status', 'drop-json']);

            },
            () =>
              gatherFacts({
                getJson: async (path) => {
                  const r = await call(m, { path });
                  return { status: r.status, body: r.body.startsWith('{') ? json(r) : {} };
                },
                jobId: recordJobId,
                stderr: tap.lines(),
                secrets: [srv.token, root],
              }),
            [srv.token, root],
          );
        } finally {
          tap.stop();
        }

        // 5. ignore: POST writes the file in the project copy, DELETE restores
        const ign = await call(m, { method: 'POST', path: '/api/ignore', json: { rule: RULE, file: FINDING_FILE, line: 18 } });
        expect(ign.status).toBe(200);
        expect(json(ign).findings[0].ignored).toBe(true);
        const entries = JSON.parse(await readFile(join(root, '.system-atlas', 'ignore.json'), 'utf8'));
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ rule: RULE, file: FINDING_FILE, line: 18, by: 'local' });
        expect(entries[0].at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect((await readdir(join(root, '.system-atlas'))).filter((n) => n.includes('.tmp-'))).toEqual([]);
        expect(json(await call(m, { path: '/api/findings' })).findings[0].ignored).toBe(true);
        const un = await call(m, { method: 'DELETE', path: '/api/ignore', json: { rule: RULE, file: FINDING_FILE, line: 18 } });
        expect(un.status).toBe(200);
        expect(json(un).findings[0].ignored).toBe(false);
        expect(json(await call(m, { path: '/api/findings' })).findings[0].ignored).toBe(false);
        expect(JSON.parse(await readFile(join(root, '.system-atlas', 'ignore.json'), 'utf8').catch(() => '[]'))).toEqual([]);

        // 6. no machine path, token, sentinel, response body or stack in anything the server said
        // (the recorded CLIENT error text `SyntaxError: Failed to execute 'json' ...` of the golden recording is legitimate data the app itself
        // produced, so the generic `Error: ` pattern is left out here; paths, token, sentinels and stack frames stay forbidden)
        const cn = canaries(root, srv.token);
        cn.patterns = cn.patterns.filter((p) => String(p) !== String(/Error: /));
        expect(cn.patterns.length).toBeGreaterThan(0);
        for (const r of drainLog()) expectClean(r.rawHead + '\n' + r.body, cn, `${r.status}`);
      } finally {
        await srv.close();
      }
      // the fixture itself was never touched (the run happened in the copy)
      expect(await hashTree(fixture)).toBe(fixtureHash);
      await writeFile(join(root, 'marker'), 'x'); // (the copy is ours; this only proves the folder is still writable by the test)

      // 7. without trust: record is 403, analysis still works
      const noTrust = await createAtlasServer({ rootDir: root, trust: false });
      const n = { port: noTrust.port, token: noTrust.token };
      try {
        await waitFor(async () => {
          const r = await call(n, { path: '/api/graph' });
          return r.status === 200 ? true : undefined;
        }, 'analysis without trust', 120_000);
        expectError(await postJob(n, 'record'), 403, 'trust.required');
        expectError(await postJob(n, 'test'), 403, 'trust.required');
        const a = await postJob(n, 'analyze');
        expect(a.status).toBe(202);
        expect((await waitJob(n, json(a).jobId, finished, 'analyze done', 120_000)).status).toBe('done');
        expect(unwrap(json(await call(n, { path: '/api/graph' })), 'graph').nodes.length).toBe(expectedGraph().nodes.length);
        expect(json(await call(n, { path: '/api/session' })).trust).toEqual({ granted: false });
      } finally {
        await noTrust.close();
      }
    },
    420_000,
  );
});
