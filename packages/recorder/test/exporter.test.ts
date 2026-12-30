// The exporter (M3.2, A-M3-11 / A-M3-14, E7): a WHITELIST. Tested directly with hand-made spans, so it does not depend on
// what a real instrumentation happens to put in the attributes today. Spec ids: E7, A-M3-14, E44 (8 MiB cap), happy-path.
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SpanSchema } from '@system-atlas/schema';
import { readSpans } from '../src/index.ts';
import { HOOK_DIR, cleanupAfterAll, tmp } from './helpers.ts';

cleanupAfterAll();

interface Exporter {
  export(spans: unknown[], done: (r: { code: number }) => void): void;
}
interface Mod {
  shape(sql: string): string;
  toLine(span: unknown, errorCode: number): Record<string, unknown>;
  createExporter(file: string | undefined, errorCode: number, maxBytes?: number): Exporter;
  MAX_SPANS_BYTES: number;
}
const mod = (await import(pathToFileURL(join(HOOK_DIR, 'exporter.mjs')).href)) as Mod;
const ERROR = 2;

function fakeSpan(attributes: Record<string, unknown>, over: Record<string, unknown> = {}): unknown {
  return {
    name: 'GET /api/messages',
    kind: 1,
    attributes,
    startTime: [1700000000, 5],
    duration: [0, 2_500_000],
    status: { code: 0 },
    spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }),
    parentSpanContext: undefined,
    ...over,
  };
}

const ALLOWED = [
  'traceId', 'spanId', 'parentId', 'name', 'kind', 'startNs', 'durationMs', 'status',
  'http.method', 'http.route', 'http.status_code', 'db.system', 'db.statement',
];

describe('exporter whitelist (E7, A-M3-11)', () => {
  const dirty = {
    'http.request.method': 'POST',
    'http.route': '/api/messages',
    'http.response.status_code': 201,
    'url.query': 'secretq=CANARY_QUERY',
    'url.full': 'http://127.0.0.1:3001/api/messages?secretq=CANARY_URLFULL',
    'url.path': '/CANARY_PATH/42',
    'http.target': '/api/messages?token=CANARY_TARGET',
    'user_agent.original': 'CANARY_UA',
    'http.request.header.x': 'CANARY_XHEADER',
    'http.request.header.authorization': 'Bearer CANARY_AUTH',
    'http.request.header.cookie': 'sid=CANARY_COOKIE',
    'http.response.header.set-cookie': 'sid=CANARY_SETCOOKIE',
    'http.request.body': 'CANARY_BODY',
    'db.query.parameter.0': 'CANARY_SQLPARAM',
    'db.operation.parameter.1': 'CANARY_SQLPARAM2',
    'db.system': 'sqlite',
    'db.statement': "SELECT * FROM t WHERE a = 'CANARY_LITERAL'",
    'net.peer.ip': '10.9.8.7',
    'network.peer.address': '10.9.8.7',
    'enduser.id': 'CANARY_USER',
    'exception.message': 'CANARY_EXC',
  };

  it('E7: extra attributes (url.query, user_agent.original, http.request.header.x, db.query.parameter.0, ...) are never written', () => {
    const line = mod.toLine(fakeSpan(dirty), ERROR);
    const text = JSON.stringify(line);
    expect(text).not.toMatch(/CANARY|secretq|10\.9\.8\.7/);
    for (const k of Object.keys(line)) expect(ALLOWED, `unexpected key ${k}`).toContain(k);
    expect(line['http.method']).toBe('POST');
    expect(line['http.status_code']).toBe(201);
    expect(line['db.statement']).toBe('SELECT * FROM t WHERE a = ?');
  });

  it('E7: through the real exporter + file: no canary on disk, and every line passes the strict span schema', async () => {
    const file = join(await tmp(), 'sub', 'spans.jsonl'); // the exporter makes the folder
    const exp = mod.createExporter(file, ERROR);
    await new Promise<void>((done) => exp.export([fakeSpan(dirty), fakeSpan({})], () => done()));
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toMatch(/CANARY|secretq|10\.9\.8\.7|url\.|user_agent|header/);
    const lines = raw.trim().split('\n');
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(SpanSchema.safeParse(JSON.parse(l)).success).toBe(true);
    const r = await readSpans(file);
    expect([r.spans.length, r.invalid]).toEqual([2, 0]);
  });

  it('E7: a canary hidden in the span NAME is not a leak path we can close, but the name is cut to 200 chars', () => {
    const line = mod.toLine(fakeSpan({}, { name: 'x'.repeat(5000) }), ERROR);
    expect((line.name as string).length).toBe(200);
  });

  it('happy-path: new semantic conventions map to http.method / http.status_code; old names work too', () => {
    const a = mod.toLine(fakeSpan({ 'http.request.method': 'DELETE', 'http.response.status_code': 204, 'http.route': '/api/messages/:id' }), ERROR);
    expect([a['http.method'], a['http.status_code'], a['http.route']]).toEqual(['DELETE', 204, '/api/messages/:id']);
    const b = mod.toLine(fakeSpan({ 'http.method': 'GET', 'http.status_code': 200 }), ERROR);
    expect([b['http.method'], b['http.status_code']]).toEqual(['GET', 200]);
  });

  it('A-M3-14: http.route has NO url.path fallback (a path segment can be an id or a token)', () => {
    const line = mod.toLine(fakeSpan({ 'http.request.method': 'GET', 'url.path': '/users/CANARY_ID_9', 'http.target': '/users/CANARY_ID_9' }), ERROR);
    expect(line).not.toHaveProperty('http.route');
    expect(JSON.stringify(line)).not.toContain('CANARY');
  });

  it('happy-path: ids, parent, times and status come out in the schema shape; error code maps to status error', () => {
    const ok = mod.toLine(fakeSpan({}, { parentSpanContext: { spanId: 'c'.repeat(16) } }), ERROR);
    expect(ok).toMatchObject({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentId: 'c'.repeat(16), status: 'ok', kind: 1 });
    expect(ok.startNs).toBe(1700000000 * 1e9 + 5);
    expect(ok.durationMs).toBeCloseTo(2.5, 5);
    const err = mod.toLine(fakeSpan({}, { status: { code: ERROR } }), ERROR);
    expect(err.status).toBe('error');
    expect(mod.toLine(fakeSpan({}), ERROR).parentId).toBeNull();
  });

  it('E7: a non-string / absurd attribute value is dropped or cut, never copied through', () => {
    const line = mod.toLine(
      fakeSpan({ 'http.request.method': { evil: 'CANARY' }, 'http.response.status_code': '200; CANARY', 'db.system': 'x'.repeat(500), 'http.route': 'r'.repeat(5000) }),
      ERROR,
    );
    expect(line).not.toHaveProperty('http.method');
    expect(line).not.toHaveProperty('http.status_code');
    expect((line['db.system'] as string).length).toBe(32);
    expect((line['http.route'] as string).length).toBe(512);
    expect(SpanSchema.safeParse(line).success).toBe(true);
  });
});

describe('db.statement shape (E7)', () => {
  const shape = mod.shape;
  it('happy-path: literals, numbers, hex, blobs, comments are stripped, spaces collapsed', () => {
    expect(shape("SELECT * FROM u WHERE name = 'CANARY_SQL' AND n = 42 -- CANARY2")).toBe('SELECT * FROM u WHERE name = ? AND n = ?');
    expect(shape("INSERT INTO t VALUES ('a''b', 3.14, x'CAFE') /* CANARY3 */")).toBe('INSERT INTO t VALUES (?, ?, ?)');
    expect(shape('SELECT  a,\n\tb   FROM t WHERE a=0x1F')).toBe('SELECT a, b FROM t WHERE a=?');
    expect(shape('INSERT INTO messages (author, text) VALUES (?, ?)')).toBe('INSERT INTO messages (author, text) VALUES (?, ?)');
  });
  it('E7: a string that CONTAINS -- or /* does not leak what comes after it', () => {
    for (const sql of [
      "SELECT 'a--b', 'CANARY_AFTER' FROM t",
      "SELECT 'x /* ', 'CANARY_MID', ' */' FROM t",
      "SELECT 'a--b' AS x, 'CANARY_AFTER' AS y, 77 AS n FROM t",
      "SELECT 1 /* it's */, 'CANARY_Q' FROM t",
      "SELECT 1 -- it's a comment\n, 'CANARY_NEXT_LINE' FROM t",
      "SELECT 'CANARY_UNTERMINATED",
      '/* CANARY_START */ SELECT "CANARY_DQ" FROM t',
    ]) {
      expect(shape(sql), sql).not.toContain('CANARY');
    }
  });
  it('E7: numbers are stripped everywhere a value can be, including negative, float, hex and exponent', () => {
    const out = shape('SELECT * FROM t WHERE a = 12345 AND b = -9.5 AND c = 0xDEAD AND d = .5 LIMIT 10');
    expect(out).not.toMatch(/12345|9\.5|DEAD|10\b/);
  });
  it('T-2 (fixed) (Low) E7: exponent number 1e5 is stripped (a number is a value)', () => {
    expect(shape('SELECT * FROM t WHERE a = 1e5')).not.toContain('1e5');
  });
  it('T-1 (fixed) (Medium, Postgres only) E7: a dollar-quoted string does not leak', () => {
    expect(shape('SELECT $$CANARY_DOLLAR$$ FROM t')).not.toContain('CANARY');
    expect(shape('SELECT $tag$CANARY_TAG$tag$ FROM t')).not.toContain('CANARY');
  });
  it('T-3 (fixed) (Low, Postgres E-strings) E7: a backslash-escaped quote inside a string does not leak the rest of the string', () => {
    expect(shape("SELECT E'it\\'s CANARY_ESC' FROM t")).not.toContain('CANARY');
  });
  it('A-M3-20 (S-1): a backslash before a quote in a PLAIN string fails closed; in E\'..\' it is an escape', () => {
    for (const sql of [
      "SELECT 'C:\\', 'CANARY' FROM t",
      "SELECT 'C:\\' , 'CANARY' FROM t",
      "SELECT 'a\\\\', 'CANARY' FROM t",
      "SELECT 'x\\'' CANARY",
      "SELECT 'it\\'s CANARY'",
      "WHERE a = 'C:\\' AND b = 'CANARY_B' AND c = 5",
    ]) {
      const out = shape(sql);
      expect(out, sql).not.toContain('CANARY');
      expect(out.startsWith('SELECT ?') || out.startsWith('WHERE a = ?'), sql).toBe(true);
    }
    expect(shape("SELECT 'C:\\', 'CANARY' FROM t")).toBe('SELECT ?');
    expect(shape("SELECT 1, 'C:\\ no quote after backslash', 2")).toBe('SELECT ?, ?, ?'); // a backslash not before a quote is a plain character
    expect(shape("SELECT E'it\\'s CANARY' FROM t")).not.toContain('CANARY'); // E-string: escape, string ends at the last quote
    expect(shape("SELECT e'a\\\\' , 7")).toBe('SELECT ? , ?');
  });
  it('E7 (fix pass 2): scanner edge cases, fail closed', () => {
    expect(shape('SELECT /* a /* CANARY_N */ CANARY_M */ 1')).toBe('SELECT ?');
    expect(shape('SELECT /* a /* b */ CANARY_OPEN')).toBe('SELECT ?');
    expect(shape('SELECT $a$ CANARY_X $b$ CANARY_Y $b$ CANARY_Z $a$ FROM t')).toBe('SELECT ? FROM t');
    expect(shape('SELECT $$ CANARY_OPEN FROM t')).toBe('SELECT ?');
    expect(shape("SELECT 'abc FROM CANARY")).toBe('SELECT ?');
    expect(shape("SELECT E'\\\\' , 7 FROM t")).toBe('SELECT ? , ? FROM t');
    expect(shape("SELECT E'\\\\\\' CANARY")).toBe('SELECT ?');
    expect(shape("SELECT 'a -- b', 5")).toBe('SELECT ?, ?');
    expect(shape('SELECT 1e5, 1.5E-3, 0xFF, .5e+3, 7')).toBe('SELECT ?, ?, ?, ?, ?');
    expect(shape('SELECT "CANARY_DQ", `CANARY_BT` FROM t')).toBe('SELECT ?, ? FROM t');
    expect(shape('SELECT "CANARY_OPEN FROM t')).toBe('SELECT ?');
    expect(shape('SELECT a FROM t WHERE b = $1 AND c = :name AND d = ? AND e = $2::int')).toBe('SELECT a FROM t WHERE b = $1 AND c = :name AND d = ? AND e = $2::int');
    expect(shape('SELECT 1 -- CANARY')).toBe('SELECT ?');
  });
  it('E7: very long statements are cut to 200 chars; cutting happens after shaping', () => {
    const long = `SELECT ${Array.from({ length: 500 }, (_, i) => `col${i}`).join(', ')} FROM t WHERE x = 'CANARY_LONG'`;
    const out = shape(long);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.startsWith('SELECT col0, col1')).toBe(true);
    expect(out).not.toContain('CANARY');
    expect(shape(`SELECT '${'z'.repeat(100_000)}'`)).toBe('SELECT ?');
  });
  it('E7: input that is not a string does not throw', () => {
    expect(() => shape(undefined as unknown as string)).not.toThrow();
    expect(() => shape({ a: 1 } as unknown as string)).not.toThrow();
  });
});

describe('8 MiB cap in the exporter (E44, A12, A-M3-16)', () => {
  it('E44: past the cap the exporter writes ONE limit marker and stops (small cap)', async () => {
    const file = join(await tmp(), 'spans.jsonl');
    const exp = mod.createExporter(file, ERROR, 2000);
    for (let i = 0; i < 40; i++) await new Promise<void>((done) => exp.export([fakeSpan({ 'http.request.method': 'GET' })], () => done()));
    const raw = readFileSync(file, 'utf8');
    expect(raw.split('\n').filter((l) => l.includes('"marker":"limit"'))).toHaveLength(1);
    expect(raw.trimEnd().endsWith('{"marker":"limit"}')).toBe(true); // nothing after the marker
    const r = await readSpans(file);
    expect(r.limitHit).toBe(true);
    expect(r.invalid).toBe(0);
    expect(r.diagnostics.find((d) => d.code === 'limit.hit')).toEqual({ code: 'limit.hit', severity: 'warn', args: ['spans', 8388608] });
  });

  it('E44: the real 8 MiB cap: the file never passes it, one marker, readSpans says limit.hit [spans, 8388608]', async () => {
    const file = join(await tmp(), 'spans.jsonl');
    expect(mod.MAX_SPANS_BYTES).toBe(8 * 1024 * 1024);
    const exp = mod.createExporter(file, ERROR);
    const span = fakeSpan({ 'http.request.method': 'GET', 'http.route': '/api/messages', 'http.response.status_code': 200 });
    const batch = Array.from({ length: 500 }, () => span);
    for (let i = 0; i < 80; i++) await new Promise<void>((done) => exp.export(batch, () => done()));
    const size = statSync(file).size;
    expect(size).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(size).toBeGreaterThan(8 * 1024 * 1024 - 1024);
    const raw = readFileSync(file, 'utf8');
    expect(raw.match(/"marker":"limit"/g)).toHaveLength(1);
    const r = await readSpans(file);
    expect(r.limitHit).toBe(true);
    expect(r.invalid).toBe(0);
    expect(r.spans.length).toBeGreaterThan(10_000);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['limit.hit']);
  });

  it('E44: an existing file already near the cap counts (a second hook process starts with the real size)', async () => {
    const file = join(await tmp(), 'spans.jsonl');
    appendFileSync(file, 'x'.repeat(1900) + '\n');
    const exp = mod.createExporter(file, ERROR, 2000);
    await new Promise<void>((done) => exp.export([fakeSpan({})], () => done()));
    await new Promise<void>((done) => exp.export([fakeSpan({})], () => done()));
    expect(readFileSync(file, 'utf8').match(/"marker":"limit"/g)).toHaveLength(1);
  });

  it('happy-path: the exporter never throws (no file configured, a folder that cannot be written)', async () => {
    const noFile = mod.createExporter(undefined, ERROR);
    await new Promise<void>((done) => noFile.export([fakeSpan({})], (r) => (expect(r.code).toBe(0), done())));
    const dir = await tmp();
    const bad = mod.createExporter(dir, ERROR); // a directory as the file: every append fails
    await new Promise<void>((done) => bad.export([fakeSpan({})], (r) => (expect(r.code).toBe(0), done())));
  });
});
