import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// A PASSING test that leaves a NORMAL child (not detached, same process group) behind: it sleeps 60 s
// and its PID goes into the working copy. After runTests returns, that child must be gone (A-3).
const pidFile = fileURLToPath(new URL('../child.pid', import.meta.url));

it('passes and leaves a sleeping child', () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  writeFileSync(pidFile, String(child.pid));
  child.unref();
  expect(1 + 1).toBe(2);
});
