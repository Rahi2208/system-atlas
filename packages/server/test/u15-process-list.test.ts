// u15 (T6, Windows): "no process is left" (E205) is worth something only when the list of processes was really read. This runs on every system, without git
// and without a browser, so the Windows CI run proves the list there too.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupAfterAll, tmp } from './helpers.ts';
import { checked, expectNoProcess, matching, parseCim, parsePs, processes } from './process-list.ts';

cleanupAfterAll();

describe('u15 the list of processes', () => {
  it('a running child is FOUND by a path in its command line, and no longer after it ended', async () => {
    const needle = join(await tmp('atlas-u15-ps-'), 'needle');
    const child = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)', needle], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await once(child.stdout, 'data');
      const found = matching(await processes(), [needle]);
      expect(found, found.join(' | ')).toHaveLength(1);
      expect(found[0]).toMatch(new RegExp(`^${child.pid} `));
      await expect(expectNoProcess('still there', [needle], 0)).rejects.toThrow(`still there: ${child.pid} `);
    } finally {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    await expectNoProcess('the child is gone', [needle]);
  }, 60_000);

  it('a program that is missing is an error, not an empty list', async () => {
    const old = { PATH: process.env['PATH'], SystemRoot: process.env['SystemRoot'] };
    const nowhere = await tmp('atlas-u15-nowhere-');
    process.env['PATH'] = nowhere;
    process.env['SystemRoot'] = nowhere;
    try {
      await expect(expectNoProcess('x', ['some-needle'])).rejects.toThrow('cannot list the processes');
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('an empty list, or a list without this process, is an error', () => {
    expect(() => checked([])).toThrow('cannot list the processes');
    expect(() => checked([{ pid: 1, cmd: 'init' }], 7)).toThrow('cannot list the processes');
    expect(() => checked([{ pid: 7, cmd: '' }], 7)).toThrow('cannot list the processes');
    expect(checked([{ pid: 7, cmd: 'node x' }], 7)).toHaveLength(1);
  });

  it('both formats are read', () => {
    expect(parsePs('    1 /sbin/init\n 4242 node /tmp/a b.js\n\n')).toEqual([{ pid: 1, cmd: '/sbin/init' }, { pid: 4242, cmd: 'node /tmp/a b.js' }]);
    expect(parseCim('\ufeff[{"ProcessId":4,"CommandLine":null},{"ProcessId":8,"CommandLine":"node C:\\\\t\\\\a.js"}]\r\n')).toEqual([{ pid: 4, cmd: '' }, { pid: 8, cmd: 'node C:\\t\\a.js' }]);
    expect(() => parseCim('')).toThrow();
  });

  it('Windows: the slash direction, doubled backslashes and case do not hide a process; elsewhere they are different paths', () => {
    const list = [{ pid: 5, cmd: 'node c:/users/ME/sandbox/x.js' }, { pid: 6, cmd: '{"dir":"C:\\\\Users\\\\me\\\\sandbox"}' }, { pid: 7, cmd: 'node C:\\other' }];
    expect(matching(list, ['C:\\Users\\me\\sandbox'], true).map((l) => l.slice(0, 1))).toEqual(['5', '6']);
    expect(matching(list, ['C:\\Users\\me\\sandbox'], false)).toEqual([]);
  });

  it('reports only the PID and the matched fixture name', () => {
    const posix = [{ pid: 42, cmd: 'node /tmp/atlas-fixtures/team-chat/server.js --label=sample' }];
    expect(matching(posix, ['/tmp/atlas-fixtures/team-chat'], false)).toEqual(['42 (names team-chat)']);

    const windows = [{ pid: 43, cmd: 'node C:/Atlas Fixtures/Team-Chat/server.js --label=sample' }];
    expect(matching(windows, ['c:\\atlas fixtures\\team-chat\\'], true)).toEqual(['43 (names team-chat)']);
  });
});
