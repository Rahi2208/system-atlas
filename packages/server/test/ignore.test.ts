/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): writing `.system-atlas/ignore.json` (E91). Real listener, real findings engine + real readIgnore, fake analyzer (the golden graph).
import { lstat, mkdir, readFile, readdir, rename, stat, symlink, writeFile } from 'node:fs/promises';
import * as realFs from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FINDING_FILE,
  IS_WINDOWS,
  RULE,
  call,
  checkCorsAfterEach,
  cleanupAfterAll,
  expectError,
  hashTree,
  json,
  linkProblem,
  makeProject,
  start,
  tmp,
} from './helpers.ts';
import type { Resp, Started } from './helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

const me = (s: Started): { port: number; token: string } => ({ port: s.srv.port, token: s.srv.token });
const NOW = Date.parse('2026-03-04T23:59:59Z'); // late in the UTC day: a local-time date would be wrong in many time zones
const ignorePath = (root: string): string => join(root, '.system-atlas', 'ignore.json');
const add = (s: Started, body: unknown): Promise<Resp> => call(me(s), { method: 'POST', path: '/api/ignore', json: body });
const del = (s: Started, body: unknown): Promise<Resp> => call(me(s), { method: 'DELETE', path: '/api/ignore', json: body });
const findings = async (s: Started): Promise<any> => json(await call(me(s), { path: '/api/findings' }));
const entry = (file: string, line?: number, extra: Record<string, unknown> = {}): any => ({ rule: RULE, file, ...(line === undefined ? {} : { line }), by: 'other', at: '2020-01-01', ...extra });
const body = (file: string, line?: number): any => ({ rule: RULE, file, ...(line === undefined ? {} : { line }) });
const pretty = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';
const readEntries = async (root: string): Promise<any[]> => JSON.parse((await readFile(ignorePath(root), 'utf8')).replace(/\r\n/g, '\n'));
async function seed(root: string, entries: unknown[], raw?: string): Promise<void> {
  await mkdir(join(root, '.system-atlas'), { recursive: true });
  await writeFile(ignorePath(root), raw ?? pretty(entries));
}
const server = (root?: string): Promise<Started> => start({ trust: false, ...(root ? { rootDir: root } : {}), now: () => NOW });
const leftovers = async (root: string): Promise<string[]> => ((await readdir(join(root, '.system-atlas')).catch(() => [])) as string[]).filter((n) => n !== 'ignore.json');

describe('E91 add (POST /api/ignore)', () => {
  it('E91 happy-path: the first POST creates .system-atlas/ignore.json (pretty, 2 spaces, trailing newline, by local, at = the UTC date), marks the finding ignored and returns the new GET /api/findings body', async () => {
    const s = await server();
    const before = await findings(s);
    const graph = json(await call(me(s), { path: '/api/graph' }));
    expect(typeof graph.analysisRevision).toBe('number');
    expect(before.analysisRevision).toBe(graph.analysisRevision);
    expect(before.findings).toHaveLength(1);
    expect(before.findings[0]).toMatchObject({ ignored: false, file: FINDING_FILE, line: 15 });
    const r = await add(s, body(FINDING_FILE, 15));
    expect(r.status).toBe(200);
    const after = await findings(s);
    expect(json(r)).toEqual(after); // the answer IS the new findings body
    expect(after.analysisRevision).toBe(graph.analysisRevision);
    expect(after.findings[0].ignored).toBe(true);
    const raw = (await readFile(ignorePath(s.root), 'utf8')).replace(/\r\n/g, '\n');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw).toBe(pretty(JSON.parse(raw)));
    expect(raw).toContain('\n  {\n    "'); // 2-space indentation
    expect(JSON.parse(raw)).toEqual([{ rule: RULE, file: FINDING_FILE, line: 15, by: 'local', at: '2026-03-04' }]);
    expect(await leftovers(s.root)).toEqual([]); // no temp file left
  });

  it('E91: a client cannot choose `by` or `at`: those keys are refused (strict body), nothing is written', async () => {
    const s = await server();
    for (const extra of [{ by: 'mallory' }, { at: '1999-01-01' }, { ignored: true }]) {
      expectError(await add(s, { ...body(FINDING_FILE, 15), ...extra }), 400, 'body.invalid');
    }
    await expect(lstat(join(s.root, '.system-atlas'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(IS_WINDOWS)('E91 (POSIX): the new file mode is 0o644 as far as the umask allows, and it is a regular file', async () => {
    const s = await server();
    await add(s, body(FINDING_FILE, 15));
    const st = await lstat(ignorePath(s.root));
    expect(st.isFile()).toBe(true);
    expect(st.mode & 0o777).toBe(0o644 & ~process.umask());
  });

  it('E91 idempotent: the same rule+file+line twice leaves the same bytes (the date of the first stays), both answers are 200; without a line it is a different entry', async () => {
    let t = NOW;
    const s = await start({ trust: false, now: () => t });
    expect((await add(s, body(FINDING_FILE, 15))).status).toBe(200);
    const first = await readFile(ignorePath(s.root), 'utf8');
    t = NOW + 3 * 24 * 3600 * 1000; // three days later
    expect((await add(s, body(FINDING_FILE, 15))).status).toBe(200);
    expect(await readFile(ignorePath(s.root), 'utf8')).toBe(first);
    expect((await add(s, body(FINDING_FILE))).status).toBe(200); // no line = another entry
    expect(await readEntries(s.root)).toHaveLength(2);
  });

  it('E91: entries are written sorted by rule, file, line; older entries keep their own by/at; an entry for another file is kept untouched', async () => {
    const s = await server();
    await seed(s.root, [entry('z/last.js', 3), entry(FINDING_FILE, 99), entry('a/first.js'), entry(FINDING_FILE, 2)]);
    expect((await add(s, body(FINDING_FILE, 15))).status).toBe(200);
    const got = await readEntries(s.root);
    expect(got.map((e) => [e.file, e.line ?? null])).toEqual([
      ['a/first.js', null],
      [FINDING_FILE, 2],
      [FINDING_FILE, 15],
      [FINDING_FILE, 99],
      ['z/last.js', 3],
    ]);
    expect(got.find((e) => e.line === 15)).toMatchObject({ by: 'local', at: '2026-03-04' });
    expect(got.filter((e) => e.line !== 15).every((e) => e.by === 'other' && e.at === '2020-01-01')).toBe(true);
    expect((await readFile(ignorePath(s.root), 'utf8')).replace(/\r\n/g, '\n')).toBe(pretty(got));
  });

  it('E91: the finding must exist: another file, a made-up path, an absolute or parent path, a backslash or NUL path are 400 and write nothing', async () => {
    const s = await server();
    const bad = ['nope/other.js', 'client/src/api.jsx', FINDING_FILE.toUpperCase(), '/etc/passwd', '../outside.js', 'client/../client/src/api.js', 'client\\src\\api.js', 'client/src/api.js\u0000', './client/src/api.js', 'C:/x', '', 'x'.repeat(600)];
    for (const file of bad) {
      const r = await add(s, body(file, 15));
      expect(r.status, JSON.stringify(file.slice(0, 40))).toBe(400);
      expect(['ignore.unknownFinding', 'body.invalid']).toContain(json(r).error.code);
    }
    expectError(await add(s, body('nope/other.js', 15)), 400, 'ignore.unknownFinding');
    await expect(lstat(join(s.root, '.system-atlas'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('E91: a rule that is not in FINDING_RULES, a missing rule/file, a bad line (0, -1, 1.5, "15", null) is 400 body.invalid', async () => {
    const s = await server();
    const bads: unknown[] = [
      { rule: 'other-rule', file: FINDING_FILE },
      { rule: '', file: FINDING_FILE },
      { file: FINDING_FILE },
      { rule: RULE },
      { rule: RULE, file: FINDING_FILE, line: 0 },
      { rule: RULE, file: FINDING_FILE, line: -1 },
      { rule: RULE, file: FINDING_FILE, line: 1.5 },
      { rule: RULE, file: FINDING_FILE, line: '15' },
      { rule: RULE, file: FINDING_FILE, line: null },
      { rule: RULE, file: 5 },
      [],
    ];
    for (const b of bads) expectError(await add(s, b), 400, 'body.invalid');
    await expect(lstat(join(s.root, '.system-atlas'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('E91: when the server has no findings (an empty analysis) any ignore POST is 400 ignore.unknownFinding', async () => {
    const s = await start({
      trust: false,
      deps: { analyze: (async () => ({ graph: { schemaVersion: 1, project: { name: 'x', stack: { frontend: null, backend: null } }, nodes: [], flows: [] }, diagnostics: [], stats: { filesRead: 0, cacheHits: 0, nodesOmitted: 0, ms: 1 } })) as any },
    });
    expect((await findings(s)).findings).toEqual([]);
    expectError(await add(s, body(FINDING_FILE, 15)), 400, 'ignore.unknownFinding');
  });
});

describe('E91 delete (DELETE /api/ignore)', () => {
  it('E91: DELETE removes the matching entry, returns the new findings body (ignored false) and keeps the others; deleting the last entry leaves an empty list', async () => {
    const s = await server();
    await seed(s.root, [entry('a/other.js', 4)]);
    expect((await add(s, body(FINDING_FILE, 15))).status).toBe(200);
    const r = await del(s, body(FINDING_FILE, 15));
    expect(r.status).toBe(200);
    const graph = json(await call(me(s), { path: '/api/graph' }));
    expect(typeof graph.analysisRevision).toBe('number');
    expect(json(r).analysisRevision).toBe(graph.analysisRevision);
    expect(json(r)).toEqual(await findings(s));
    expect(json(r).findings[0].ignored).toBe(false);
    expect(await readEntries(s.root)).toEqual([entry('a/other.js', 4)]);
    // remove the other one too: no entry left (an empty array, or the file gone: both read as nothing)
    expect((await del(s, body('a/other.js', 4))).status).toBe(200);
    const left = await readFile(ignorePath(s.root), 'utf8').then((t) => JSON.parse(t), () => []);
    expect(left).toEqual([]);
  });

  it('E91: DELETE of an entry that is not there is 404 ignore.notFound and changes nothing (also when there is no file at all)', async () => {
    const s = await server();
    expectError(await del(s, body(FINDING_FILE, 15)), 404, 'ignore.notFound');
    await expect(lstat(join(s.root, '.system-atlas'))).rejects.toMatchObject({ code: 'ENOENT' });
    await seed(s.root, [entry(FINDING_FILE, 99)]);
    const bytes = await readFile(ignorePath(s.root), 'utf8');
    expectError(await del(s, body(FINDING_FILE, 15)), 404, 'ignore.notFound');
    expectError(await del(s, body('nope.js', 1)), 404, 'ignore.notFound');
    expect(await readFile(ignorePath(s.root), 'utf8')).toBe(bytes);
  });

  it('E91: DELETE has the same body rules (strict, 400) and the same refusals on a bad existing file', async () => {
    const s = await server();
    expectError(await del(s, { rule: RULE }), 400, 'body.invalid');
    expectError(await del(s, { ...body(FINDING_FILE, 15), by: 'local' }), 400, 'body.invalid');
    await seed(s.root, [], '{ not json');
    expectError(await del(s, body(FINDING_FILE, 15)), 409, 'ignore.unreadable');
  });
});

describe('E91 refusals: never destroy what is there', () => {
  it('E91: an existing ignore.json that readIgnore flags (bad JSON, not an array, a bad entry, invalid UTF-8) is refused with 409 ignore.unreadable and left byte for byte', async () => {
    const cases: Record<string, string | Buffer> = {
      'bad json': '{ "oops": ',
      'an object': '{}',
      'a bad entry': pretty([entry('a.js', 1), { rule: RULE, file: 'x.js', extra: 1, by: 'a', at: 'b' }]),
      'an entry with a wrong type': pretty([{ rule: 5 }]),
      'empty file': '',
      'invalid utf-8': Buffer.from([0x5b, 0xff, 0x5d]),
    };
    for (const [name, content] of Object.entries(cases)) {
      const s = await server();
      await mkdir(join(s.root, '.system-atlas'), { recursive: true });
      await writeFile(ignorePath(s.root), content);
      const before = await hashTree(s.root);
      const r = await add(s, body(FINDING_FILE, 15));
      expectError(r, 409, 'ignore.unreadable');
      expect(await hashTree(s.root), name).toBe(before);
    }
  });

  it('E91: ignore.json that is a symlink (to a good file elsewhere), a directory or too big (> 64 KiB) is refused 409 ignore.unreadable; the link target is not touched', async (ctx) => {
    const why = await linkProblem();
    const s = await server();
    await mkdir(join(s.root, '.system-atlas'), { recursive: true });
    // too big
    await writeFile(ignorePath(s.root), ' '.repeat(65 * 1024) + '[]');
    expectError(await add(s, body(FINDING_FILE, 15)), 409, 'ignore.unreadable');
    // a directory
    const s2 = await server();
    await mkdir(join(s2.root, '.system-atlas', 'ignore.json'), { recursive: true });
    expectError(await add(s2, body(FINDING_FILE, 15)), 409, 'ignore.unreadable');
    expect((await stat(ignorePath(s2.root))).isDirectory()).toBe(true);
    if (why) {
      console.warn(`SKIP (partial): ${why}`);
      ctx.skip(why);
      return;
    }
    const s3 = await server();
    const elsewhere = join(await tmp(), 'target.json');
    await writeFile(elsewhere, '[]\n');
    await mkdir(join(s3.root, '.system-atlas'), { recursive: true });
    await symlink(elsewhere, ignorePath(s3.root));
    expectError(await add(s3, body(FINDING_FILE, 15)), 409, 'ignore.unreadable');
    expect(await readFile(elsewhere, 'utf8')).toBe('[]\n');
    expect((await lstat(ignorePath(s3.root))).isSymbolicLink()).toBe(true);
  });

  it('E91: `.system-atlas` as a symlink to a folder, as a plain file, or as a dangling link is 409 ignore.unwritable; nothing is created in the link target or next to it', async (ctx) => {
    const s = await server();
    await writeFile(join(s.root, '.system-atlas'), 'i am a file');
    const before = await hashTree(s.root);
    expectError(await add(s, body(FINDING_FILE, 15)), 409, 'ignore.unwritable');
    expect(await hashTree(s.root)).toBe(before);
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP (partial): ${why}`);
      ctx.skip(why);
      return;
    }
    const s2 = await server();
    const target = await tmp('atlas-linktarget-');
    await symlink(target, join(s2.root, '.system-atlas'), 'junction');
    expectError(await add(s2, body(FINDING_FILE, 15)), 409, 'ignore.unwritable');
    expect(await readdir(target)).toEqual([]); // no ignore.json, no temp file in the target
    const s3 = await server();
    await symlink(join(target, 'does-not-exist'), join(s3.root, '.system-atlas'), 'junction');
    expectError(await add(s3, body(FINDING_FILE, 15)), 409, 'ignore.unwritable');
    expect(await readdir(target)).toEqual([]);
    expect((await lstat(join(s3.root, '.system-atlas'))).isSymbolicLink()).toBe(true);
    // DELETE refuses on the same folder
    const d = await del(s2, body(FINDING_FILE, 15));
    expect([404, 409]).toContain(d.status);
    expect(await readdir(target)).toEqual([]);
  });

  it('E91: the project is otherwise unchanged: after adds, deletes and every refusal the hash of the whole tree (but ignore.json) is the same, .gitignore included', async () => {
    const root = await makeProject({ 'server/index.js': '// server\n', 'client/src/App.jsx': '// app\n' });
    const before = await hashTree(root);
    const s = await server(root);
    await add(s, body(FINDING_FILE, 15));
    await add(s, body('nope.js', 1));
    await add(s, { bad: true });
    await del(s, body(FINDING_FILE, 15));
    await add(s, body(FINDING_FILE));
    await del(s, body('zzz.js', 2));
    // `.system-atlas` is new (the first successful add has to create it) and may hold ONLY ignore.json: nothing else changed, no temp file
    expect(await readdir(join(root, '.system-atlas'))).toEqual(['ignore.json']);
    expect(await hashTree(root, ['.system-atlas'])).toBe(before);
    expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe('node_modules\n'); // never read-modified: the user's .gitignore is theirs
  });
});

describe('E91 caps: 1000 entries and 64 KiB', () => {

  // The two caps of the spec are "1000 entries OR 64 KiB, whichever is hit first" (planner ruling, pass 2). The server writes PRETTY json
  // (about 85 bytes per entry at the very least), so a file the SERVER wrote reaches 64 KiB at about 750 entries: the byte cap is the one that
  // bites. The count cap can only be reached with a COMPACT file (made by hand or by another tool): 1000 tiny entries are about 57 KB.
  const compact = (n: number): string => JSON.stringify(Array.from({ length: n }, (_, i) => ({ rule: RULE, file: `f${i}`, by: 'o', at: 'd' })));

  it('E91 entry cap: a compact file with exactly 1000 entries (under 64 KiB) is read fine; one more entry is 409 ignore.full, the file is byte-identical, an entry that exists is still 200 (idempotent), no temp file', async () => {
    const s = await server();
    const raw = compact(1000);
    expect(Buffer.byteLength(raw)).toBeLessThan(64 * 1024); // the count cap is the one in play here, not the byte cap
    await seed(s.root, [], raw);
    expect((await findings(s)).diagnostics).toEqual([]); // 1000 entries and under 64 KiB: a clean file
    expectError(await add(s, body(FINDING_FILE, 15)), 409, 'ignore.full');
    expect(await readFile(ignorePath(s.root), 'utf8')).toBe(raw);
    expect(await leftovers(s.root)).toEqual([]);
  });

  it('E91 entry cap: 1001 entries in the file is an unreadable file (readIgnore drops one and says so): every write is refused with ignore.unreadable, the file is untouched', async () => {
    const s = await server();
    const raw = compact(1001);
    await seed(s.root, [], raw);
    expectError(await add(s, body(FINDING_FILE, 15)), 409, 'ignore.unreadable');
    expect(await readFile(ignorePath(s.root), 'utf8')).toBe(raw);
    expect(await leftovers(s.root)).toEqual([]);
  });

  it('E91 byte cap: 999 compact entries (57 KB) are a clean file, but the PRETTY file after one more entry is over 64 KiB: 409 ignore.full, the file is byte-identical', async () => {
    const s = await server();
    const raw = compact(999);
    await seed(s.root, [], raw);
    expectError(await add(s, body(FINDING_FILE, 15)), 409, 'ignore.full');
    expect(await readFile(ignorePath(s.root), 'utf8')).toBe(raw);
    expect(await leftovers(s.root)).toEqual([]);
  });

  it('E91 byte cap: a server-written file stops at 64 KiB (not at 1000 entries): add distinct lines until ignore.full, the file on disk is always a clean readable file of at most 64 KiB', async () => {
    const s = await server();
    let full = 0;
    let n = 0;
    for (let line = 1; line <= 1000 && full === 0; line++) {
      // 25 at a time (the writer serializes them): keeps the test fast
      const batch = await Promise.all(Array.from({ length: 25 }, (_, i) => add(s, body(FINDING_FILE, line + i))));
      line += 24;
      for (const r of batch) {
        if (r.status === 200) n++;
        else {
          expectError(r, 409, 'ignore.full');
          full++;
        }
      }
    }
    expect(full).toBeGreaterThan(0);
    expect(n).toBeLessThan(1000); // the byte cap came first
    const text = await readFile(ignorePath(s.root), 'utf8');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(text)).toHaveLength(n);
    expect((await findings(s)).diagnostics).toEqual([]); // still readable
    expect(await leftovers(s.root)).toEqual([]);
  });

  it('E91: a file that would grow past 64 KiB (but has fewer than 1000 entries) is 409 ignore.full, the file is unchanged; a file just under 64 KiB still reads as a good file', async () => {
    const s = await server();
    // build a list whose pretty text is as close under 64 KiB as possible; the last entry's path is tuned to the byte
    const target = 64 * 1024 - 8;
    const list: any[] = [];
    const size = (l: unknown[]): number => Buffer.byteLength(pretty(l));
    while (size([...list, entry('x/' + 'a'.repeat(400) + String(list.length), 1)]) < target) list.push(entry('x/' + 'a'.repeat(400) + String(list.length), 1));
    const last = entry('y/', 1);
    while (size([...list, last]) < target) last.file += 'b';
    list.push(last);
    expect(size(list)).toBeLessThanOrEqual(64 * 1024);
    expect(size(list)).toBeGreaterThan(64 * 1024 - 40);
    expect(list.length).toBeLessThan(1000);
    await seed(s.root, list);
    const bytes = await readFile(ignorePath(s.root), 'utf8');
    expectError(await add(s, body(FINDING_FILE, 15)), 409, 'ignore.full');
    expect(await readFile(ignorePath(s.root), 'utf8')).toBe(bytes);
    expect(await leftovers(s.root)).toEqual([]);
  });
});

describe('E91 concurrency and failure', () => {
  it('E91: 25 concurrent POSTs for different lines are serialized: all 25 answer 200, 25 entries are in the file, sorted, no temp file, and a reader never sees a torn file', async () => {
    const s = await server();
    await mkdir(join(s.root, '.system-atlas'), { recursive: true });
    await writeFile(ignorePath(s.root), '[]\n');
    let stop = false;
    const seen = { reads: 0, torn: 0 };
    const reader = (async () => {
      while (!stop) {
        try {
          JSON.parse(await readFile(ignorePath(s.root), 'utf8'));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') seen.torn++;
        }
        seen.reads++;
        await new Promise((r) => setImmediate(r));
      }
    })();
    const rs = await Promise.all(Array.from({ length: 25 }, (_, i) => add(s, body(FINDING_FILE, i + 1))));
    stop = true;
    await reader;
    expect(rs.map((r) => r.status), rs.map((r) => (r.status === 200 ? '' : r.body)).join(' ')).toEqual(Array(25).fill(200));
    expect(seen.torn).toBe(0);
    const got = await readEntries(s.root);
    expect(got.map((e) => e.line)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(await leftovers(s.root)).toEqual([]);
    // concurrent add + delete of the same entry: the end state is one of the two, never a broken file
    await Promise.all([add(s, body(FINDING_FILE, 1)), del(s, body(FINDING_FILE, 1)), add(s, body(FINDING_FILE, 26))]);
    const end = await readEntries(s.root);
    expect(end.some((e) => e.line === 26)).toBe(true);
    expect(end.length).toBeGreaterThanOrEqual(25);
  });

  it('E91 crash before the rename (needs the `deps.fs` seam, see 03-tests.md): when `rename` fails the old ignore.json is byte for byte the same, no temp file is left, the answer is an error, and the next POST works', async () => {
    let failRename = true;
    const fs = {
      rename: (async (a: any, b: any) => {
        if (failRename) throw Object.assign(new Error('EIO simulated'), { code: 'EIO' });
        return realFs.rename(a, b);
      }) as typeof rename,
    };
    const s = await start({ trust: false, now: () => NOW, deps: { fs } });
    await seed(s.root, [entry('a/other.js', 4)]);
    const before = await readFile(ignorePath(s.root), 'utf8');
    const r = await add(s, body(FINDING_FILE, 15));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(Object.keys(json(r))).toEqual(['error']);
    expect(r.body).not.toContain('EIO simulated');
    expect(await readFile(ignorePath(s.root), 'utf8')).toBe(before);
    expect(await leftovers(s.root)).toEqual([]); // the temp file was removed
    expect((await findings(s)).findings[0].ignored).toBe(false);
    failRename = false;
    expect((await add(s, body(FINDING_FILE, 15))).status).toBe(200);
    expect(await readEntries(s.root)).toHaveLength(2);
  });

  it('E91 crash before the rename, no old file (needs `deps.fs`): a failed first write leaves NO ignore.json and no temp file; a failed temp write (open) is the same', async () => {
    let mode: 'rename' | 'open' | 'none' = 'rename';
    const fs = {
      rename: (async (a: any, b: any) => {
        if (mode === 'rename') throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return realFs.rename(a, b);
      }) as typeof rename,
      open: (async (...args: any[]) => {
        if (mode === 'open' && String(args[0]).includes('.tmp-')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        return (realFs.open as any)(...args);
      }) as typeof realFs.open,
    };
    const s = await start({ trust: false, now: () => NOW, deps: { fs } });
    expect((await add(s, body(FINDING_FILE, 15))).status).toBeGreaterThanOrEqual(400);
    await expect(lstat(ignorePath(s.root))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await leftovers(s.root)).toEqual([]);
    mode = 'open';
    expect((await add(s, body(FINDING_FILE, 15))).status).toBeGreaterThanOrEqual(400);
    await expect(lstat(ignorePath(s.root))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await leftovers(s.root)).toEqual([]);
    mode = 'none';
    expect((await add(s, body(FINDING_FILE, 15))).status).toBe(200);
  });

  it('E91: a stray temp file of an earlier crash (ignore.json.tmp-xxxx) is not read as the ignore list and does not block a write', async () => {
    const s = await server();
    await seed(s.root, [entry('a/other.js', 4)]);
    await writeFile(join(s.root, '.system-atlas', 'ignore.json.tmp-deadbeef'), '[{"rule":"no-json-on-204","file":"client/src/api.js","by":"x","at":"y"}]');
    expect((await findings(s)).findings[0].ignored).toBe(false);
    expect((await add(s, body(FINDING_FILE, 15))).status).toBe(200);
    expect(await readEntries(s.root)).toHaveLength(2);
  });

  it('E91: the ignore state is read on every call: a hand edit of ignore.json shows up in GET /api/findings with no restart; a hand-made bad file is a diagnostic there, not an error', async () => {
    const s = await server();
    expect((await findings(s)).findings[0].ignored).toBe(false);
    await seed(s.root, [entry(FINDING_FILE)]);
    expect((await findings(s)).findings[0].ignored).toBe(true);
    await seed(s.root, [], '{ not json');
    const f = await findings(s);
    expect(f.diagnostics.map((d: any) => d.code)).toContain('ignore.unreadable');
    expect(f.findings[0].ignored).toBe(false);
  });
});

it('returns full findings for POST and DELETE even when graph labels are requested', async () => {
  const s = await server();
  const headers = { 'x-atlas-graph-labels': '1' };
  for (const method of ['POST', 'DELETE'] as const) {
    const response = await call(me(s), { method, path: '/api/ignore', headers, json: body(FINDING_FILE, 15) });
    expect(response.status).toBe(200);
    const full = await findings(s);
    expect(full.nodes).toBeDefined();
    expect(full.flows).toBeDefined();
    expect(full.findings[0].ignored).toBe(method === 'POST');
    expect(json(response)).toEqual(full);
  }
});
