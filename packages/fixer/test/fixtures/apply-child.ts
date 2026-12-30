// Test helper (not a test): runs ONE applyAttempt in its own process and prints the outcome as JSON. Used by the two-process race and crash tests.
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { applyAttempt } from '../../src/apply.ts';
import type { GitDeps } from '../../src/git.ts';

const opts = JSON.parse(process.argv[2] ?? '{}') as Parameters<typeof applyAttempt>[0];
// u19 (Windows crash test): ATLAS_TEST_CRASH_AT=<subcommand> makes this process kill itself (SIGKILL = TerminateProcess on Windows, no `finally`)
// right before git starts that subcommand. On POSIX the crash test uses a git wrapper that kills this process from outside instead.
const crashAt = process.env['ATLAS_TEST_CRASH_AT'];
const crashMark = process.env['ATLAS_TEST_CRASH_MARK'];
const deps: GitDeps = crashAt
  ? {
      execFile: ((cmd: string, args: string[], o: unknown, cb: unknown) => {
        let i = 0;
        while (args[i] === '-c') i += 2;
        if (args[i] === crashAt) {
          if (crashMark) writeFileSync(crashMark, ''); // the test checks this: the process died HERE
          process.kill(process.pid, 'SIGKILL');
        }
        return execFile(cmd, args, o as never, cb as never);
      }) as unknown as GitDeps['execFile'],
    }
  : {};
try {
  const r = await applyAttempt(opts, deps);
  process.stdout.write(JSON.stringify({ ok: true, ...r }));
} catch (e) {
  const x = e as { code?: string; args?: unknown[] };
  process.stdout.write(JSON.stringify({ ok: false, code: x.code, args: x.args ?? [] }));
}
