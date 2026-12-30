// M3.3a CI fix (coder): the browser.missing hint carries a short, redacted excerpt of the Chromium stderr.
import { chromium } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AtlasError } from '@system-atlas/runner';
import { launchFailureExcerpt } from '../src/index.ts';
import { launchGuardedBrowser } from '../src/test-only.ts';

const MESSAGE = [
  'browserType.launch: Target page, context or browser has been closed',
  'Browser logs:',
  '',
  '<launching> /home/runner/.cache/ms-playwright/chromium-1255/chrome-linux/chrome --disable-gpu --no-sandbox-not',
  '[pid=4242][err] [4242:4242:1125/101010.000000:FATAL:zygote_host_impl_linux.cc(132)] No usable sandbox! Update your kernel or see https://chromium.googlesrc.com',
  '[pid=4242][err] Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted (/home/runner/work/app/x)',
  '[pid=4242][err] unrelated chatter about colors',
  '[pid=4242][err] /home/runner/.cache/ms-playwright/chromium-1255/chrome: error while loading shared libraries: libnss3.so: cannot open shared object file',
].join('\n');

afterEach(() => vi.restoreAllMocks());

describe('launchFailureExcerpt', () => {
  it('keeps only reason lines, max 300 chars, no absolute path', () => {
    const out = launchFailureExcerpt(MESSAGE);
    expect(out.length).toBeLessThanOrEqual(300);
    expect(out).toContain('No usable sandbox');
    expect(out).toContain('namespace');
    expect(out).not.toContain('unrelated chatter');
    expect(out).not.toContain('<launching>');
    expect(out).not.toContain('/home/runner');
    expect(out).toContain('<path>');
  });

  it('is empty when no line names a reason', () => {
    expect(launchFailureExcerpt('browserType.launch: boom\nsomething else')).toBe('');
  });

  it('cuts at 300 chars', () => {
    expect(launchFailureExcerpt('x sandbox '.repeat(100)).length).toBe(300);
  });

  it('redacts a parent env value (PATH-like secrets) in the excerpt', () => {
    vi.stubEnv('LANG', 'secret_lang_value');
    const out = launchFailureExcerpt('sandbox failed with secret_lang_value');
    vi.unstubAllEnvs();
    expect(out).not.toContain('secret_lang_value');
  });
});

describe('launchGuardedBrowser with a failing launch', () => {
  it('throws browser.missing with the first hint and the excerpt as second arg', async () => {
    vi.spyOn(chromium, 'launch').mockRejectedValue(new Error(MESSAGE));
    const err = (await launchGuardedBrowser({ ports: [1] }).catch((e: unknown) => e)) as AtlasError;
    expect(err).toBeInstanceOf(AtlasError);
    expect(err.code).toBe('browser.missing');
    expect(err.args[0]).toBe('Chromium did not start: browserType.launch: Target page, context or browser has been closed');
    expect(String(err.args[1])).toContain('No usable sandbox');
    expect(String(err.args[1])).not.toContain('/home/runner');
    expect(err.args).toHaveLength(2);
  });

  it('u18: a missing browser names the install command that works from the repo root (playwright-core is a dependency of the recorder package only)', async () => {
    vi.spyOn(chromium, 'launch').mockRejectedValue(new Error("browserType.launch: Executable doesn't exist at /home/u/.cache/ms-playwright/chromium-1255/chrome-linux/chrome"));
    const err = (await launchGuardedBrowser({ ports: [1] }).catch((e: unknown) => e)) as AtlasError;
    expect(err.code).toBe('browser.missing');
    expect(err.args[0]).toBe('Chromium is not installed: run "pnpm --filter @system-atlas/recorder exec playwright-core install chromium" (or set ATLAS_CHROMIUM_PATH)');
  });

  it('has no second arg when nothing matches', async () => {
    vi.spyOn(chromium, 'launch').mockRejectedValue(new Error('boom'));
    const err = (await launchGuardedBrowser({ ports: [1] }).catch((e: unknown) => e)) as AtlasError;
    expect(err.args).toEqual(['Chromium did not start: boom']);
  });
});
