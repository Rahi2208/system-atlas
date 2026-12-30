// M4.2 tester pass 2: the trust prompt, the answers the first round left open (F9): other letter cases, padding, a `y` with no newline at EOF.
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { askTrust } from '../src/prompt.ts';

const ask = async (write: (s: PassThrough) => void): Promise<boolean> => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdout.resume();
  const p = askTrust({ stdin, stdout }, { timeoutMs: 2000 });
  write(stdin);
  return p;
};

describe('E94 trust prompt: exactly y / Y / yes', () => {
  it('E94: YES, Yes, yEs, yES, "Y " , " y", "y ", "\\ty", "yes " and a full-width Y do NOT grant (no case folding of `yes`, no trimming)', async () => {
    for (const a of ['YES\n', 'Yes\n', 'yEs\n', 'yES\n', 'Y \n', ' y\n', 'y \n', '\ty\n', 'yes \n', ' yes\n', 'Ｙ\n', 'y\r\r\n', '\ny\n']) {
      expect(await ask((s) => s.write(a)), JSON.stringify(a)).toBe(false);
    }
  });

  it('E94: a `y` (or `yes`) with NO newline before EOF or before the timeout is NOT granted (an answer is a line)', async () => {
    expect(await ask((s) => s.end('y'))).toBe(false);
    expect(await ask((s) => s.end('yes'))).toBe(false);
    expect(await ask((s) => s.write('y'))).toBe(false); // waits for the 2 s timeout, then not granted
  });
});
