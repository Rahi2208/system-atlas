// u11-m44b-fixes B3 (A-M4.4-29, spec 12.4 AC5). With `core.splitIndex=true` git writes `.git/sharedindex.<sha>` even when the index is a temp file
// (GIT_INDEX_FILE). F3 allows only objects + ONE ref + its reflog to be written under `.git`; so every fixer git call must carry `core.splitIndex=false`.
// The listing is paths only (recursive), before and after Apply; the only difference allowed is objects, refs/heads/atlas/fix-1, logs/refs/heads/atlas/fix-1
// (and their new parent folders).
import { readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyAttempt } from '../src/apply.ts';
import { GIT_OVERRIDES } from '../src/git.ts';
import { HAS_GIT, applyOpts, makeRepo, useCleanGitEnv, windowsTimeouts } from './helpers.ts';
import type { Repo } from './helpers.ts';

const env = useCleanGitEnv();
const SKIP = !HAS_GIT;
windowsTimeouts();

/** every path under `dir` (files and folders), relative, sorted; no content */
async function paths(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
    const r = rel === '' ? e.name : `${rel}/${e.name}`;
    out.push(r);
    if (e.isDirectory()) out.push(...(await paths(dir, r)));
  }
  return out.sort();
}
const ALLOWED = (p: string): boolean =>
  p === 'objects' ||
  p.startsWith('objects/') ||
  p === 'refs/heads/atlas' ||
  p === 'refs/heads/atlas/fix-1' ||
  p === 'logs' ||
  p === 'logs/refs' ||
  p === 'logs/refs/heads' ||
  p === 'logs/refs/heads/atlas' ||
  p === 'logs/refs/heads/atlas/fix-1';

async function applyAndCompare(r: Repo): Promise<void> {
  const gitDir = join(r.repo, '.git');
  const before = await paths(gitDir);
  const res = await applyAttempt(applyOpts(r) as never);
  expect(res.branch).toBe('atlas/fix-1');
  const after = await paths(gitDir);
  expect(before.filter((p) => !after.includes(p)), 'a path under .git disappeared').toEqual([]);
  const added = after.filter((p) => !before.includes(p));
  expect(added.filter((p) => !ALLOWED(p)), 'Apply wrote outside objects / the one ref / its reflog').toEqual([]);
  expect(added.filter((p) => p.startsWith('sharedindex.'))).toEqual([]);
}

/** make the repo's own index a split one, as a user with `core.splitIndex=true` would have */
function splitRepo(r: Repo): void {
  r.g('config', 'core.splitIndex', 'true');
  r.g('update-index', '--split-index');
}

describe.skipIf(SKIP)('B3 F3: core.splitIndex never makes Apply write sharedindex.* into .git', () => {
  it('the override list switches core.splitIndex off on every call', () => {
    expect(GIT_OVERRIDES).toContain('core.splitIndex=false');
  });

  it('core.splitIndex=true in the repo config', async () => {
    const r = await makeRepo();
    splitRepo(r);
    await applyAndCompare(r);
  });

  it('core.splitIndex=true + index.version=4', async () => {
    const r = await makeRepo();
    r.g('config', 'index.version', '4');
    splitRepo(r);
    await applyAndCompare(r);
  });

  it('core.splitIndex=true + splitIndex.sharedIndexExpire=now', async () => {
    const r = await makeRepo();
    r.g('config', 'splitIndex.sharedIndexExpire', 'now');
    splitRepo(r);
    await applyAndCompare(r);
  });

  it('core.splitIndex=true only in the GLOBAL config (HOME)', async () => {
    const r = await makeRepo();
    const rc = join(env.box().home, '.gitconfig');
    await writeFile(rc, '[core]\n\tsplitIndex = true\n[index]\n\tversion = 4\n');
    try {
      await applyAndCompare(r);
    } finally {
      await rm(rc, { force: true });
    }
  });
});
