// M4.1 tests-first (tester): readIgnore (B5, E64, E65). RED ON PURPOSE until readIgnore exists. Linux only for now (CI unavailable).
// The file is UNTRUSTED. Every case runs on a real temp folder; the original folder is hashed before and after.
// Links and FIFOs are skipped (with the reason printed) on a machine that cannot make them. No waiting on time: a hang would be a bug, the test timeout catches it.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IgnoreEntrySchema } from '@system-atlas/schema';
import { findFindings, readIgnore } from '../src/index.ts';
import { IS_WINDOWS, cleanupAfterAll, entry, golden, graphOf, hashTree, tmp, tryLink, tryMkfifo, writeIgnore } from './helpers.ts';

cleanupAfterAll();

const UNREADABLE = [{ code: 'ignore.unreadable', severity: 'warn', args: [] }];
const proj = async (): Promise<string> => {
  const root = await tmp();
  await writeFile(join(root, 'package.json'), '{"name":"p"}');
  return root;
};
/** run readIgnore and prove the folder was not touched; also that nothing in the diagnostics carries a path or text of the file */
async function read(root: string, secrets: string[] = []) {
  const before = await hashTree(root);
  const r = await readIgnore(root);
  expect(await hashTree(root), 'the original folder must not change').toBe(before);
  const json = JSON.stringify(r.diagnostics);
  expect(json).not.toContain(root);
  expect(json).not.toMatch(/ignore\.json|\.system-atlas/);
  for (const s of secrets) expect(json).not.toContain(s);
  return r;
}
const good = (n: number) => Array.from({ length: n }, (_, i) => ({ rule: 'r', file: `f${i}`, by: 'b', at: 't' }));

describe('B5 readIgnore: missing and valid', () => {
  it('B5 happy-path: a valid file with two entries -> the entries as written, no diagnostic', async () => {
    const root = await proj();
    const entries = [entry(), entry({ file: 'client/src/other.js', line: 7, by: 'ana', at: '2026-11-27T10:00:00Z' })];
    await writeIgnore(root, JSON.stringify(entries, null, 2));
    expect(await read(root)).toEqual({ entries, diagnostics: [] });
    for (const e of entries) expect(IgnoreEntrySchema.safeParse(e).success).toBe(true);
  });
  it('B5 missing: no .system-atlas folder, or the folder without the file -> [] and NO diagnostic', async () => {
    const root = await proj();
    expect(await read(root)).toEqual({ entries: [], diagnostics: [] });
    await mkdir(join(root, '.system-atlas'));
    expect(await read(root)).toEqual({ entries: [], diagnostics: [] });
  });
  it('B5 an empty array [] is valid: [] and no diagnostic (whitespace around it is fine, CRLF too)', async () => {
    const root = await proj();
    await writeIgnore(root, '  \r\n[\r\n]\r\n');
    expect(await read(root)).toEqual({ entries: [], diagnostics: [] });
  });
  it('B5 unicode: a unicode path in an entry and a unicode project folder (spaces, accents, CJK) work and come back unchanged', async () => {
    const root = join(await tmp(), 'proj é 日本 ü');
    await mkdir(root);
    const entries = [entry({ file: 'client/src/日本語/ü ß.js', by: 'José 日本' })];
    await writeIgnore(root, JSON.stringify(entries));
    expect(await read(root)).toEqual({ entries, diagnostics: [] });
  });
  it('B5 unknown rule names are kept (a later rule, or an old one: E65), the rule is a string, not an enum', async () => {
    const root = await proj();
    const entries = [entry({ rule: 'future-rule' }), entry({ rule: '__proto__' })];
    await writeIgnore(root, JSON.stringify(entries));
    expect((await read(root)).entries).toEqual(entries);
  });
  it('B5 never throws on a root that is not there, is a file, or is an empty string: [] and no throw', async () => {
    const root = await proj();
    for (const bad of [join(root, 'nope'), join(root, 'package.json'), '', join(root, 'a\u0000b')]) {
      const r = await readIgnore(bad);
      expect(r.entries, JSON.stringify(bad)).toEqual([]);
    }
  });
});

describe('E64 hostile ignore.json: the whole file is unusable -> ignore.unreadable (warn, args [], no path, no text) and []', () => {
  const CASES: [string, string | Buffer][] = [
    ['not JSON', '{nope CANARY_IGNORE_TEXT'],
    ['an object, not an array', '{"rule":"no-json-on-204"}'],
    ['null', 'null'],
    ['a string', '"CANARY_IGNORE_TEXT"'],
    ['a number', '5'],
    ['empty file (0 bytes)', ''],
    ['only whitespace', ' \n\t '],
    ['NUL bytes', Buffer.from('[\u0000]')],
    ['NUL bytes between valid text', Buffer.from('[]\u0000\u0000')],
    ['invalid UTF-8 inside a string', Buffer.concat([Buffer.from('[{"rule":"r","file":"f'), Buffer.from([0xff, 0xfe, 0xc3, 0x28]), Buffer.from('","by":"b","at":"t"}]')])],
    ['a lone UTF-8 continuation byte', Buffer.from([0x5b, 0x80, 0x5d])],
    ['a truncated array', '[{"rule":"r","file":"f","by":"b","at":"t"}'],
    ['trailing garbage', '[] CANARY_IGNORE_TEXT'],
  ];
  for (const [name, content] of CASES) {
    it(`E64 ${name}: ignore.unreadable, entries []`, async () => {
      const root = await proj();
      await writeIgnore(root, content);
      expect(await read(root, ['CANARY_IGNORE_TEXT'])).toEqual({ entries: [], diagnostics: UNREADABLE });
    });
  }
  it('E64 the size cap: exactly 64 KiB (65536 bytes) of valid JSON is read; one byte more is ignore.unreadable', async () => {
    const root = await proj();
    const pad = (n: number) => `[${' '.repeat(n - 2)}]`;
    await writeIgnore(root, pad(65536));
    expect(await read(root)).toEqual({ entries: [], diagnostics: [] });
    await writeIgnore(root, pad(65537));
    expect(await read(root)).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('E64 10k entries (far over 64 KiB) and a 1 MB single line: ignore.unreadable, fast, nothing kept', async () => {
    const root = await proj();
    for (const content of [JSON.stringify(good(10_000)), JSON.stringify([{ rule: 'r', file: 'x'.repeat(1_000_000), by: 'b', at: 't' }]), '['.repeat(1_000_000)]) {
      await writeIgnore(root, content);
      const t0 = performance.now();
      const r = await read(root);
      const ms = performance.now() - t0;
      expect(r).toEqual({ entries: [], diagnostics: UNREADABLE });
      expect(ms, `took ${ms} ms`).toBeLessThan(2000);
    }
  });
  it('E64 a deeply nested array within the size cap (30000 levels) does not blow the stack: unreadable or invalid, no throw', async () => {
    const root = await proj();
    await writeIgnore(root, '['.repeat(30_000) + ']'.repeat(30_000));
    const r = await readIgnore(root);
    expect(r.entries).toEqual([]);
    expect(r.diagnostics.length).toBeGreaterThanOrEqual(1);
  });
  it('E64 at most 1000 entries: exactly 1000 good entries are all kept with no diagnostic', async () => {
    const root = await proj();
    await writeIgnore(root, JSON.stringify(good(1000)));
    const r = await read(root);
    expect(r.entries).toHaveLength(1000);
    expect(r.diagnostics).toEqual([]);
  });
  it('A-M4.1-4 (was SPEC GAP, tightened in pass 2) 1001 entries (file under 64 KiB): the first 1000 are kept and ONE ignore.invalid with args [1] says one was dropped', async () => {
    const root = await proj();
    const text = JSON.stringify(good(1001));
    expect(Buffer.byteLength(text)).toBeLessThan(65536);
    await writeIgnore(root, text);
    const r = await read(root);
    expect(r.entries).toHaveLength(1000);
    expect(r.entries[0]).toEqual({ rule: 'r', file: 'f0', by: 'b', at: 't' }); // the FIRST 1000, not the last
    expect(r.entries[999]).toEqual({ rule: 'r', file: 'f999', by: 'b', at: 't' });
    expect(r.diagnostics).toEqual([{ code: 'ignore.invalid', severity: 'warn', args: [1] }]);
  });
});

describe('E64 bad entries are dropped and counted in ONE ignore.invalid (warn, args [count])', () => {
  it('E64 mixed file: 2 good + 9 bad shapes -> the 2 good entries, ONE diagnostic with args [9]', async () => {
    const root = await proj();
    const g1 = entry();
    const g2 = entry({ file: 'b.js', line: 4 });
    const bad = [
      { file: 'a.js', by: 'b', at: 't' }, // no rule
      { rule: 'r', by: 'b', at: 't' }, // no file
      { rule: 'r', file: 'a.js', at: 't' }, // no by
      { rule: 'r', file: 'a.js', by: 'b' }, // no at
      { ...entry(), line: '18' }, // line is text
      { ...entry(), line: 1.5 }, // line is not an integer
      { ...entry(), extra: 1 }, // unknown key (strict)
      { ...entry(), rule: 5 }, // wrong type
      null,
    ];
    await writeIgnore(root, JSON.stringify([g1, ...bad, g2]));
    expect(await read(root)).toEqual({ entries: [g1, g2], diagnostics: [{ code: 'ignore.invalid', severity: 'warn', args: [9] }] });
  });
  it('E64 elements that are not objects (string, number, array, null, boolean) are bad entries too', async () => {
    const root = await proj();
    await writeIgnore(root, JSON.stringify(['x', 5, [], null, true, entry()]));
    expect(await read(root)).toEqual({ entries: [entry()], diagnostics: [{ code: 'ignore.invalid', severity: 'warn', args: [5] }] });
  });
  it('E64 field limits: by 64 ok / 65 bad, at 32 ok / 33 bad, file 512 ok / 513 bad', async () => {
    const root = await proj();
    const ok = [entry({ by: 'b'.repeat(64) }), entry({ at: 't'.repeat(32) }), entry({ file: 'f'.repeat(512) })];
    const bad = [entry({ by: 'b'.repeat(65) }), entry({ at: 't'.repeat(33) }), entry({ file: 'f'.repeat(513) })];
    await writeIgnore(root, JSON.stringify([...ok, ...bad]));
    expect(await read(root)).toEqual({ entries: ok, diagnostics: [{ code: 'ignore.invalid', severity: 'warn', args: [3] }] });
  });
  it('E64 control characters in a string (NUL, newline, ESC, DEL escaped inside valid JSON) make the entry bad', async () => {
    const root = await proj();
    const bads = ['a\u0000b', 'a\nb', 'a\u001bb', 'a\u007fb'].map((file) => entry({ file }));
    await writeIgnore(root, JSON.stringify([...bads, entry()]));
    expect(await read(root)).toEqual({ entries: [entry()], diagnostics: [{ code: 'ignore.invalid', severity: 'warn', args: [4] }] });
  });
  it('E64 only bad entries -> [] and ONE ignore.invalid (not ignore.unreadable: the file itself is fine)', async () => {
    const root = await proj();
    await writeIgnore(root, JSON.stringify([{}, {}]));
    expect(await read(root)).toEqual({ entries: [], diagnostics: [{ code: 'ignore.invalid', severity: 'warn', args: [2] }] });
  });
  it('E64 prototype keys: an entry with an own __proto__ / constructor / prototype key is bad (strict); nothing leaks into Object.prototype; values named __proto__ are fine', async () => {
    const root = await proj();
    const text =
      '[{"__proto__":{"polluted":"yes"},"rule":"r","file":"f","by":"b","at":"t"},' +
      '{"constructor":{"prototype":{"polluted2":"yes"}},"rule":"r","file":"f","by":"b","at":"t"},' +
      '{"rule":"r","file":"f","by":"b","at":"t","prototype":1},' +
      '{"rule":"__proto__","file":"constructor","by":"hasOwnProperty","at":"toString"}]';
    await writeIgnore(root, text);
    const r = await read(root);
    expect(r.entries).toEqual([{ rule: '__proto__', file: 'constructor', by: 'hasOwnProperty', at: 'toString' }]);
    expect(r.diagnostics).toEqual([{ code: 'ignore.invalid', severity: 'warn', args: [3] }]);
    const probe = {} as Record<string, unknown>;
    expect(probe['polluted']).toBeUndefined();
    expect(probe['polluted2']).toBeUndefined();
    expect(Object.getPrototypeOf(r.entries[0])).toBe(Object.prototype);
  });
  it('E64 the diagnostics carry no text of a bad entry (a canary in a rejected entry is not in the diagnostic)', async () => {
    const root = await proj();
    await writeIgnore(root, JSON.stringify([{ ...entry(), rule: 'CANARY_IGNORE_TEXT', extra: 'CANARY_IGNORE_TEXT' }]));
    expect(await read(root, ['CANARY_IGNORE_TEXT'])).toEqual({ entries: [], diagnostics: [{ code: 'ignore.invalid', severity: 'warn', args: [1] }] });
  });
});

describe('E64 the path is not a plain regular file: a link, a directory, a FIFO, a device -> ignore.unreadable, never followed, never hangs', () => {
  it('E64 a symlink to a REAL, valid file is refused (ignore.unreadable), the target is not read', async (ctx) => {
    const root = await proj();
    const target = join(root, 'real.json');
    await writeFile(target, JSON.stringify([entry()]));
    await mkdir(join(root, '.system-atlas'));
    const why = await tryLink(target, join(root, '.system-atlas', 'ignore.json'));
    if (why) return void (console.warn(`SKIP symlink: ${why}`), ctx.skip(why));
    expect(await read(root)).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('E64 a symlink to a file OUTSIDE the project is refused too', async (ctx) => {
    const root = await proj();
    const outside = join(await tmp(), 'outside.json');
    await writeFile(outside, JSON.stringify([entry()]));
    await mkdir(join(root, '.system-atlas'));
    const why = await tryLink(outside, join(root, '.system-atlas', 'ignore.json'));
    if (why) return void (console.warn(`SKIP symlink: ${why}`), ctx.skip(why));
    expect(await read(root)).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('A-M4.1-4 (tightened in pass 2) a dangling symlink: ignore.unreadable and [], nothing is read, no throw', async (ctx) => {
    const root = await proj();
    await mkdir(join(root, '.system-atlas'));
    const why = await tryLink(join(root, 'nowhere.json'), join(root, '.system-atlas', 'ignore.json'));
    if (why) return void (console.warn(`SKIP symlink: ${why}`), ctx.skip(why));
    expect(await read(root)).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('E64 a directory named ignore.json: ignore.unreadable', async () => {
    const root = await proj();
    await mkdir(join(root, '.system-atlas', 'ignore.json'), { recursive: true });
    expect(await read(root)).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('E64 a FIFO named ignore.json: ignore.unreadable and it returns (no hang on open or read)', { timeout: 10_000 }, async (ctx) => {
    const root = await proj();
    await mkdir(join(root, '.system-atlas'));
    const why = tryMkfifo(join(root, '.system-atlas', 'ignore.json'));
    if (why) return void (console.warn(`SKIP FIFO: ${why}`), ctx.skip(why));
    expect(await read(root)).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('E64 a link to a device that never ends (/dev/zero) or never answers (/dev/null): refused fast, memory stays small', { timeout: 10_000 }, async (ctx) => {
    if (IS_WINDOWS) return void ctx.skip('no /dev on Windows');
    for (const dev of ['/dev/zero', '/dev/null']) {
      const root = await proj();
      await mkdir(join(root, '.system-atlas'));
      const why = await tryLink(dev, join(root, '.system-atlas', 'ignore.json'));
      if (why) return void ctx.skip(why);
      const t0 = performance.now();
      expect(await read(root), dev).toEqual({ entries: [], diagnostics: UNREADABLE });
      expect(performance.now() - t0).toBeLessThan(2000);
    }
  });
  it('E64 .system-atlas itself is a plain FILE (not a folder): no throw, entries []', async () => {
    const root = await proj();
    await writeFile(join(root, '.system-atlas'), 'x');
    expect((await readIgnore(root)).entries).toEqual([]);
  });
});

describe('B5 + exit criterion 2: the file read from disk, then the engine: the finding is ignored', () => {
  it('exit2 ignore.json with an entry for no-json-on-204 + client/src/api.js (no line) -> the golden finding has ignored true; a line-18 entry too; a line-15 entry does not', async () => {
    const root = await proj();
    for (const [e, want] of [[entry(), true], [entry({ line: 18 }), true], [entry({ line: 15 }), false]] as const) {
      await writeIgnore(root, JSON.stringify([e]));
      const { entries, diagnostics } = await readIgnore(root);
      expect(diagnostics).toEqual([]);
      const r = findFindings({ graph: graphOf('team-chat'), recording: golden(), ignore: entries as never });
      expect(r.findings, JSON.stringify(e)).toHaveLength(1);
      expect(r.findings[0]!.ignored, JSON.stringify(e)).toBe(want);
    }
  });
  it('B5 readIgnore on a folder is read-only for the project: the hash of the project tree is the same before and after, and no .system-atlas appears', async () => {
    const root = await proj();
    const before = await hashTree(root);
    await readIgnore(root);
    expect(await hashTree(root)).toBe(before);
  });
});
