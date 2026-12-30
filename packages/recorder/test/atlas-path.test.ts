// A-M3-51 (F-AV-1): the tool's own install root never reaches an error, a diagnostic or a recording. It becomes <atlas>.
// Real run: a tiny app that throws at load WITH the hook on; its stderr stack holds frames of the hook's dependencies
// (require-in-the-middle ...), which are files of this install.
import { realpath } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { AtlasError, startApp } from '../src/index.ts';
import { atlasRoots, installRootOf } from '../src/atlas-root.ts';
import { cleanupAfterAll, freePort, makeProject, tmp } from './helpers.ts';

cleanupAfterAll();

const NO_ABSOLUTE = [/\/home\//, /\b[A-Za-z]:[\\/]/, /\/Users\//];

describe('A-M3-51: the tool install root in app.startFailed args', () => {
  it('A-M3-51 happy-path: an app that throws at load with the hook on: the stack frames of the hook dependencies show <atlas>/node_modules/..., no machine path', async () => {
    const port = await freePort();
    // a missing module goes through Module._load, which require-in-the-middle wraps: its frames are in the stack. A boom after it too.
    const root = await makeProject({
      processes: [{ name: 'boom', port, code: `try { require('./does-not-exist'); } catch (e) { process.stderr.write(String(e.stack) + '\\n', () => process.exit(1)); }` }],
    });
    const workRoot = await tmp('atlas-work-');
    const e = await startApp({ rootDir: root, trust: true, workRoot, readyTimeoutMs: 20_000 }).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(AtlasError);
    const err = e as AtlasError;
    expect(err.code).toBe('app.startFailed');
    const args = err.args.join('\n'); // the strings themselves (JSON would turn a newline after a colon into `:\\n`)
    // either slash: on Windows a CJS stack frame is `<atlas>\node_modules\.pnpm\...` (reviewer N-1)
    expect(args).toMatch(/<atlas>[\\/]node_modules[\\/]/);
    expect(args).toContain('require-in-the-middle');
    for (const re of NO_ABSOLUTE) expect(args, String(re)).not.toMatch(re);
    for (const r of atlasRoots()) expect(args).not.toContain(r);
    expect(await realpath(atlasRoots()[0] as string)).toBeTruthy();
  }, 60_000);
});

describe('A-M3-51: where the install root is', () => {
  it('A-M3-51 root: a workspace checkout gives the folder above packages/; a dependency gives the outermost node_modules; the real root is found', () => {
    expect(installRootOf('/w/repo/packages/recorder')).toBe('/w/repo');
    expect(installRootOf('C:\\w\\repo\\packages\\recorder')).toBe('C:\\w\\repo');
    expect(installRootOf('/app/node_modules/@system-atlas/recorder')).toBe('/app/node_modules');
    expect(installRootOf('/app/node_modules/.pnpm/x/node_modules/@system-atlas/recorder')).toBe('/app/node_modules');
    expect(installRootOf('/somewhere/recorder')).toBe('/somewhere/recorder');
    const [root] = atlasRoots();
    expect(root).toBeDefined();
    expect(import.meta.url.replace(/\\/g, '/')).toContain((root as string).replace(/\\/g, '/').replace(/^\//, ''));
  });
});
