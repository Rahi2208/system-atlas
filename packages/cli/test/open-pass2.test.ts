/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tester pass 2: the port range of the browser opener is checked in code (A-M4.2-8), not only by the pattern.
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { openBrowser } from '../src/open.ts';
import { TOKEN } from './helpers.ts';

const fake = (): { spawn: any; calls: any[][] } => {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  const calls: any[][] = [];
  return { spawn: vi.fn((...a: any[]) => (calls.push(a), child)), calls };
};

describe('E94 opener port range (A-M4.2-8)', () => {
  it('E94: ports 0, 00000, 65536, 99999 and 70000 never reach spawn; 1, 80, 65535 and a zero-padded 00080 do', async () => {
    for (const port of ['0', '00000', '65536', '99999', '70000', '65540']) {
      const f = fake();
      expect(await openBrowser(`http://127.0.0.1:${port}/#t=${TOKEN}`, { spawn: f.spawn, platform: 'linux' }), port).toBe(false);
      expect(f.spawn, port).not.toHaveBeenCalled();
    }
    for (const port of ['1', '80', '65535', '00080']) {
      const f = fake();
      expect(await openBrowser(`http://127.0.0.1:${port}/#t=${TOKEN}`, { spawn: f.spawn, platform: 'linux' }), port).toBe(true);
      expect(f.calls[0]![1]).toEqual([`http://127.0.0.1:${port}/#t=${TOKEN}`]);
    }
  });

  it('E94: a spawn that returns nothing usable (undefined, no `on`) does not throw out of openBrowser', async () => {
    expect(await openBrowser(`http://127.0.0.1:8080/#t=${TOKEN}`, { spawn: (() => undefined) as any, platform: 'linux' })).toBe(false);
    expect(await openBrowser(`http://127.0.0.1:8080/#t=${TOKEN}`, { spawn: (() => ({})) as any, platform: 'linux' })).toBe(false);
  });
});
