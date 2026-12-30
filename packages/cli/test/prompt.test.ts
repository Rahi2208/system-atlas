// M4.2 tests-first (tester): the trust prompt (E94 prompt answers). y / Y / yes grant; anything else, EOF and a 60 s timeout do not.
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { askTrust } from '../src/prompt.ts';

afterEach(() => vi.useRealTimers());

const PROMPT = "System Atlas will run this project's code (its tests, its server, a browser). This is NOT a sandbox. Run it? [y/N]";
function io(): { stdin: PassThrough; stdout: PassThrough; out: () => string } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let text = '';
  stdout.on('data', (d) => (text += String(d)));
  return { stdin, stdout, out: () => text.replace(/\r\n/g, '\n') };
}
const answer = async (input: string | null, opts?: { timeoutMs?: number }): Promise<{ granted: boolean; out: string }> => {
  const x = io();
  const p = askTrust(x, opts);
  if (input === null) x.stdin.end();
  else x.stdin.write(input);
  return { granted: await p, out: x.out() };
};

describe('E94 trust prompt answers', () => {
  it('E94 happy-path: the question is printed once, word for word, and `y`, `Y`, `yes` (also with CRLF) grant', async () => {
    for (const a of ['y\n', 'Y\n', 'yes\n', 'y\r\n', 'yes\r\n', 'Y\r\n']) {
      const r = await answer(a);
      expect(r.granted, JSON.stringify(a)).toBe(true);
      expect(r.out.split(PROMPT).length - 1).toBe(1);
    }
  });

  it('E94: n, N, no, empty line, spaces, garbage, look-alikes, injection-looking text and control characters do NOT grant', async () => {
    const no = ['n\n', 'N\n', 'no\n', '\n', '\r\n', '   \n', 'maybe\n', 'yy\n', 'ye\n', 'yes please\n', 'y;rm -rf /\n', 'true\n', '1\n', 'ok\n', 'sure\n', 'да\n', 'ｙ\n', '\u0000y\n', 'yes\u0000\n', 'y\u0000\n', 'yes\t\u0007\n', '-y\n', '--trust\n', '"yes"\n', 'yes\\\n', 'Y E S\n', 'y'.repeat(100_000) + '\n'];
    for (const a of no) {
      const r = await answer(a);
      expect(r.granted, JSON.stringify(a.slice(0, 20))).toBe(false);
      expect(r.out).toContain(PROMPT);
    }
  });

  it('E94: EOF (stdin closed with no answer) does NOT grant and does not hang', async () => {
    const r = await answer(null);
    expect(r.granted).toBe(false);
    expect(r.out).toContain(PROMPT);
  });

  it('E94: only ONE line is read: a granted `y` followed by more lines is still just true; a `n` followed by `y` is false', async () => {
    expect((await answer('y\nn\n')).granted).toBe(true);
    expect((await answer('n\ny\n')).granted).toBe(false);
  });

  it('E94: a timeout of 60 s means NOT granted (not before: 59.999 s the prompt still waits); a late `y` after the timeout changes nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const x = io();
    let settled: boolean | undefined;
    const p = askTrust(x).then((v) => (settled = v));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(settled).toBe(false);
    x.stdin.write('y\n');
    expect(settled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('E94: the timeout can be shortened with opts.timeoutMs; an answer before it clears the timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const x = io();
    const p = askTrust(x, { timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(await p).toBe(false);
    const y = io();
    const q = askTrust(y, { timeoutMs: 50 });
    y.stdin.write('y\n');
    expect(await q).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('E94: after the answer the prompt lets go of stdin (no data listener left), so the process can exit', async () => {
    const x = io();
    const p = askTrust(x);
    x.stdin.write('n\n');
    await p;
    expect(x.stdin.listenerCount('data')).toBe(0);
    expect(x.stdin.listenerCount('readable')).toBe(0);
  });
});
