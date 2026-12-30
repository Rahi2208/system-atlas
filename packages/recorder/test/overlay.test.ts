// M4.4b round 9 (tester): `StartOpts.overlay` (passed through `ObserveOpts` and `RecordOpts`) of A-M4.4-22. RED ON PURPOSE until the recorder has the option.
// Spec ids: A-M4.4-22 (applied after the recorder's own copy, only inside it, same validation rules as the runner, `overlay.invalid` with args []
// before any child starts), E8 of M3 (the user's folder is byte-identical).
// Real runs: a tiny HTTP app (startApp serves the patched file) and the real team-chat copy (recordApp: the recorded 204 flow has no JSON client error).
// Local runs on a root container need ATLAS_NO_SANDBOX=1 and ATLAS_CHROMIUM_PATH in the SHELL. Pinned readings: F-57 .. F-59 in 03-tests.md.
import { cp, mkdir, readFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GraphSchema, RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Graph } from '@system-atlas/schema';
import { observeApp, recordApp, startApp } from '../src/index.ts';
import type { RunningApp } from '../src/index.ts';
import { FIXTURE_TEAM_CHAT, IS_WINDOWS, RECORDER_MODULES, accepts, cleanupAfterAll, freePort, hashTree, makeProject, tmp } from './helpers.ts';

cleanupAfterAll();

type Overlay = { rel: string; text: string }[];
const running: RunningApp[] = [];
afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
});
/** the option is not in the types yet: casts keep this file compiling before AND after the coder adds it */
const asOpts = <T>(o: Record<string, unknown>): T => o as unknown as T;
async function thrownBy(p: Promise<unknown>): Promise<{ code: string; args: unknown[]; message: string; name: string } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { name?: string; code?: string; args?: unknown[]; message?: string };
    return { name: String(x.name), code: String(x.code), args: x.args ?? [], message: String(x.message) };
  }
}
const graphOf = async (): Promise<Graph> => GraphSchema.parse(JSON.parse((await readFile(join(FIXTURE_TEAM_CHAT, 'expected-graph.json'), 'utf8')).replace(/\r\n/g, '\n')));

const ORIGINAL_APP = `require('node:http').createServer((q, r) => { r.end('original'); }).listen(Number(process.env.PORT), process.env.HOST);\n`;
const PATCHED_APP = `require('node:http').createServer((q, r) => { r.end('patched'); }).listen(Number(process.env.PORT), process.env.HOST);\n`;
const get = async (port: number): Promise<string> => (await fetch(`http://127.0.0.1:${port}/`)).text();

describe('A-M4.4-22 startApp: the app really serves the patched file, only inside the copy', () => {
  it('happy-path: with the overlay the app answers `patched`; the user folder is byte-identical; the copy has the patched text, the user file the original', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, code: ORIGINAL_APP, readyPath: '/' }] });
    const before = await hashTree(root);
    const workRoot = await tmp('atlas-work-');
    const app = await startApp(asOpts({ rootDir: root, trust: true, workRoot, overlay: [{ rel: 'app.js', text: PATCHED_APP }] satisfies Overlay }));
    running.push(app);
    expect(await get(port)).toBe('patched');
    expect(await readFile(join(app.copyDir, 'app.js'), 'utf8')).toBe(PATCHED_APP);
    expect(await readFile(join(root, 'app.js'), 'utf8')).toBe(ORIGINAL_APP);
    expect(await hashTree(root)).toBe(before);
    await app.stop();
    running.pop();
    expect(await readdir(workRoot), 'the copy is removed on stop').toEqual([]);
    expect(await hashTree(root)).toBe(before);
  });

  it('control: without the overlay the same project answers `original`', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, code: ORIGINAL_APP, readyPath: '/' }] });
    const app = await startApp({ rootDir: root, trust: true, workRoot: await tmp('atlas-work-') });
    running.push(app);
    expect(await get(port)).toBe('original');
  });

  it('A-M4.4-22: the overlay is applied BEFORE anything runs: the very first answer is already the patched one', async () => {
    const port = await freePort();
    const markers = await tmp('atlas-marker-');
    const marker = join(markers, 'first.txt');
    // the app writes which text it was started with the moment it starts
    const app1 = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ORIGINAL');\n${ORIGINAL_APP}`;
    const app2 = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'PATCHED');\n${PATCHED_APP}`;
    const root = await makeProject({ processes: [{ name: 'a', port, code: app1, readyPath: '/' }] });
    const app = await startApp(asOpts({ rootDir: root, trust: true, workRoot: await tmp('atlas-work-'), overlay: [{ rel: 'app.js', text: app2 }] }));
    running.push(app);
    expect(await readFile(marker, 'utf8')).toBe('PATCHED');
  });
});

const BAD_RELS: [string, string][] = [
  ['empty', ''],
  ['dotdot at the start', '../app.js'],
  ['dotdot in the middle', 'x/../app.js'],
  ['absolute posix', '/etc/passwd.js'],
  ['absolute with the project path', 'ABS'],
  ['drive letter', 'C:app.js'],
  ['backslash', 'sub\\app.js'],
  ['newline', 'ap\np.js'],
  ['NUL', 'ap\u0000p.js'],
  ['DEL', 'ap\u007fp.js'],
  ['.git', '.git/x.js'],
  ['.system-atlas', '.system-atlas/x.js'],
  ['node_modules', 'node_modules/x.js'],
  ['node_modules deeper', 'sub/node_modules/x.js'],
  ['extension json', 'package.json'],
  ['no extension', 'app'],
  ['upper case extension', 'APP.JS'],
  ['a file that does not exist', 'nope.js'],
  ['a folder named like a file', 'dir.js'],
];

describe('A-M4.4-22 startApp validation: overlay.invalid, args [], before any child process starts', () => {
  for (const [name, rel0] of BAD_RELS) {
    it(`E-overlay ${name}: startApp rejects, the app never started (no marker, port still free), the copy is removed, user folder untouched`, async () => {
      const port = await freePort();
      const markers = await tmp('atlas-marker-');
      const marker = join(markers, 'ran');
      const app = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n${ORIGINAL_APP}`;
      const root = await makeProject({ processes: [{ name: 'a', port, code: app, readyPath: '/' }], files: { 'dir.js/inner.txt': 'x' } });
      const rel = rel0 === 'ABS' ? join(root, 'app.js') : rel0;
      const workRoot = await tmp('atlas-work-');
      const before = await hashTree(root);
      const e = await thrownBy(startApp(asOpts({ rootDir: root, trust: true, workRoot, overlay: [{ rel, text: PATCHED_APP }] })));
      expect(e, 'expected a rejection').not.toBeNull();
      expect(e?.name).toBe('AtlasError');
      expect(e?.code).toBe('overlay.invalid');
      expect(e?.args).toEqual([]);
      expect(e?.message).not.toContain(root);
      expect(await readdir(markers), 'no app process started').toEqual([]);
      expect(await accepts(port)).toBe(false);
      expect(await readdir(workRoot)).toEqual([]);
      expect(await hashTree(root)).toBe(before);
    });
  }

  it.skipIf(IS_WINDOWS)('E-overlay a LINK in the project is not in the copy: naming it is overlay.invalid', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, code: ORIGINAL_APP, readyPath: '/' }] });
    await symlink(join(root, 'app.js'), join(root, 'link.js'));
    const e = await thrownBy(startApp(asOpts({ rootDir: root, trust: true, workRoot: await tmp('atlas-work-'), overlay: [{ rel: 'link.js', text: PATCHED_APP }] })));
    expect(e?.code).toBe('overlay.invalid');
    expect(e?.args).toEqual([]);
    expect(await accepts(port)).toBe(false);
  });

  it('E-overlay more than 5 entries, and a text over 1 MiB: overlay.invalid (exactly 1 MiB is not)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, code: ORIGINAL_APP, readyPath: '/' }] });
    const six: Overlay = Array.from({ length: 6 }, () => ({ rel: 'app.js', text: PATCHED_APP }));
    const e6 = await thrownBy(startApp(asOpts({ rootDir: root, trust: true, workRoot: await tmp('atlas-work-'), overlay: six })));
    expect(e6?.code).toBe('overlay.invalid');
    expect(e6?.args).toEqual([]);
    const big = PATCHED_APP + '//' + 'x'.repeat(1024 * 1024 - PATCHED_APP.length - 2) + '\n';
    expect(Buffer.byteLength(big)).toBe(1024 * 1024 + 1);
    const eBig = await thrownBy(startApp(asOpts({ rootDir: root, trust: true, workRoot: await tmp('atlas-work-'), overlay: [{ rel: 'app.js', text: big }] })));
    expect(eBig?.code).toBe('overlay.invalid');
    expect(eBig?.args).toEqual([]);
    expect(await accepts(port)).toBe(false);
    const exact = big.slice(0, -1).slice(0, 1024 * 1024 - 1) + '\n';
    expect(Buffer.byteLength(exact)).toBe(1024 * 1024);
    const app = await startApp(asOpts({ rootDir: root, trust: true, workRoot: await tmp('atlas-work-'), overlay: [{ rel: 'app.js', text: exact }] }));
    running.push(app); // F-57: a 1 MiB text of comments after the app code is valid JS, and it starts
    expect(await get(port)).toBe('patched');
  });

  it('E-overlay one bad entry among good ones refuses the whole call; wrong shapes are overlay.invalid, never a TypeError', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, code: ORIGINAL_APP, readyPath: '/' }] });
    const shapes: unknown[] = [
      [{ rel: 'app.js', text: PATCHED_APP }, { rel: '../evil.js', text: 'x' }],
      'app.js',
      [null],
      [{ rel: 5, text: PATCHED_APP }],
      [{ rel: 'app.js', text: 5 }],
      [{ rel: 'app.js' }],
      [['app.js', PATCHED_APP]],
    ];
    for (const overlay of shapes) {
      const workRoot = await tmp('atlas-work-');
      const e = await thrownBy(startApp(asOpts({ rootDir: root, trust: true, workRoot, overlay })));
      expect(e?.name, JSON.stringify(overlay)).toBe('AtlasError');
      expect(e?.code, JSON.stringify(overlay)).toBe('overlay.invalid');
      expect(e?.args).toEqual([]);
      expect(await readdir(workRoot)).toEqual([]);
    }
    expect(await accepts(port)).toBe(false);
  });

  it('F-58: the trust gate comes first: trust false + a bad overlay is still trust.required', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, code: ORIGINAL_APP }] });
    const e = await thrownBy(startApp(asOpts({ rootDir: root, trust: false, overlay: [{ rel: '../x.js', text: 'x' }] })));
    expect(e?.code).toBe('trust.required');
  });
});

describe('A-M4.4-22 observeApp and recordApp take the same option and the same rules', () => {
  for (const [name, rel0] of [BAD_RELS[1]!, BAD_RELS[4]!, BAD_RELS[10]!, BAD_RELS[14]!, BAD_RELS[17]!]) {
    it(`E-overlay ${name}: observeApp and recordApp reject with overlay.invalid (args []), no app started, no browser needed`, async () => {
      const port = await freePort();
      const markers = await tmp('atlas-marker-');
      const marker = join(markers, 'ran');
      const app = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n${ORIGINAL_APP}`;
      const root = await makeProject({ processes: [{ name: 'a', port, code: app, readyPath: '/' }] });
      const rel = rel0 === 'ABS' ? join(root, 'app.js') : rel0;
      const overlay = [{ rel, text: PATCHED_APP }];
      const before = await hashTree(root);
      const eo = await thrownBy(observeApp(asOpts({ rootDir: root, trust: true, workRoot: await tmp('atlas-work-'), overlay })));
      expect(eo?.code).toBe('overlay.invalid');
      expect(eo?.args).toEqual([]);
      const er = await thrownBy(recordApp(asOpts({ rootDir: root, trust: true, workRoot: await tmp('atlas-work-'), graph: await graphOf(), overlay })));
      expect(er?.code).toBe('overlay.invalid');
      expect(er?.args).toEqual([]);
      expect(await readdir(markers), 'no app process started').toEqual([]);
      expect(await accepts(port)).toBe(false);
      expect(await hashTree(root)).toBe(before);
    });
  }
});

describe('A-M4.4-22 recordApp on the real team-chat copy with a patched client/src/api.js', () => {
  it('happy-path: the recorded DELETE (204) flow has NO client error with the patched file; the user folder is byte-identical; the copy is removed', async () => {
    const root = join(await tmp(), 'team-chat');
    const workRoot = await tmp('atlas-wr-');
    await cp(FIXTURE_TEAM_CHAT, root, { recursive: true });
    await mkdir(join(root, 'node_modules'));
    for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
    const api = join(root, 'client', 'src', 'api.js');
    const orig = (await readFile(api, 'utf8')).replace(/\r\n/g, '\n');
    const at = orig.lastIndexOf('  return res.json();');
    expect(at, 'fixture changed: the finding line moved').toBeGreaterThan(0);
    // the drop-json candidate: same line count, so the graph of expected-graph.json still fits
    const patched = orig.slice(0, at) + '  return null;' + orig.slice(at + '  return res.json();'.length);
    expect(patched.split('\n')).toHaveLength(orig.split('\n').length);
    const before = await hashTree(root);
    const rec = await recordApp(asOpts({ rootDir: root, trust: true, graph: await graphOf(), workRoot, overlay: [{ rel: 'client/src/api.js', text: patched }] satisfies Overlay }));
    expect(RuntimeRecordingSchema.safeParse(rec).success).toBe(true);
    const del = rec.flows.find((f) => f.flowId === 'request:DELETE /api/messages/:id');
    expect(del, 'the DELETE flow was recorded').toBeDefined();
    expect(del?.steps[2]).toMatchObject({ httpStatus: 204, status: 'ok' });
    expect(del?.clientErrors, 'no JSON client error: the app really ran the patched api.js').toEqual([]);
    expect(rec.flows.flatMap((f) => f.clientErrors).filter((e) => /JSON/.test(e.message))).toEqual([]);
    expect(rec.health.find((h) => h.nodeId === 'client:client/src/api.js#deleteMessage')?.status).toBe('ok');
    expect(await readFile(api, 'utf8')).toBe(orig.replace(/\n/g, (await readFile(api, 'utf8')).includes('\r\n') ? '\r\n' : '\n'));
    expect(await hashTree(root), 'E8: the user folder is byte-identical').toBe(before);
    expect(await readdir(workRoot)).toEqual([]);
  }, 240_000);

  it('control (no overlay): the unpatched file DOES give the JSON client error on the DELETE flow (so the test above proves the overlay, not a lucky run)', async () => {
    const root = join(await tmp(), 'team-chat');
    await cp(FIXTURE_TEAM_CHAT, root, { recursive: true });
    await mkdir(join(root, 'node_modules'));
    for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
    const rec = await recordApp({ rootDir: root, trust: true, graph: await graphOf(), workRoot: await tmp('atlas-wr-') });
    const del = rec.flows.find((f) => f.flowId === 'request:DELETE /api/messages/:id');
    expect(del?.clientErrors.some((e) => /JSON/.test(e.message))).toBe(true);
  }, 240_000);
});
