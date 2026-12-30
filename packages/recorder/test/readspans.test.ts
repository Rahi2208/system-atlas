// readSpans on an UNTRUSTED file (M3.2: the app's own code can write to the spans file).
// Spec ids: happy-path, E7, E44 (cap), A-M3-15 (hook.failed), "never throws, never runs code".
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_SPANS_BYTES, readAllSpans, readSpans } from '../src/index.ts';
import { IS_WINDOWS, cleanupAfterAll, goodSpan, linkProblem, tmp } from './helpers.ts';

cleanupAfterAll();

const L = (o: unknown): string => JSON.stringify(o);
async function fileWith(text: string | Buffer, name = 'spans.jsonl'): Promise<string> {
  const f = join(await tmp(), name);
  await writeFile(f, text);
  return f;
}
const INVALID = (n: number): unknown => ({ code: 'span.invalid', severity: 'info', args: [n] });

describe('readSpans: normal files', () => {
  it('happy-path: valid lines come back as typed spans, nothing invalid, no diagnostics', async () => {
    const a = goodSpan();
    const b = goodSpan({ spanId: 'c'.repeat(16), parentId: 'b'.repeat(16), kind: 2, 'db.system': 'sqlite', 'db.statement': 'SELECT ?', 'http.method': undefined, 'http.route': undefined, 'http.status_code': undefined });
    const r = await readSpans(await fileWith(`${L(a)}\n${L(b)}\n`));
    expect(r.spans).toHaveLength(2);
    expect(r.spans[0]).toEqual(a);
    expect(r.spans[1]).toMatchObject({ spanId: 'c'.repeat(16), parentId: 'b'.repeat(16), 'db.system': 'sqlite' });
    expect([r.invalid, r.limitHit, r.hookError, r.diagnostics]).toEqual([0, false, false, []]);
  });
  it('happy-path: no trailing newline, blank lines and CRLF line ends are fine', async () => {
    const r = await readSpans(await fileWith(`${L(goodSpan())}\r\n\r\n\n${L(goodSpan({ spanId: 'd'.repeat(16) }))}`));
    expect([r.spans.length, r.invalid]).toEqual([2, 0]);
  });
  it('edge: an empty file gives an empty result', async () => {
    const r = await readSpans(await fileWith(''));
    expect(r).toEqual({ spans: [], invalid: 0, limitHit: false, hookError: false, diagnostics: [] });
  });
  it('edge: a missing file gives an empty result (the hook never wrote), no throw', async () => {
    const r = await readSpans(join(await tmp(), 'nope', 'spans.jsonl'));
    expect(r).toEqual({ spans: [], invalid: 0, limitHit: false, hookError: false, diagnostics: [] });
  });
  it('edge: a path with a NUL byte or an empty path does not throw', async () => {
    await expect(readSpans('')).resolves.toMatchObject({ spans: [] });
    await expect(readSpans('a\0b')).resolves.toMatchObject({ spans: [] });
  });
});

describe('readSpans: not a regular file (the app can swap the file)', () => {
  it('a directory in place of the file: empty result, no throw', async () => {
    const d = join(await tmp(), 'spans.jsonl');
    await mkdir(d);
    expect(await readSpans(d)).toMatchObject({ spans: [], invalid: 0 });
  });
  it('a symlink to a real file (even a valid spans file): refused, empty result, content not read', async () => {
    const why = await linkProblem();
    if (why !== undefined) return void console.warn(`SKIP link test: ${why}`);
    const dir = await tmp();
    const secret = join(dir, 'secret.txt');
    await writeFile(secret, `${L(goodSpan({ name: 'CANARY_VIA_LINK' }))}\n`);
    const link = join(dir, 'spans.jsonl');
    await symlink(secret, link, 'file');
    const r = await readSpans(link);
    expect(r.spans).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('CANARY_VIA_LINK');
  });
  it('a symlink to /etc/passwd style file: nothing is read and nothing counted', async () => {
    const why = await linkProblem();
    if (why !== undefined) return void console.warn(`SKIP link test: ${why}`);
    const dir = await tmp();
    const target = join(dir, 'other.txt');
    await writeFile(target, 'root:x:0:0:root:/root:/bin/sh\nnot json\n');
    const link = join(dir, 'spans.jsonl');
    await symlink(target, link, 'file');
    expect(await readSpans(link)).toEqual({ spans: [], invalid: 0, limitHit: false, hookError: false, diagnostics: [] });
  });
  it.skipIf(IS_WINDOWS)('a FIFO in place of the file does not hang and gives an empty result (Windows: no mkfifo, skipped)', async () => {
    const fifo = join(await tmp(), 'spans.jsonl');
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      return void console.warn('SKIP FIFO test: mkfifo not available here');
    }
    const r = await Promise.race([readSpans(fifo), new Promise<string>((ok) => setTimeout(() => ok('HANG'), 5000))]);
    expect(r).not.toBe('HANG');
    expect(r).toMatchObject({ spans: [], invalid: 0 });
  });
});

describe('readSpans: bad lines are dropped and counted ONCE (span.invalid)', () => {
  it('bad JSON lines: dropped, the good ones kept, ONE span.invalid diagnostic with the count', async () => {
    const r = await readSpans(await fileWith(['{not json', L(goodSpan()), '}{', 'null', '[]', '"str"', '42', 'true', L(goodSpan({ spanId: 'e'.repeat(16) }))].join('\n')));
    expect(r.spans).toHaveLength(2);
    expect(r.invalid).toBe(7);
    expect(r.diagnostics).toEqual([INVALID(7)]);
  });
  it('wrong-shape lines: missing field, wrong type, bad enum, bad ids, out-of-range numbers', async () => {
    const { traceId: _t, ...noTrace } = goodSpan() as Record<string, unknown>;
    void _t;
    const bad = [
      noTrace,
      goodSpan({ traceId: 'A'.repeat(32) }), // upper case hex
      goodSpan({ traceId: 'a'.repeat(31) }),
      goodSpan({ spanId: 'g'.repeat(16) }),
      goodSpan({ parentId: 'nope' }),
      goodSpan({ parentId: undefined }),
      goodSpan({ name: 5 }),
      goodSpan({ name: 'n'.repeat(201) }),
      goodSpan({ kind: 9 }),
      goodSpan({ kind: 1.5 }),
      goodSpan({ status: 'weird' }),
      goodSpan({ startNs: -1 }),
      goodSpan({ startNs: '1' }),
      goodSpan({ durationMs: -0.5 }),
      goodSpan({ 'http.status_code': 99 }),
      goodSpan({ 'http.status_code': 600 }),
      goodSpan({ 'http.status_code': 200.5 }),
      goodSpan({ 'http.method': 'M'.repeat(17) }),
      goodSpan({ 'http.route': 'r'.repeat(513) }),
      goodSpan({ 'db.statement': 's'.repeat(201) }),
      goodSpan({ 'db.system': 'd'.repeat(33) }),
    ];
    const r = await readSpans(await fileWith(`${bad.map((b) => L(b)).join('\n')}\n${L(goodSpan())}\n`));
    expect(r.spans).toHaveLength(1);
    expect(r.invalid).toBe(bad.length);
    expect(r.diagnostics).toEqual([INVALID(bad.length)]);
  });
  it('extra keys are refused (strict): url.query, user_agent.original, a made-up key', async () => {
    const lines = [
      L(goodSpan({ 'url.query': 'CANARY_Q' })),
      L(goodSpan({ 'user_agent.original': 'CANARY_UA' })),
      L(goodSpan({ secret: 'CANARY_X' })),
      L(goodSpan({ 'db.query.parameter.0': 'CANARY_P' })),
    ];
    const r = await readSpans(await fileWith(lines.join('\n')));
    expect(r.spans).toEqual([]);
    expect(r.invalid).toBe(4);
    expect(JSON.stringify(r)).not.toContain('CANARY'); // the dropped content is not echoed back anywhere
  });
  it('huge numbers: 1e999 (Infinity), 1e400, big ints are refused or kept finite, nothing crashes', async () => {
    const raw = [
      `{"traceId":"${'a'.repeat(32)}","spanId":"${'b'.repeat(16)}","parentId":null,"name":"x","kind":1,"startNs":1e999,"durationMs":1,"status":"ok"}`,
      `{"traceId":"${'a'.repeat(32)}","spanId":"${'b'.repeat(16)}","parentId":null,"name":"x","kind":1,"startNs":1,"durationMs":1e400,"status":"ok"}`,
      `{"traceId":"${'a'.repeat(32)}","spanId":"${'b'.repeat(16)}","parentId":null,"name":"x","kind":1,"startNs":1,"durationMs":1,"status":"ok","http.status_code":99999999999999999999999}`,
      `{"traceId":"${'a'.repeat(32)}","spanId":"${'b'.repeat(16)}","parentId":null,"name":"x","kind":1,"startNs":1,"durationMs":1,"status":"ok","http.status_code":-0}`,
      `{"traceId":"${'a'.repeat(32)}","spanId":"${'b'.repeat(16)}","parentId":null,"name":"x","kind":1,"startNs":1.7e308,"durationMs":1.7e308,"status":"ok"}`,
    ].join('\n');
    const r = await readSpans(await fileWith(raw));
    expect(r.invalid).toBe(4); // the last (1.7e308) is finite and non-negative: it is a valid number
    expect(r.spans).toHaveLength(1);
    expect(Number.isFinite(r.spans[0]?.startNs)).toBe(true);
  });
  it('a huge single line (1 MiB, 5 MiB) is dropped and counted; the lines around it still count', async () => {
    const big1 = L(goodSpan({ name: 'x' })).slice(0, -1) + `,"pad":"${'p'.repeat(1024 * 1024)}"}`;
    const big5 = `{"junk":"${'j'.repeat(5 * 1024 * 1024)}"}`;
    const r = await readSpans(await fileWith(`${L(goodSpan())}\n${big1}\n${big5}\n${L(goodSpan({ spanId: 'f'.repeat(16) }))}\n`));
    expect(r.spans).toHaveLength(2);
    expect(r.invalid).toBe(2);
    expect(r.diagnostics).toEqual([INVALID(2)]);
  });
  it('a huge single line with NO newline and bigger than the cap: no throw, bounded memory, limit.hit', async () => {
    const r = await readSpans(await fileWith(Buffer.alloc(MAX_SPANS_BYTES + 5000, 0x61)));
    expect(r.spans).toEqual([]);
    expect(r.limitHit).toBe(true);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['limit.hit']);
  });
  it('a line just over 4 KiB that would be a valid span is dropped (a real line is about 300 bytes)', async () => {
    const wide = L(goodSpan({ name: 'n'.repeat(100) })).replace('"status":"ok"', `"status":"ok"${' '.repeat(5000)}`);
    const r = await readSpans(await fileWith(`${wide}\n${L(goodSpan())}\n`));
    expect([r.spans.length, r.invalid]).toEqual([1, 1]);
  });
  it('binary garbage: random bytes, NULs, invalid UTF-8, no throw, spans empty, one span.invalid', async () => {
    const buf = Buffer.alloc(200_000);
    let x = 12345;
    for (let i = 0; i < buf.length; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      buf[i] = x & 0xff;
    }
    const r = await readSpans(await fileWith(buf));
    expect(r.spans).toEqual([]);
    expect(r.invalid).toBeGreaterThan(0);
    expect(r.diagnostics.filter((d) => d.code === 'span.invalid')).toHaveLength(1);
    const r2 = await readSpans(await fileWith(Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x0a]), Buffer.from(L(goodSpan())), Buffer.from('\n\0\0\0\n')])));
    expect(r2.spans).toHaveLength(1);
  });
  it('a UTF-8 BOM or odd whitespace line does not crash (valid JSON with whitespace stays valid)', async () => {
    const r = await readSpans(await fileWith(`  ${L(goodSpan())}  \n\t${L(goodSpan({ spanId: '1'.repeat(16) }))}\n`));
    expect([r.spans.length, r.invalid]).toEqual([2, 0]);
  });
});

describe('readSpans: lines that try to attack the reader', () => {
  it('lines with __proto__ / constructor / prototype keys: dropped, Object.prototype is not polluted, no code runs', async () => {
    const base = L(goodSpan()).slice(0, -1);
    const lines = [
      `${base},"__proto__":{"polluted":"CANARY_PROTO"}}`,
      `${base},"constructor":{"prototype":{"polluted":"CANARY_CTOR"}}}`,
      `${base},"prototype":{"polluted":1}}`,
      `{"__proto__":{"polluted":"CANARY_PROTO2"}}`,
      `{"traceId":"${'a'.repeat(32)}","spanId":"${'b'.repeat(16)}","parentId":null,"name":{"__proto__":{"polluted":1}},"kind":1,"startNs":1,"durationMs":1,"status":"ok"}`,
      `{"marker":"hookError","code":"X","__proto__":{"polluted":1}}`,
      `{"marker":"limit","__proto__":{"polluted":1}}`,
      `{"marker":"__proto__"}`,
      `{"marker":{"__proto__":1}}`,
      `{"toString":"x","valueOf":"y","hasOwnProperty":1}`,
    ];
    const r = await readSpans(await fileWith(`${lines.join('\n')}\n${L(goodSpan())}\n`));
    expect(r.spans).toHaveLength(1);
    expect(r.invalid).toBe(lines.length);
    expect(r.hookError).toBe(false);
    expect(r.limitHit).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
    expect(JSON.stringify(r)).not.toContain('CANARY');
    expect(Object.getPrototypeOf(r.spans[0])).toBe(Object.prototype);
  });
  it('the parsed span is a plain copy with only whitelisted keys (nothing from the file leaks through other keys)', async () => {
    const r = await readSpans(await fileWith(`${L(goodSpan())}\n`));
    expect(Object.keys(r.spans[0] ?? {}).sort()).toEqual(
      ['traceId', 'spanId', 'parentId', 'name', 'kind', 'startNs', 'durationMs', 'status', 'http.method', 'http.route', 'http.status_code'].sort(),
    );
  });
});

describe('readSpans: marker lines (the hook writes them)', () => {
  it('A-M3-23: a hookError code with odd characters or no characters still gives hook.failed, with the fixed arg "invalid"', async () => {
    for (const code of ['CANARY /etc/passwd', '', 'a\nb', '<script>', 'x'.repeat(64) + 'y']) {
      const r = await readSpans(await fileWith(`${L({ marker: 'hookError', code })}\n`));
      const failed = r.diagnostics.filter((d) => d.code === 'hook.failed');
      if (code.length > 64) expect(r.invalid).toBe(1); // too long: not a marker at all
      else expect(failed).toEqual([{ code: 'hook.failed', severity: 'warn', args: ['invalid'] }]);
      expect(JSON.stringify(r)).not.toContain('CANARY');
    }
    expect((await readSpans(await fileWith(`${L({ marker: 'hookError', code: 'ERR_X.y-1' })}\n`))).diagnostics[0]).toMatchObject({ args: ['ERR_X.y-1'] });
  });
  it('A-M3-15: hookError marker gives hook.failed (warn, args [code]) and hookError true', async () => {
    const r = await readSpans(await fileWith(`${L({ marker: 'hookError', code: 'ERR_MODULE_NOT_FOUND' })}\n${L(goodSpan())}\n`));
    expect(r.hookError).toBe(true);
    expect(r.spans).toHaveLength(1);
    expect(r.invalid).toBe(0);
    expect(r.diagnostics).toEqual([{ code: 'hook.failed', severity: 'warn', args: ['ERR_MODULE_NOT_FOUND'] }]);
  });
  it('A-M3-16: limit marker gives limit.hit [spans, 8388608] (the CAP in bytes) and limitHit true', async () => {
    const r = await readSpans(await fileWith(`${L(goodSpan())}\n${L({ marker: 'limit' })}\n`));
    expect(r.limitHit).toBe(true);
    expect(r.spans).toHaveLength(1);
    expect(r.diagnostics).toEqual([{ code: 'limit.hit', severity: 'warn', args: ['spans', 8388608] }]);
    expect(MAX_SPANS_BYTES).toBe(8388608);
  });
  it('marker lines with extra keys, a long or non-string code, or an unknown marker count as invalid, not as a marker', async () => {
    const lines = [
      L({ marker: 'hookError', code: 'X', msg: 'CANARY_MSG' }),
      L({ marker: 'hookError' }),
      L({ marker: 'hookError', code: 'c'.repeat(65) }),
      L({ marker: 'hookError', code: 5 }),
      L({ marker: 'limit', bytes: 1 }),
      L({ marker: 'other' }),
      L({ marker: 'hookError', code: 'X', marker2: 1 }),
      L(goodSpan({ marker: 'limit' })),
    ];
    const r = await readSpans(await fileWith(lines.join('\n')));
    expect([r.hookError, r.limitHit, r.invalid, r.spans.length]).toEqual([false, false, lines.length, 0]);
    expect(r.diagnostics).toEqual([INVALID(lines.length)]);
  });
  it('a hookError code can only be what the schema of the diagnostic allows: it is passed as-is as a short string', async () => {
    const r = await readSpans(await fileWith(`${L({ marker: 'hookError', code: 'a'.repeat(64) })}\n`));
    expect(r.diagnostics[0]).toMatchObject({ code: 'hook.failed', args: ['a'.repeat(64)] });
  });
});

describe('readSpans: more than the 8 MiB cap (E44)', () => {
  it('E44: a file over the cap keeps whole lines inside the cap, says limit.hit [spans, 8388608], and no torn line is counted invalid', async () => {
    const line = `${L(goodSpan())}\n`;
    const n = Math.ceil((MAX_SPANS_BYTES * 1.3) / line.length);
    const last = L(goodSpan({ name: 'AFTER_CAP_LAST' }));
    const r = await readSpans(await fileWith(line.repeat(n) + last + '\n'));
    expect(r.limitHit).toBe(true);
    expect(r.diagnostics).toEqual([{ code: 'limit.hit', severity: 'warn', args: ['spans', 8388608] }]);
    expect(r.invalid).toBe(0);
    expect(r.spans.length).toBe(Math.floor(MAX_SPANS_BYTES / line.length)); // whole lines inside the cap
    expect(r.spans.some((s) => s.name === 'AFTER_CAP_LAST')).toBe(false);
  });
  it('E44: a file of exactly the cap is NOT too big (no limit.hit)', async () => {
    const line = `${L(goodSpan())}\n`;
    const count = Math.floor(MAX_SPANS_BYTES / line.length);
    const pad = MAX_SPANS_BYTES - count * line.length; // fill with blank lines up to the exact size
    const r = await readSpans(await fileWith(line.repeat(count) + '\n'.repeat(pad)));
    expect(r.limitHit).toBe(false);
    expect(r.spans).toHaveLength(count);
  });
});

describe('readSpans never throws and never runs code, whatever is in the file', () => {
  it('fuzz: 400 random mixes of real lines, mangled lines, markers and noise: always a well-formed result', async () => {
    let seed = 987654321;
    const rnd = (n: number): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % n;
    };
    const pieces = [
      L(goodSpan()),
      L({ marker: 'limit' }),
      L({ marker: 'hookError', code: 'E' }),
      '{"__proto__":{"x":1}}',
      '{"a":',
      '[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[',
      '"\\u0000"',
      '\u0000\u0001\u0002',
      '9'.repeat(400),
      '{"traceId":"x"}',
      'é日本語🙂',
      '',
    ];
    for (let i = 0; i < 400; i++) {
      const lines = Array.from({ length: 1 + rnd(8) }, () => pieces[rnd(pieces.length)] as string);
      let text = lines.join(rnd(4) === 0 ? '\r\n' : '\n');
      if (rnd(5) === 0) text = text.slice(0, rnd(text.length + 1)); // cut anywhere (a torn write)
      const r = await readSpans(await fileWith(text));
      expect(Array.isArray(r.spans)).toBe(true);
      expect(Number.isInteger(r.invalid) && r.invalid >= 0).toBe(true);
      expect(r.diagnostics.filter((d) => d.code === 'span.invalid').length).toBeLessThanOrEqual(1);
      if (r.invalid > 0) expect(r.diagnostics.some((d) => d.code === 'span.invalid' && d.args[0] === r.invalid)).toBe(true);
      expect(({} as Record<string, unknown>)['x']).toBeUndefined();
    }
  });
});

describe('readAllSpans (A-M3-17): one file per process, merged', () => {
  it('merges by startNs (stable), says which file each span came from, sums the invalid lines into ONE diagnostic', async () => {
    const dir = await tmp();
    const fa = join(dir, 'spans-a.jsonl');
    const fb = join(dir, 'spans-b.jsonl');
    await writeFile(fa, `${L(goodSpan({ spanId: '1'.repeat(16), startNs: 10 }))}\nnot json\n${L(goodSpan({ spanId: '3'.repeat(16), startNs: 30 }))}\n`);
    await writeFile(fb, `${L(goodSpan({ spanId: '2'.repeat(16), startNs: 20 }))}\n{"bad":1}\n${L(goodSpan({ spanId: '4'.repeat(16), startNs: 30 }))}\n`);
    for (const files of [{ a: fa, b: fb }, [fa, fb]]) {
      const r = await readAllSpans(files);
      expect(r.spans.map((s) => s.spanId[0])).toEqual(['1', '2', '3', '4']); // 3 (file a) before 4 (file b): same startNs, input order kept
      expect(r.sources).toEqual([fa, fb, fa, fb]);
      expect(r.invalid).toBe(2);
      expect(r.diagnostics).toEqual([INVALID(2)]);
    }
  });
  it('a missing file is not an error: no diagnostic, no spans; {} and [] are empty', async () => {
    const r = await readAllSpans({ a: join(await tmp(), 'spans-a.jsonl') });
    expect(r).toEqual({ spans: [], invalid: 0, limitHit: false, hookError: false, diagnostics: [], sources: [] });
    expect(await readAllSpans({})).toEqual(r);
    expect(await readAllSpans([])).toEqual(r);
  });
  it('limit.hit once (two capped files), hook.failed once per file that has the marker', async () => {
    const dir = await tmp();
    const fa = join(dir, 'spans-a.jsonl');
    const fb = join(dir, 'spans-b.jsonl');
    await writeFile(fa, `${L({ marker: 'limit' })}\n${L({ marker: 'hookError', code: 'E1' })}\n`);
    await writeFile(fb, `${L({ marker: 'limit' })}\n${L({ marker: 'hookError', code: 'E2' })}\n`);
    const r = await readAllSpans([fa, fb]);
    expect(r.diagnostics.filter((d) => d.code === 'limit.hit')).toEqual([{ code: 'limit.hit', severity: 'warn', args: ['spans', MAX_SPANS_BYTES] }]);
    expect(r.diagnostics.filter((d) => d.code === 'hook.failed').map((d) => d.args)).toEqual([['E1'], ['E2']]);
    expect([r.limitHit, r.hookError]).toEqual([true, true]);
  });
});
