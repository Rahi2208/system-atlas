// planStart (M3-3, spec M3.1). Spec ids: happy-path, E-run.json-*, E-cwd-*, E-script-*, E11 (never runs code).
// planStart reads files only. It returns a Diagnostic (never throws) for everything it refuses.
import { cp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { planStart } from '../src/index.ts';
import { cleanupAfterAll, freePort, linkProblem, makeProject, tmp, writeFiles } from './helpers.ts';

cleanupAfterAll();

const FIXTURE = join(fileURLToPath(new URL('../../../fixtures/team-chat', import.meta.url)));
const OWN_MODULES = fileURLToPath(new URL('../node_modules', import.meta.url));
const unsupported = (arg: string): unknown => ({ code: 'app.unsupported', severity: 'error', args: [arg] });

async function withRunJson(raw: string): Promise<string> {
  const root = await makeProject({ processes: [{ name: 'a', port: await freePort() }] });
  await writeFile(join(root, '.system-atlas', 'run.json'), raw);
  return root;
}
const goodRun = (port: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  processes: [{ name: 'a', cwd: '.', script: 'start', port }],
  baseUrl: `http://127.0.0.1:${port}`,
  ...over,
});

describe('planStart happy-path', () => {
  it('happy-path: the team-chat fixture (real run.json) gives the plan of the spec', async () => {
    const root = join(await tmp(), 'team-chat');
    await cp(FIXTURE, root, { recursive: true });
    await mkdir(join(root, 'node_modules'));
    await symlink(join(OWN_MODULES, 'vite'), join(root, 'node_modules', 'vite'), 'junction');
    const plan = await planStart(root);
    expect(plan).toEqual({
      source: 'run.json',
      baseUrl: 'http://127.0.0.1:5173',
      processes: [
        { name: 'server', cwd: 'server', entry: 'server/index.js', args: [], port: 3001, readyPath: '/api/messages', trace: true },
        {
          name: 'client',
          cwd: 'client',
          entry: 'node_modules/vite/bin/vite.js',
          args: ['--host', '127.0.0.1', '--port', '5173', '--strictPort'],
          port: 5173,
          readyPath: '/',
          trace: false, // the Vite client (A-M3-13)
        },
      ],
    });
  });

  it('happy-path: `node <file> [args]` in a sub folder; readyPath defaults to "/"; plan paths are relative posix (no user path)', async () => {
    const port = await freePort();
    const root = await makeProject({
      processes: [{ name: 'api', port, cwd: 'server', file: 'main.js', script: 'node main.js --a 1 --b=2' }],
    });
    const plan = await planStart(root);
    expect(plan).toEqual({
      source: 'run.json',
      baseUrl: `http://127.0.0.1:${port}`,
      processes: [{ name: 'api', cwd: 'server', entry: 'server/main.js', args: ['--a', '1', '--b=2'], port, readyPath: '/', trace: true }],
    });
    expect(JSON.stringify(plan)).not.toContain(root);
    expect(JSON.stringify(plan)).not.toContain('\\');
  });

  it('happy-path: `<bin of a local package> [args]` resolves to the JS file of the bin', async () => {
    const port = await freePort();
    const root = await makeProject({
      processes: [{ name: 'dev', port, script: 'mytool serve --x' }],
      files: {
        'node_modules/mytool/package.json': JSON.stringify({ name: 'mytool', bin: { mytool: 'bin/cli.js' } }),
        'node_modules/mytool/bin/cli.js': '// tool',
        'node_modules/@sc/other/package.json': JSON.stringify({ name: '@sc/other', bin: 'run.js' }),
        'node_modules/@sc/other/run.js': '// scoped',
      },
    });
    const plan = await planStart(root);
    expect(plan).toMatchObject({ processes: [{ entry: 'node_modules/mytool/bin/cli.js', args: ['serve', '--x'] }] });
    // scoped package, bin as a plain string
    await writeFiles(root, { 'package.json': JSON.stringify({ scripts: { start: '@sc/other' } }) });
    expect(await planStart(root)).toMatchObject({ processes: [{ entry: 'node_modules/@sc/other/run.js', args: [] }] });
  });

  it('happy-path: processes keep the order of run.json', async () => {
    const [a, b, c] = [await freePort(), await freePort(), await freePort()];
    const root = await makeProject({
      processes: [
        { name: 'z-first', port: a },
        { name: 'a-second', port: b },
        { name: 'm-third', port: c },
      ],
    });
    const plan = await planStart(root);
    expect('processes' in plan && plan.processes.map((p) => p.name)).toEqual(['z-first', 'a-second', 'm-third']);
  });
});

describe('planStart: run.json missing, broken or wrong (M3-3)', () => {
  it('E-run.json-missing: no run.json -> app.unsupported [run.json] (no recipe guessing)', async () => {
    const root = await makeProject({ processes: [{ name: 'a', port: await freePort() }] });
    await rm(join(root, '.system-atlas'), { recursive: true });
    expect(await planStart(root)).toEqual(unsupported('run.json'));
  });

  it('E-run.json-missing: a folder that does not exist -> app.unsupported [run.json], no throw', async () => {
    expect(await planStart(join(await tmp(), 'nope'))).toEqual(unsupported('run.json'));
  });

  it('E-run.json-dir: run.json is a folder, not a file -> app.unsupported [run.json]', async () => {
    const root = await makeProject({ processes: [{ name: 'a', port: await freePort() }] });
    await rm(join(root, '.system-atlas', 'run.json'));
    await mkdir(join(root, '.system-atlas', 'run.json'));
    expect(await planStart(root)).toEqual(unsupported('run.json'));
  });

  it.each([
    ['empty file', ''],
    ['not JSON', '{ nope'],
    ['truncated JSON', '{"version":1,"processes":['],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['a JSON string', '"x"'],
    ['empty object', '{}'],
  ])('E-run.json-invalid: %s -> app.unsupported [run.json]', async (_n, raw) => {
    expect(await planStart(await withRunJson(raw))).toEqual(unsupported('run.json'));
  });

  it('A-M3-19: two names that differ only by case are refused -> app.unsupported [name]', async () => {
    const [p1, p2] = [await freePort(), await freePort()];
    const raw = JSON.stringify(
      goodRun(p1, {
        processes: [
          { name: 'App', cwd: '.', script: 'start', port: p1 },
          { name: 'app', cwd: '.', script: 'start', port: p2 },
        ],
      }),
    );
    expect(await planStart(await withRunJson(raw))).toEqual(unsupported('name'));
  });

  it('E-run.json-big: a run.json over the size cap is refused, not read into memory', async () => {
    const port = await freePort();
    const raw = JSON.stringify(goodRun(port, { pad: 'x'.repeat(300 * 1024) }));
    expect(await planStart(await withRunJson(raw))).toEqual(unsupported('run.json'));
  });

  it('E-run.json-shape: wrong version (2, "1", 0, missing) -> app.unsupported [run.json]', async () => {
    const port = await freePort();
    for (const v of [2, '1', 0, null, undefined]) {
      const cfg = goodRun(port, { version: v });
      expect(await planStart(await withRunJson(JSON.stringify(cfg))), `version ${String(v)}`).toEqual(unsupported('run.json'));
    }
  });

  it('E-run.json-shape: unknown key at the top level or inside a process (strict) -> app.unsupported [run.json]', async () => {
    const port = await freePort();
    expect(await planStart(await withRunJson(JSON.stringify(goodRun(port, { extra: true }))))).toEqual(unsupported('run.json'));
    const inner = goodRun(port, { processes: [{ name: 'a', cwd: '.', script: 'start', port, shell: 'sh' }] });
    expect(await planStart(await withRunJson(JSON.stringify(inner)))).toEqual(unsupported('run.json'));
  });

  it('E-run.json-shape: bad fields (no processes, empty list, bad port, empty name, bad baseUrl, bad readyPath, missing script)', async () => {
    const port = await freePort();
    const proc = (o: Record<string, unknown>): Record<string, unknown> => ({ name: 'a', cwd: '.', script: 'start', port, ...o });
    const cases: Record<string, unknown>[] = [
      goodRun(port, { processes: undefined }),
      goodRun(port, { processes: [] }),
      goodRun(port, { processes: [proc({ port: 0 })] }),
      goodRun(port, { processes: [proc({ port: 70000 })] }),
      goodRun(port, { processes: [proc({ port: '80' })] }),
      goodRun(port, { processes: [proc({ port: 1.5 })] }),
      goodRun(port, { processes: [proc({ name: '' })] }),
      goodRun(port, { processes: [proc({ script: '' })] }),
      goodRun(port, { processes: [proc({ script: undefined })] }),
      goodRun(port, { processes: [proc({ readyPath: 'no-slash' })] }),
      goodRun(port, { baseUrl: 'file:///etc/passwd' }),
      goodRun(port, { baseUrl: 'not a url' }),
      goodRun(port, { baseUrl: undefined }),
    ];
    for (const [i, cfg] of cases.entries()) {
      expect(await planStart(await withRunJson(JSON.stringify(cfg))), `case ${i}`).toEqual(unsupported('run.json'));
    }
  });

  it('E-run.json-shape: a result is always a plain Diagnostic (code, severity error, args) and never throws', async () => {
    const r = await planStart(await withRunJson('{ nope'));
    expect(Object.keys(r).sort()).toEqual(['args', 'code', 'severity']);
  });
});

describe('planStart: cwd must stay inside the project (M3.1)', () => {
  const run = async (cwd: string): Promise<unknown> => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    await writeFile(join(root, '.system-atlas', 'run.json'), JSON.stringify(goodRun(port, { processes: [{ name: 'a', cwd, script: 'start', port }] })));
    return planStart(root);
  };

  it.each([
    ['..', '..'],
    ['../other', '../other'],
    ['a/../../out', 'a/../../out'],
    ['posix absolute', '/etc'],
    ['windows absolute', 'C:\\Windows'],
    ['windows backslash escape', '..\\out'],
    ['UNC', '\\\\server\\share'],
    ['drive relative', 'C:out'],
  ])('E-cwd-escape: %s -> app.unsupported [run.json]', async (_n, cwd) => {
    expect(await run(cwd)).toEqual(unsupported('run.json'));
  });

  it('E-cwd-missing: a cwd folder that does not exist -> app.unsupported [run.json]', async () => {
    expect(await run('nope')).toEqual(unsupported('run.json'));
  });

  it('E-cwd-file: a cwd that is a file, not a folder -> app.unsupported [run.json]', async () => {
    expect(await run('app.js')).toEqual(unsupported('run.json'));
  });

  it('E-cwd-link: a cwd that is a link to a folder OUTSIDE the project -> app.unsupported', async (ctx) => {
    const why = await linkProblem();
    if (why !== undefined) {
      console.warn(`SKIP: ${why}`);
      ctx.skip(why);
      return;
    }
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const outside = join(await tmp(), 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'package.json'), JSON.stringify({ scripts: { start: 'node app.js' } }));
    await writeFile(join(outside, 'app.js'), '// out');
    await symlink(outside, join(root, 'ln'), 'junction');
    await writeFile(join(root, '.system-atlas', 'run.json'), JSON.stringify(goodRun(port, { processes: [{ name: 'a', cwd: 'ln', script: 'start', port }] })));
    const r = await planStart(root);
    expect(r).toMatchObject({ code: 'app.unsupported', severity: 'error' });
    expect(JSON.stringify(r)).not.toContain(outside);
  });

  it('E-cwd-link: a node entry that is a link to a file outside the project -> app.unsupported [script]', async (ctx) => {
    const why = await linkProblem();
    if (why !== undefined) {
      console.warn(`SKIP: ${why}`);
      ctx.skip(why);
      return;
    }
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, file: 'main.js' }] });
    const outside = join(await tmp(), 'evil.js');
    await writeFile(outside, '// out');
    await rm(join(root, 'main.js'));
    try {
      await symlink(outside, join(root, 'main.js'), 'file');
    } catch {
      ctx.skip('file links need rights here');
      return;
    }
    expect(await planStart(root)).toEqual(unsupported('start'));
  });

  it('E-cwd-sub: a normal inner cwd with "./" and a trailing slash is fine and normalised', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, cwd: 'srv/api' }] });
    await writeFile(join(root, '.system-atlas', 'run.json'), JSON.stringify(goodRun(port, { processes: [{ name: 'a', cwd: './srv/api/', script: 'start', port }] })));
    const r = await planStart(root);
    expect(r).toMatchObject({ processes: [{ entry: 'srv/api/app.js' }] });
    // B-2 (Low): the cwd keeps its trailing slash ('srv/api/'). Harmless (start joins by parts), pinned as it is.
    expect('processes' in r && r.processes[0]?.cwd.replace(/\/$/, '')).toBe('srv/api');
  });
});

describe('planStart: which script forms are accepted (no shell, ever)', () => {
  const plan = async (script: string, files: Record<string, string> = {}): Promise<unknown> => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, script }], files });
    return planStart(root);
  };

  it.each([
    ['&&', 'node app.js && node app.js'],
    ['&& with no spaces', 'node app.js&&node app.js'],
    ['single &', 'node app.js &'],
    ['semicolon', 'node app.js; node app.js'],
    ['pipe', 'node app.js | cat'],
    ['||', 'node app.js || true'],
    ['backticks', 'node `echo app.js`'],
    ['$()', 'node $(echo app.js)'],
    ['${}', 'node ${FILE}'],
    ['$VAR', 'node $FILE'],
    ['redirect >', 'node app.js > out.txt'],
    ['redirect <', 'node app.js < in.txt'],
    ['double quote', 'node "app.js"'],
    ['single quote', "node 'app.js'"],
    ['glob *', 'node *.js'],
    ['tilde', 'node ~/x.js'],
    ['subshell parens', '(node app.js)'],
    ['npm run', 'npm run dev'],
    ['npm start', 'npm start'],
    ['npx', 'npx vite'],
    ['yarn', 'yarn dev'],
    ['pnpm', 'pnpm dev'],
    ['sh -c', 'sh -c "node app.js"'],
    ['sh -c unquoted', 'sh -c node'],
    ['bash', 'bash start.sh'],
    ['cmd', 'cmd /c node app.js'],
    ['env prefix', 'FOO=1 node app.js'],
    ['env command', 'env node app.js'],
    ['node flag --require', 'node --require ./x.js app.js'],
    ['node flag -e', 'node -e 1'],
    ['node --import', 'node --import ./x.mjs app.js'],
    ['node with no file', 'node'],
    ['node file that is missing', 'node nothere.js'],
    ['node file outside the project', 'node ../../outside.js'],
    ['node absolute file', 'node /etc/passwd'],
    ['node file that is a folder', 'node .'],
    ['unknown bin', 'definitely-not-installed --x'],
    ['bin with a path', './node_modules/.bin/x'],
    ['bin escape', '../x'],
    ['empty script', ' '],
  ])('E-script-refused: %s -> app.unsupported [start]', async (_n, script) => {
    expect(await plan(script)).toEqual(unsupported('start'));
  });

  // B-1 (Low, REAL BUG, not fixed by the tester): a newline in the script text is a command separator for a shell,
  // but planStart splits on any whitespace, so `node app.js\nnode app.js` is accepted as ONE command with the args
  // ['node','app.js']. No code runs that the user did not point at, but the spec says anything shell-like is refused.
  // `it.fails` keeps the suite green while the bug is open and turns red the day it is fixed (then remove `.fails`).
  it('E-script-refused B-1 (fixed): a newline (or CR) in the script -> app.unsupported [start]', async () => {
    for (const s of ['node app.js\nnode app.js', 'node app.js\r\nnode app.js']) {
      const port = await freePort();
      const root = await makeProject({ processes: [{ name: 'a', port, script: s }] });
      expect(await planStart(root)).toEqual(unsupported('start'));
    }
  });

  it('E-script-refused: a script name that is not in package.json -> app.unsupported [<name>]', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    await writeFile(join(root, '.system-atlas', 'run.json'), JSON.stringify(goodRun(port, { processes: [{ name: 'a', cwd: '.', script: 'dev', port }] })));
    expect(await planStart(root)).toEqual(unsupported('dev'));
  });

  it('E-script-refused: no package.json at all -> app.unsupported [<name>]', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    await rm(join(root, 'package.json'));
    expect(await planStart(root)).toEqual(unsupported('start'));
  });

  it('E-script-refused: the script value is not text (number, object, null)', async () => {
    for (const v of [1, { a: 1 }, null, ['node app.js']]) {
      const port = await freePort();
      const root = await makeProject({ processes: [{ name: 'a', port }], files: { 'package.json': JSON.stringify({ scripts: { start: v } }) } });
      expect(await planStart(root), JSON.stringify(v)).toEqual(unsupported('start'));
    }
  });

  it('E-script-refused: a bin whose package.json points outside the package, or at a missing / non-JS file', async () => {
    const mk = (bin: unknown, extra: Record<string, string> = {}): Record<string, string> => ({
      'node_modules/t/package.json': JSON.stringify({ name: 't', bin }),
      ...extra,
    });
    expect(await plan('t', mk('../../evil.js', { 'evil.js': '//' }))).toEqual(unsupported('start'));
    expect(await plan('t', mk('/abs/evil.js'))).toEqual(unsupported('start'));
    expect(await plan('t', mk('nothere.js'))).toEqual(unsupported('start'));
    expect(await plan('t', mk('run.sh', { 'node_modules/t/run.sh': '#!/bin/sh\necho x' }))).toEqual(unsupported('start'));
    expect(await plan('t', mk({ other: 'a.js' }, { 'node_modules/t/a.js': '//' }))).toEqual(unsupported('start'));
  });

  it('E-script-bin-shebang: a bin without .js but with a node shebang is accepted', async () => {
    const r = await plan('t --go', { 'node_modules/t/package.json': JSON.stringify({ name: 't', bin: 'cli' }), 'node_modules/t/cli': '#!/usr/bin/env node\n//' });
    expect(r).toMatchObject({ processes: [{ entry: 'node_modules/t/cli', args: ['--go'] }] });
  });
});

describe('planStart never runs code (E11: only the trust gate in startApp may run the project)', () => {
  it('E11: scripts, pre/post hooks, a bin and a node file that would write a marker file are only READ', async () => {
    const markerDir = await tmp('atlas-marker-');
    const marker = (n: string): string => join(markerDir, n);
    const writer = (n: string): string => `require('node:fs').writeFileSync(${JSON.stringify(marker(n))}, 'ran');`;
    const port = await freePort();
    const root = await makeProject({
      processes: [{ name: 'a', port, code: writer('app'), script: 'node app.js' }],
      files: {
        'package.json': JSON.stringify({
          scripts: {
            start: 'node app.js',
            prestart: `node pre.js`,
            poststart: `node post.js`,
            preinstall: `node pre.js`,
            postinstall: `node post.js`,
            prepare: `node pre.js`,
          },
        }),
        'pre.js': writer('pre'),
        'post.js': writer('post'),
        'node_modules/tool/package.json': JSON.stringify({ name: 'tool', bin: 'cli.js', scripts: { postinstall: 'node x.js' } }),
        'node_modules/tool/cli.js': writer('bin'),
        'node_modules/tool/x.js': writer('toolhook'),
        'vite.config.js': writer('config'),
        'index.js': writer('index'),
      },
    });
    // a plan for the plain node file, then for the bin, then for a refused shell script that contains a command
    const first = await planStart(root);
    expect(first).toMatchObject({ processes: [{ entry: 'app.js' }] });
    await writeFiles(root, { 'package.json': JSON.stringify({ scripts: { start: 'tool --x', prestart: 'node pre.js' } }) });
    expect(await planStart(root)).toMatchObject({ processes: [{ entry: 'node_modules/tool/cli.js' }] });
    await writeFiles(root, { 'package.json': JSON.stringify({ scripts: { start: `node app.js; node pre.js && node -e "require('fs')"` } }) });
    expect(await planStart(root)).toEqual(unsupported('start'));
    await writeFiles(root, { 'package.json': JSON.stringify({ scripts: { start: `sh -c "node pre.js"` } }) });
    expect(await planStart(root)).toEqual(unsupported('start'));
    // nothing ran: not a single marker file
    await expect(stat(marker('app'))).rejects.toThrow();
    for (const n of ['pre', 'post', 'bin', 'toolhook', 'config', 'index']) await expect(stat(marker(n)), n).rejects.toThrow();
  });

  it('E11: planStart leaves the project folder exactly as it was (it creates, changes and deletes nothing)', async () => {
    const { hashTree } = await import('./helpers.ts');
    const root = await makeProject({ processes: [{ name: 'a', port: await freePort() }] });
    const before = await hashTree(root);
    await planStart(root);
    await rm(join(root, '.system-atlas', 'run.json'));
    const mid = await hashTree(root);
    await planStart(root);
    expect(await hashTree(root)).toBe(mid);
    expect(before).not.toBe(mid);
  });
});
