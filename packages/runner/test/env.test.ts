// M2-4, R-b, E7: environment allowlist, NODE_OPTIONS, redaction. The probe is a fake runner that logs the
// exact environment it was started with (no Vitest in between that could add variables of its own).
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  allStrings,
  cleanupAfterAll,
  fakeProject,
  fakeReport,
  keptCopy,
  makeProject,
  readInvocations,
  runChecked,
  safeRemove,
  tmp,
  vitestPkg,
} from './helpers.ts';

cleanupAfterAll();

const WIN = process.platform === 'win32';
const upper = (xs: string[]): string[] => xs.map((x) => x.toUpperCase());

/** run `fn` with some parent environment variables set, restore afterwards */
async function withParentEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const old: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const okReport = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]);

async function probe(callerEnv: Record<string, string> | undefined, parent: Record<string, string | undefined>) {
  const proj = await fakeProject({ steps: [{ report: okReport }] });
  const workRoot = await tmp('atlas-work-');
  const { run } = await withParentEnv(parent, () => runChecked(proj, { keepCopy: true, workRoot, ...(callerEnv ? { env: callerEnv } : {}) }));
  const copy = await keptCopy(workRoot);
  const inv = (await readInvocations(copy))[0] as Awaited<ReturnType<typeof readInvocations>>[number];
  return { run, copy, env: inv.env, base: join(workRoot, (await readdir(workRoot))[0] ?? '') };
}

describe('M2-4 / R-b env allowlist (probe: the child prints its own environment)', () => {
  it('only the allowlisted names (plus the names the caller passed) reach the child; secrets of the parent do not', async () => {
    const parent = {
      SECRET_TOKEN: 'parent-secret-token-123',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-456',
      GITHUB_TOKEN: 'ghp_parentTokenValue',
      ATLAS_PARENT_ONLY: 'only-in-parent',
      npm_config_registry: 'https://example.invalid/',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      NODE_OPTIONS: '--max-old-space-size=1024',
    };
    const { env, copy, base } = await probe({ EXTRA_FLAG: 'caller-value-on' }, parent);
    try {
      const allowed = ['PATH', 'LANG', 'LC_ALL', 'NODE_ENV', 'CI', 'NO_COLOR', 'FORCE_COLOR', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'EXTRA_FLAG'];
      if (WIN) allowed.push('SystemRoot');
      // A-17 (a): the OS adds some names to every child by itself and the runner cannot remove them. Only exactly
      // these are OK, anything else extra is still a leak and fails. This is a probe of the child's REAL env.
      // Honest note: the Linux run cannot execute the Windows branch; only the Windows CI job can.
      const osAdds = WIN
        ? ['SYSTEMDRIVE', 'WINDIR', 'USERNAME', 'USERDOMAIN', 'LOGONSERVER', 'HOMEDRIVE', 'HOMEPATH']
        : process.platform === 'darwin'
          ? ['__CF_USER_TEXT_ENCODING']
          : [];
      const keys = Object.keys(env);
      const extra = WIN
        ? upper(keys).filter((k) => !upper(allowed).includes(k) && !osAdds.includes(k))
        : keys.filter((k) => !allowed.includes(k) && !osAdds.includes(k));
      expect(extra, `unexpected variables in the child: ${extra.join(', ')}`).toEqual([]);
      for (const must of ['PATH', 'NODE_ENV', 'CI', 'NO_COLOR', 'FORCE_COLOR', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'EXTRA_FLAG', 'LANG', 'LC_ALL']) {
        expect(WIN ? upper(keys) : keys, `${must} is passed`).toContain(WIN ? must.toUpperCase() : must);
      }
      for (const gone of ['SECRET_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'ATLAS_PARENT_ONLY', 'npm_config_registry', 'NODE_OPTIONS']) {
        expect(WIN ? upper(keys) : keys, `${gone} must not be passed`).not.toContain(WIN ? gone.toUpperCase() : gone);
      }
      expect(Object.values(env).join('\n')).not.toContain('parent-secret-token-123');
      // values
      const get = (k: string): string | undefined => env[k] ?? env[Object.keys(env).find((x) => x.toUpperCase() === k.toUpperCase()) ?? ''];
      expect(get('NODE_ENV')).toBe('test');
      expect(get('CI')).toBe('true');
      expect(get('NO_COLOR')).toBe('1');
      expect(get('FORCE_COLOR')).toBe('0');
      expect(get('PATH')).toBe(process.env['PATH'] ?? process.env['Path']);
      expect(get('LANG')).toBe('C.UTF-8');
      expect(get('LC_ALL')).toBe('C.UTF-8');
      expect(get('EXTRA_FLAG')).toBe('caller-value-on');
      // R-b: HOME / USERPROFILE and TMPDIR / TEMP / TMP are empty folders INSIDE the copy
      const home = join(copy, '.atlas', 'home');
      const tmpDir = join(copy, '.atlas', 'tmp');
      expect(get('HOME')).toBe(home);
      expect(get('USERPROFILE')).toBe(home);
      expect(get('TMPDIR')).toBe(tmpDir);
      expect(get('TEMP')).toBe(tmpDir);
      expect(get('TMP')).toBe(tmpDir);
      expect(await readdir(home)).toEqual([]);
      expect(await readdir(tmpDir)).toEqual([]);
      if (WIN) {
        // A-17 (b): the runner sets HOMEDRIVE/HOMEPATH itself, from the copy home (not the OS default of the real user)
        expect(get('HOMEDRIVE')?.toUpperCase()).toBe(home.slice(0, 2).toUpperCase());
        expect(get('HOMEPATH')).toBe(home.slice(2));
        expect(get('HOMEPATH')?.startsWith('\\')).toBe(true);
        expect(get('HOMEPATH')?.toLowerCase()).toContain('\\.atlas\\home');
      }
    } finally {
      await safeRemove(base);
    }
  });

  it('LANG and LC_ALL are only passed when the parent has them set', async () => {
    const { env, base } = await probe(undefined, { LANG: undefined, LC_ALL: undefined });
    try {
      const keys = WIN ? upper(Object.keys(env)) : Object.keys(env);
      expect(keys).not.toContain('LANG');
      expect(keys).not.toContain('LC_ALL');
    } finally {
      await safeRemove(base);
    }
  });

  it('no caller env at all: the child has none of the caller-only names (control)', async () => {
    const { env, base } = await probe(undefined, { EXTRA_FLAG: 'set-in-parent-only' });
    try {
      expect(Object.keys(env)).not.toContain('EXTRA_FLAG');
    } finally {
      await safeRemove(base);
    }
  });
});

describe('M2-4 NODE_OPTIONS is never passed', () => {
  for (const name of ['NODE_OPTIONS', 'node_options', 'Node_Options']) {
    it(`caller env ${name} is refused: env.refused (info) args ["NODE_OPTIONS"], not in the child, even though the parent has NODE_OPTIONS`, async () => {
      const { run, env, base } = await probe({ [name]: '--require /tmp/evil.js', KEEP_ME: 'keep-this-value' }, { NODE_OPTIONS: '--max-old-space-size=1024' });
      try {
        const refused = run.diagnostics.filter((d) => d.code === 'env.refused');
        expect(refused.length).toBeGreaterThanOrEqual(1);
        for (const d of refused) {
          expect(d.severity).toBe('info');
          expect(d.args).toEqual(['NODE_OPTIONS']);
        }
        expect(Object.keys(env).filter((k) => k.toUpperCase() === 'NODE_OPTIONS')).toEqual([]);
        expect(Object.values(env).some((v) => v.includes('evil.js'))).toBe(false);
        expect(env['KEEP_ME']).toBe('keep-this-value'); // the other caller variable still passes
      } finally {
        await safeRemove(base);
      }
    });
  }

  it('a normal run (no NODE_OPTIONS from the caller) has no env.refused', async () => {
    const { run, base } = await probe({ OTHER: 'value-ok' }, {});
    try {
      expect(run.diagnostics.filter((d) => d.code === 'env.refused')).toEqual([]);
    } finally {
      await safeRemove(base);
    }
  });

  it('real vitest: vitest-env fixture still passes when the caller names NODE_OPTIONS (the test sees it undefined)', async () => {
    const proj = await makeProject({ from: (await import('./helpers.ts')).runnerFixture('vitest-env'), files: { '.env': 'SECRET_TOKEN=fake\n' } });
    const { run } = await runChecked(proj, { env: { NODE_OPTIONS: '--no-warnings' } });
    expect(run.totals).toMatchObject({ tests: 5, pass: 5, fail: 0 });
    expect(run.diagnostics.map((d) => d.code)).toContain('env.refused');
  });
});

describe('E7 redaction: caller env values, paths, size cut', () => {
  const SECRET = 'sk-live-abcdef123456';

  it('a caller env VALUE is replaced by <env:NAME> in every string of the result (title, file, message, file message, ids)', async () => {
    const proj = await fakeProject({
      steps: [
        {
          exit: 1,
          report: fakeReport([
            {
              name: `test/with-${SECRET}.test.js`,
              status: 'failed',
              message: `file level ${SECRET} at __CWD__/test`,
              tests: [
                { ancestors: [`suite ${SECRET}`], title: `title ${SECRET}`, status: 'failed', message: `boom ${SECRET} in __CWD__/test/x.js` },
                { title: 'plain', status: 'passed' },
              ],
            },
          ]),
        },
      ],
    });
    const { run } = await runChecked(proj, { env: { API_KEY: SECRET }, maxReruns: 0 });
    const text = JSON.stringify(run);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('<env:API_KEY>');
    expect(text).toContain('<copy>'); // the copy path is replaced
    for (const s of allStrings(run)) expect(s).not.toContain(SECRET);
    const t = run.tests.find((x) => x.title.startsWith('title'));
    expect(t?.title).toBe('title <env:API_KEY>');
    expect(t?.attempts[0]?.message).toBe('boom <env:API_KEY> in <copy>/test/x.js');
    expect(t?.id).toBe('test/with-<env:API_KEY>.test.js::suite <env:API_KEY> title <env:API_KEY>');
    expect(run.files[0]?.message).toBe('file level <env:API_KEY> at <copy>/test');
  });

  it('the caller env value is redacted by VALUE, whatever the name; values under 4 characters are ignored (spec), 4 characters are redacted', async () => {
    const proj = await fakeProject({
      steps: [{ exit: 1, report: fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'abc abcd xyz9 xyz' }] }]) }],
    });
    const { run } = await runChecked(proj, { env: { SHORT: 'abc', FOUR: 'abcd', LONG: 'xyz9' }, maxReruns: 0 });
    const msg = run.tests[0]?.attempts[0]?.message ?? '';
    // 'abc' (3 chars) stays; 'abcd' and 'xyz9' (4 chars) are replaced; the word 'xyz' stays
    expect(msg).toBe('abc <env:FOUR> <env:LONG> xyz');
  });

  it('values of the allowlisted variables never appear (PATH, LANG, HOME): a test that prints its whole env leaks none of them', async () => {
    const proj = await fakeProject({
      steps: [{ exit: 1, report: fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 'prints env', status: 'failed', message: 'ENV=__ENV_JSON__' }] }]) }],
    });
    const uniqueLang = 'zz_ZZ.UNIQUE-LANG-VALUE';
    const { run } = await withParentEnv({ LANG: uniqueLang }, () => runChecked(proj, { maxReruns: 0 }));
    const text = JSON.stringify(run);
    expect(text, 'the message did contain the env (non-vacuous)').toContain('ENV=');
    const path = process.env['PATH'] ?? process.env['Path'] ?? '';
    expect(path.length).toBeGreaterThan(4);
    expect(text, 'PATH value in the result').not.toContain(JSON.stringify(path).slice(1, -1));
    expect(text, 'LANG value in the result').not.toContain('UNIQUE-LANG-VALUE');
  });

  it('a secret that sits right at the 2 KiB cut cannot survive as a cut piece (redact first, then cut)', async () => {
    const proj = await fakeProject({
      steps: [{ exit: 1, report: fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'x'.repeat(2040) + SECRET + ' tail' }] }]) }],
    });
    const { run } = await runChecked(proj, { env: { API_KEY: SECRET }, maxReruns: 0 });
    const msg = run.tests[0]?.attempts[0]?.message ?? '';
    expect(Buffer.byteLength(msg)).toBeLessThanOrEqual(2048);
    expect(msg).not.toContain('sk-liv');
    expect(msg).not.toContain('abcdef');
  });

  it('messages are cut at 2 KiB (E7) on tests, files and ids, never in the middle of a multi-byte character', async () => {
    const big = 'é'.repeat(5000); // 2 bytes each
    const proj = await fakeProject({
      steps: [{ exit: 1, report: fakeReport([{ name: 'test/a.test.js', status: 'failed', message: big, tests: [{ title: 't', status: 'failed', message: big }] }]) }],
    });
    const { run } = await runChecked(proj, { maxReruns: 0 });
    for (const m of [run.tests[0]?.attempts[0]?.message ?? '', run.files[0]?.message ?? '']) {
      expect(Buffer.byteLength(m)).toBeLessThanOrEqual(2048);
      expect(Buffer.byteLength(m)).toBeGreaterThan(2000);
      expect(m).not.toContain('�');
      expect(m).toMatch(/^é+$/);
    }
  });

  it('copy path -> <copy>, project path -> <project>', async () => {
    const proj = await fakeProject({
      steps: [{ exit: 1, report: fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'at __CWD__/src/x.js' }] }]) }],
    });
    const { run } = await runChecked(proj, { maxReruns: 0 });
    expect(run.tests[0]?.attempts[0]?.message).toBe('at <copy>/src/x.js');
    // the project path comes in through a caller env VALUE? no: through the message of a test that read the real path
    const proj2 = await fakeProject({
      steps: [{ exit: 1, report: fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'source was PROJECT_PATH_HERE/src' }] }]) }],
      files: {},
    });
    // rewrite the placeholder in the fake config with the real project path
    const fakeJson = join(proj2, 'fake.json');
    await (await import('node:fs/promises')).writeFile(fakeJson, (await readFile(fakeJson, 'utf8')).replace('PROJECT_PATH_HERE', proj2.replace(/\\/g, '\\\\')));
    const { run: run2 } = await runChecked(proj2, { maxReruns: 0 });
    expect(run2.tests[0]?.attempts[0]?.message).toBe('source was <project>/src');
  });

  it('run.reportMissing args: [exit code, stderr tail] with env value and paths redacted and at most 1 KiB', async () => {
    const proj = await fakeProject({ steps: [{ exit: 3, report: null, stderr: `crash ${SECRET} in __CWD__\n` + 'y'.repeat(5000) + ` END ${SECRET}` }] });
    const { run } = await runChecked(proj, { env: { API_KEY: SECRET } });
    const d = run.diagnostics.find((x) => x.code === 'run.reportMissing');
    expect(d).toBeDefined();
    expect(d?.severity).toBe('error');
    expect(d?.args[0]).toBe(3);
    const tail = String(d?.args[1]);
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(1024);
    expect(tail).toContain('END <env:API_KEY>');
    expect(JSON.stringify(run)).not.toContain(SECRET);
  });

  it('a vitest run with a failing test whose message contains a caller env value: all 3 attempts are redacted (real vitest)', async () => {
    const proj = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'test/leak.test.js': `import { expect, it } from 'vitest';\nit('shows the token', () => { expect(process.env.MY_TOKEN).toBe('not-the-token'); });\n`,
      },
    });
    const { run } = await runChecked(proj, { env: { MY_TOKEN: 'token-value-777xyz' } });
    expect(run.tests).toHaveLength(1);
    expect(run.tests[0]?.attempts).toHaveLength(3);
    const text = JSON.stringify(run);
    expect(text).not.toContain('token-value-777xyz');
    expect(run.tests[0]?.attempts[0]?.message).toContain('<env:MY_TOKEN>');
  });
});
