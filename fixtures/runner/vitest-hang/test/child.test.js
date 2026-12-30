import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';

// Starts a NORMAL child (not detached) that sleeps 60 s, and writes its PID into the working copy.
// A kill of the whole process tree must take this child with it.
const pidFile = fileURLToPath(new URL('../child.pid', import.meta.url));

it('starts a sleeping child', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  writeFileSync(pidFile, String(child.pid));
  await new Promise((resolve) => setTimeout(resolve, 120000));
}, 130000);
