// Step 0 / A-M3-6: `baseUrl` is the browser origin allowlist later, so it is NOT a free URL.
// Accepted: exactly `http://127.0.0.1:<port of one process>`. Everything else = app.unsupported ['baseUrl'].
// A string that is not an http(s) URL at all gets the schema code ['run.json'].
import { describe, expect, it } from 'vitest';
import { planStart } from '../src/index.ts';
import { cleanupAfterAll, freePort, makeProject } from './helpers.ts';

cleanupAfterAll();
const unsupported = (arg: string): unknown => ({ code: 'app.unsupported', severity: 'error', args: [arg] });

async function plan(baseUrl: (a: number, b: number) => string) {
  const a = await freePort();
  let b = await freePort();
  while (b === a) b = await freePort();
  const root = await makeProject({
    processes: [
      { name: 'one', port: a },
      { name: 'two', port: b },
    ],
    runJson: { baseUrl: baseUrl(a, b) },
  });
  return { result: await planStart(root), a, b };
}

describe('baseUrl (A-M3-6) accepted', () => {
  it('A-M3-6 happy-path: http://127.0.0.1:<port of the first process>', async () => {
    const { result, a } = await plan((x) => `http://127.0.0.1:${x}`);
    expect(result).toMatchObject({ baseUrl: `http://127.0.0.1:${a}`, source: 'run.json' });
  });
  it('A-M3-6 happy-path: the port of the SECOND process is fine too (one of the processes)', async () => {
    const { result, b } = await plan((_x, y) => `http://127.0.0.1:${y}`);
    expect(result).toMatchObject({ baseUrl: `http://127.0.0.1:${b}` });
  });
});

describe('baseUrl (A-M3-6) rejected with app.unsupported [baseUrl]', () => {
  const bad: [string, (a: number, b: number) => string][] = [
    ['localhost', (a) => `http://localhost:${a}`],
    ['0.0.0.0', (a) => `http://0.0.0.0:${a}`],
    ['::1', (a) => `http://[::1]:${a}`],
    ['https', (a) => `https://127.0.0.1:${a}`],
    ['trailing slash (a path)', (a) => `http://127.0.0.1:${a}/`],
    ['a path', (a) => `http://127.0.0.1:${a}/app`],
    ['a query', (a) => `http://127.0.0.1:${a}?x=1`],
    ['a hash', (a) => `http://127.0.0.1:${a}#top`],
    ['a port that is in no process', (a, b) => `http://127.0.0.1:${[2000, 2001, 2002].find((p) => p !== a && p !== b)}`],
    ['no port at all (80)', () => 'http://127.0.0.1'],
    ['userinfo: http://127.0.0.1@evil', (a) => `http://127.0.0.1@evil:${a}`],
    ['userinfo before the real host', (a) => `http://user:pw@127.0.0.1:${a}`],
    ['userinfo, host evil, no port', () => 'http://127.0.0.1@evil'],
    ['a trailing dot', (a) => `http://127.0.0.1.:${a}`],
    ['IPv4-mapped IPv6', (a) => `http://[::ffff:127.0.0.1]:${a}`],
    ['IPv4-mapped IPv6, hex form', (a) => `http://[::ffff:7f00:1]:${a}`],
    ['number format: decimal int', (a) => `http://2130706433:${a}`],
    ['number format: decimal int, no port', () => 'http://2130706433:3001'],
    ['number format: 0x7f.1', (a) => `http://0x7f.1:${a}`],
    ['number format: 0x7f.1 without a port', () => 'http://0x7f.1'],
    ['number format: octal 0177.0.0.1', (a) => `http://0177.0.0.1:${a}`],
    ['number format: short 127.1', (a) => `http://127.1:${a}`],
    ['leading zero in the port', (a) => `http://127.0.0.1:0${a}`],
    ['upper-case host letters in the scheme', (a) => `HTTP://127.0.0.1:${a}`],
    ['a trailing space', (a) => `http://127.0.0.1:${a} `],
    ['a tab inside', (a) => `http://127.0.0.1:${a}\t`],
    ['a newline at the end', (a) => `http://127.0.0.1:${a}\n`],
    ['another IP (127.0.0.2)', (a) => `http://127.0.0.2:${a}`],
    ['a public host', (a) => `http://example.com:${a}`],
  ];
  for (const [label, make] of bad) {
    it(`A-M3-6: ${label}`, async () => {
      const { result } = await plan(make);
      // upper-case scheme does not pass the schema regex (^https?://), so it may carry the schema code instead
      if (label.startsWith('upper-case')) expect(['baseUrl', 'run.json']).toContain((result as { args: string[] }).args[0]);
      else expect(result).toEqual(unsupported('baseUrl'));
    });
  }

  it('A-M3-6: not a URL / not http(s) gives the SCHEMA code (run.json), not baseUrl', async () => {
    for (const v of ['not a url', 'file:///etc/passwd', 'ftp://127.0.0.1:1', '']) {
      const { result } = await plan(() => v);
      expect(result, v).toEqual(unsupported('run.json'));
    }
  });

  it('A-M3-6: baseUrl as a non-string gives the schema code', async () => {
    for (const v of [null, 5173, { href: 'x' }, ['http://127.0.0.1:1']]) {
      const { result } = await plan(() => v as unknown as string);
      expect(result, JSON.stringify(v)).toEqual(unsupported('run.json'));
    }
  });
});
