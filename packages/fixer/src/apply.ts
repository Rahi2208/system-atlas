import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AtlasError } from '@system-atlas/schema';
import type { AtlasErrorCode } from '@system-atlas/schema';
import { isHex40, parseId, runGitGuarded } from './git.ts';
import type { GitDeps, GitResult } from './git.ts';
import { MAX_TARGET_BYTES, checkTarget } from './paths.ts';

// Apply (M4.4, D-F2 A): a commit on a NEW local branch `atlas/fix-N`, made with git PLUMBING only. The working tree, the real index, HEAD,
// the config and the hooks are never touched: the new blob is written with `hash-object -w --no-filters`, the tree is built in a TEMPORARY
// index file (GIT_INDEX_FILE, deleted in finally), `commit-tree` makes the commit and `update-ref` creates the branch (create-only: the old
// value is 40 zeros). Every refusal is a code; git's own text is never shown.

export interface ApplyOptions {
  rootAbs: string;
  /** the finding's file, relative posix; validated again here (F1) */
  file: string;
  newText: string;
  /** sha256 (hex) of the bytes that were verified */
  baseSha256: string;
  candidateId: string;
  ruleId: string;
}
export interface ApplyResult {
  branch: string;
  commit: string;
  identity: 'user' | 'fallback';
}

const FALLBACK_NAME = 'System Atlas';
const FALLBACK_EMAIL = 'system-atlas@localhost.invalid';
const ZERO_ID = '0'.repeat(40);
const MAX_BRANCH_N = 50;
const ID_WORD = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BLOB_CAP = MAX_TARGET_BYTES + 4096; // a blob read may be a little bigger than the 1 MB output cap of the other calls

const fail = (code: AtlasErrorCode, args: (string | number)[] = []): AtlasError => new AtlasError(code, 'apply refused', args);

// E210: Apply requests are served one at a time, so two clicks never race on the branch number
let queue: Promise<unknown> = Promise.resolve();

export function applyAttempt(opts: ApplyOptions, deps: GitDeps = {}): Promise<ApplyResult> {
  const run = queue.then(
    () => doApply(opts, deps),
    () => doApply(opts, deps),
  );
  queue = run.catch(() => undefined);
  return run;
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const toLf = (s: string): string => s.replace(/\r\n/g, '\n');
/** text that goes into a commit message: no control character and no bidi mark */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
const plain = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, '?');

function eolKinds(text: string): { crlf: number; lf: number } {
  let crlf = 0;
  let lf = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return { crlf, lf };
}

interface TreeEntry {
  mode: string;
  sha: string;
}
function parseTree(out: Buffer): Map<string, TreeEntry> {
  const map = new Map<string, TreeEntry>();
  for (const rec of out.toString('utf8').split('\0')) {
    if (rec === '') continue;
    const m = rec.match(/^(\d{6}) [a-z]+ ([0-9a-f]{40})\t([\s\S]*)$/);
    if (!m) throw fail('apply.git');
    map.set(m[3]!, { mode: m[1]!, sha: m[2]! });
  }
  return map;
}

interface RefInfo {
  name: string; // refs/heads/...
  tree: string;
  parents: string;
}
function parseRefs(out: Buffer): RefInfo[] {
  const refs: RefInfo[] = [];
  for (const line of out.toString('utf8').split('\n')) {
    if (line === '') continue;
    const m = line.match(/^(refs\/heads\/\S+) [0-9a-f]{40} ([0-9a-f]{40})? ?([0-9a-f ]*)$/);
    if (!m) throw fail('apply.git');
    refs.push({ name: m[1]!, tree: m[2] ?? '', parents: m[3] ?? '' });
  }
  return refs;
}

async function doApply(opts: ApplyOptions, deps: GitDeps): Promise<ApplyResult> {
  try {
    return await applyInner(opts, deps);
  } catch (e) {
    if (e instanceof AtlasError) throw e;
    throw fail('apply.git'); // never the text of an unexpected error
  }
}

async function applyInner(opts: ApplyOptions, deps: GitDeps): Promise<ApplyResult> {
  const { rootAbs, file, newText, baseSha256, candidateId, ruleId } = opts;
  if (typeof newText !== 'string' || typeof baseSha256 !== 'string' || typeof rootAbs !== 'string') throw fail('apply.special');
  if (!ID_WORD.test(String(candidateId)) || !ID_WORD.test(String(ruleId))) throw fail('apply.special');

  // F1 again, on the disk
  let abs: string;
  try {
    abs = (await checkTarget(rootAbs, file)).abs;
  } catch (e) {
    if (e instanceof AtlasError && e.code.startsWith('folder.')) throw fail('apply.noGit');
    throw e instanceof AtlasError ? fail('apply.special') : e;
  }
  const newBytesRaw = Buffer.from(newText, 'utf8');
  if (newBytesRaw.length > MAX_TARGET_BYTES + 4096) throw fail('apply.special');

  const git = (args: string[], extra: { input?: Buffer; env?: Record<string, string>; maxBytes?: number } = {}): Promise<GitResult> =>
    runGitGuarded(
      {
        cwd: rootAbs,
        args,
        ...(extra.input ? { input: extra.input } : {}),
        ...(extra.env ? { extraEnv: extra.env } : {}),
        ...(extra.maxBytes ? { maxBytes: extra.maxBytes } : {}),
      },
      deps,
    );
  const need = (r: GitResult): Buffer => {
    if (!r.ok) throw fail('apply.git');
    return r.out;
  };

  // is this a work tree, where is the folder inside it
  const top = await git(['rev-parse', '--show-toplevel']);
  if (!top.ok) throw fail(top.reason === 'hooks' ? 'apply.git' : 'apply.noGit'); // 'hooks': the hook list could not be read (u10)
  const prefixOut = need(await git(['rev-parse', '--show-prefix'])).toString('utf8');
  const prefix = prefixOut.replace(/\n$/, '');
  if (prefix !== '' && !prefix.endsWith('/')) throw fail('apply.git');
  const full = prefix + file;
  if (full.startsWith(':')) throw fail('apply.special'); // would be read as pathspec magic

  const headRes = await git(['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  if (!headRes.ok && headRes.reason === 'exit') throw fail('apply.noCommit');
  const head = parseId(need(headRes));
  if (head === null) throw fail('apply.git');

  // the file must be a plain tracked file in HEAD, and no folder above it a link or a submodule (F-23)
  const parts = full.split('/');
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i++) ancestors.push(parts.slice(0, i).join('/'));
  const tree = parseTree(need(await git(['ls-tree', '-z', '--full-tree', head, '--', ...ancestors, full])));
  for (const a of ancestors) {
    const e = tree.get(a);
    if (e && e.mode !== '040000') throw fail('apply.special');
  }
  const entry = tree.get(full);
  if (!entry) throw fail('apply.untracked');
  if (entry.mode !== '100644' && entry.mode !== '100755') throw fail('apply.special');
  if (!isHex40(entry.sha)) throw fail('apply.git');

  // the working file is what was verified (F-21: before dirty), in one EOL style, and equals HEAD after EOL normalisation
  const working = await readFile(abs);
  if (sha256(working) !== baseSha256) throw fail('apply.stale');
  const workingText = working.toString('latin1');
  const w = eolKinds(workingText);
  if (w.crlf > 0 && w.lf > 0) throw fail('apply.mixedEol');
  const blob = need(await git(['cat-file', 'blob', entry.sha], { maxBytes: BLOB_CAP }));
  const blobText = blob.toString('latin1');
  const b = eolKinds(blobText);
  if (b.crlf > 0 && b.lf > 0) throw fail('apply.mixedEol');
  if (toLf(workingText) !== toLf(blobText)) throw fail('apply.dirty');

  // the branch names that are taken, and a first look at whether this very change is already there
  const refs = parseRefs(need(await git(['for-each-ref', '--format=%(refname) %(objectname) %(tree) %(parent)', 'refs/heads/atlas'])));
  if (refs.some((r) => r.name === 'refs/heads/atlas')) throw fail('apply.branchConflict');
  const taken = new Set(refs.map((r) => r.name));
  const free: number[] = [];
  for (let n = 1; n <= MAX_BRANCH_N; n++) {
    const name = `refs/heads/atlas/fix-${n}`;
    if (!taken.has(name) && !refs.some((r) => r.name.startsWith(`${name}/`))) free.push(n);
  }
  if (free.length === 0) throw fail('apply.branchConflict');

  // the new blob in the EOL style of the blob in HEAD
  const lfText = toLf(newText);
  const newBytes = Buffer.from(b.crlf > 0 ? lfText.replace(/\n/g, '\r\n') : lfText, 'utf8');

  // who signs: the user's own identity if BOTH name and email are set, else the fixed fallback
  const cfg = async (key: string): Promise<string> => {
    const r = await git(['config', '--get', key]);
    if (!r.ok && r.reason === 'hooks') throw fail('apply.git');
    return r.ok ? r.out.toString('utf8').trim() : '';
  };
  const identity: 'user' | 'fallback' = (await cfg('user.name')) !== '' && (await cfg('user.email')) !== '' ? 'user' : 'fallback';
  const idEnv: Record<string, string> =
    identity === 'fallback'
      ? {
          GIT_AUTHOR_NAME: FALLBACK_NAME,
          GIT_AUTHOR_EMAIL: FALLBACK_EMAIL,
          GIT_COMMITTER_NAME: FALLBACK_NAME,
          GIT_COMMITTER_EMAIL: FALLBACK_EMAIL,
        }
      : {};

  const blobId = parseId(need(await git(['hash-object', '-w', '--no-filters', '--stdin'], { input: newBytes })));
  if (blobId === null) throw fail('apply.git');

  const dir = await mkdtemp(join(tmpdir(), 'atlas-idx-'));
  try {
    const idx = { GIT_INDEX_FILE: join(dir, 'index') };
    need(await git(['read-tree', 'HEAD'], { env: idx }));
    need(await git(['update-index', '--add', '--cacheinfo', `${entry.mode},${blobId},${full}`], { env: idx }));
    const newTree = parseId(need(await git(['write-tree'], { env: idx })));
    if (newTree === null) throw fail('apply.git');

    // F-22: the same change on the same HEAD already has its branch
    for (const r of refs) {
      if (/^refs\/heads\/atlas\/fix-[1-9][0-9]*$/.test(r.name) && r.tree === newTree && r.parents === head)
        throw fail('apply.done', [r.name.slice('refs/heads/'.length)]);
    }
    if (parseId(need(await git(['rev-parse', '--verify', 'HEAD^{commit}']))) !== head) throw fail('apply.git'); // HEAD moved under us

    const message = `System Atlas fix\n\nRule: ${ruleId}\nCandidate: ${candidateId}\nFile: ${plain(full)}\n`;
    const commit = parseId(need(await git(['commit-tree', newTree, '-p', head, '-m', message], { env: idEnv })));
    if (commit === null) throw fail('apply.git');

    for (const n of free) {
      const created = await git(['update-ref', `refs/heads/atlas/fix-${n}`, commit, ZERO_ID], { env: idEnv });
      if (created.ok) return { branch: `atlas/fix-${n}`, commit, identity };
      if (created.reason === 'hooks') throw fail('apply.git');
    }
    throw fail('apply.branchConflict');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
