import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { SCHEMA_VERSION } from '@system-atlas/schema';
import { FACTS_FORMAT_REVISION } from './facts.ts';
import type { FileFacts } from './facts.ts';
import { readLimited } from './safe-read.ts';
import { ANALYZER_VERSION } from './version.ts';

// Per-file cache. Key = SHA-256 of file content + ANALYZER_VERSION + SCHEMA_VERSION.
// This is the ONLY place the analyzer writes to. Writes are best effort and atomic (tmp file, then rename).

const MAX_CACHE_FILE_BYTES = 32 * 1024 * 1024;

export function cacheKey(content: Buffer): string {
  return createHash('sha256')
    .update(content)
    .update(`\0${ANALYZER_VERSION}\0${SCHEMA_VERSION}`)
    .digest('hex');
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isArr = <T>(v: unknown, ok: (x: unknown) => x is T): v is T[] => Array.isArray(v) && v.every(ok);
const isStrOrNull = (v: unknown): v is string | null => v === null || isStr(v);

function isSql(v: unknown): boolean {
  return (
    isObj(v) && (v['verb'] === 'SELECT' || v['verb'] === 'INSERT' || v['verb'] === 'UPDATE' || v['verb'] === 'DELETE') && isStr(v['table'])
  );
}
function isRequest(v: unknown): boolean {
  if (!isObj(v) || !isStrOrNull(v['method']) || !isStrOrNull(v['url']) || !isInt(v['line'])) return false;
  return (
    v['kind'] === 'network' ||
    (v['kind'] === 'axios-candidate' &&
      isStr(v['receiver']) &&
      (v['namespace'] === undefined || isStr(v['namespace'])) &&
      typeof v['absolute'] === 'boolean')
  );
}
function isFn(v: unknown): boolean {
  return (
    isObj(v) &&
    (v['kind'] === 'top-level' || v['kind'] === 'object-literal-method' || v['kind'] === 'commonjs-member') &&
    isInt(v['line']) &&
    typeof v['component'] === 'boolean' &&
    isArr(v['renders'], isStr) &&
    isArr(v['calls'], isStr) &&
    Array.isArray(v['requests']) &&
    v['requests'].every(isRequest) &&
    typeof v['parsesJson'] === 'boolean' &&
    isArr(v['statuses'], isInt) &&
    Array.isArray(v['sql']) &&
    v['sql'].every(isSql)
  );
}
function isMountTarget(v: unknown): boolean {
  if (!isObj(v)) return false;
  switch (v['kind']) {
    case 'ident':
      return isStr(v['name']);
    case 'member':
      return isStr(v['obj']) && isStr(v['name']);
    case 'require':
      return isStr(v['source']);
    case 'call':
      return true;
    default:
      return false;
  }
}
function isHandler(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (v['kind'] === 'inline') {
    return isArr(v['statuses'], isInt) && Array.isArray(v['sql']) && v['sql'].every(isSql);
  }
  if (v['kind'] === 'ref') {
    return isStr(v['name']) && (v['obj'] === undefined || isStr(v['obj']));
  }
  return false;
}
const isNamedLine = (v: unknown): boolean => isObj(v) && isStr(v['name']) && isInt(v['line']);

// Strict: every field of FileFacts is checked. Anything else is treated as a cache miss.
export function isFileFacts(v: unknown): v is FileFacts {
  if (!isObj(v)) return false;
  const failed = v['failed'];
  if (failed !== undefined && !(isObj(failed) && isInt(failed['line']) && isInt(failed['code']))) return false;
  const exportsOk = isObj(v['exports']) && Object.values(v['exports']).every(isStr);
  const fnsOk = isObj(v['fns']) && Object.values(v['fns']).every(isFn);
  return (
    v['formatRevision'] === FACTS_FORMAT_REVISION &&
    exportsOk &&
    (v['esmDefault'] === undefined || isStrOrNull(v['esmDefault'])) &&
    (v['commonJsDefault'] === undefined || isStr(v['commonJsDefault'])) &&
    isObj(v['commonJsMembers']) &&
    Object.values(v['commonJsMembers']).every(isStrOrNull) &&
    fnsOk &&
    isObj(v['axiosInstances']) &&
    Object.values(v['axiosInstances']).every(isStrOrNull) &&
    typeof v['importsAxios'] === 'boolean' &&
    Array.isArray(v['imports']) &&
    v['imports'].every(
      (i) =>
        isObj(i) && isStr(i['local']) && isStr(i['source']) && isStr(i['imported']) &&
        (i['requireKind'] === undefined ||
          i['requireKind'] === 'member' ||
          (i['requireKind'] === 'bare' && i['imported'] === 'default')),
    ) &&
    Array.isArray(v['apps']) &&
    v['apps'].every(isNamedLine) &&
    Array.isArray(v['routers']) &&
    v['routers'].every(isNamedLine) &&
    Array.isArray(v['mounts']) &&
    v['mounts'].every(
      (m) => isObj(m) && isStr(m['owner']) && isStrOrNull(m['prefix']) && isMountTarget(m['target']) && isInt(m['line']),
    ) &&
    Array.isArray(v['routes']) &&
    v['routes'].every(
      (r) =>
        isObj(r) &&
        isStr(r['owner']) &&
        isStr(r['method']) &&
        isStrOrNull(r['path']) &&
        isInt(r['line']) &&
        Array.isArray(r['handlers']) &&
        r['handlers'].every(isHandler),
    ) &&
    Array.isArray(v['unfollowedRoutes']) &&
    v['unfollowedRoutes'].every((r) =>
      isObj(r) && isStr(r['method']) && isStr(r['path']) && r['path'].startsWith('/') && isInt(r['line']),
    ) &&
    isArr(v['rootRenders'], isStr)
  );
}

// Is `dir` safe to write into? The default cache dir lives inside the target repo, and the repo is
// untrusted: it may ship `.system-atlas` or `.system-atlas/cache` as a symlink (review F4).
// Returns the first relative path part that is not safe, with the reason (symlink, notDirectory,
// outsideRoot), or undefined when it is fine.
export const DEFAULT_CACHE_PARTS = ['.system-atlas', 'cache'] as const;

export type CacheProblem = { part: string; reason: 'symlink' | 'notDirectory' | 'outsideRoot' };
export async function unsafeCachePart(rootAbs: string, parts: readonly string[]): Promise<CacheProblem | undefined> {
  let cur = rootAbs;
  let rel = '';
  for (const part of parts) {
    cur = join(cur, part);
    rel = rel === '' ? part : `${rel}/${part}`;
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) return { part: rel, reason: 'symlink' };
      if (!st.isDirectory()) return { part: rel, reason: 'notDirectory' };
    } catch {
      return undefined; // does not exist yet: we create it ourselves, below a checked parent
    }
  }
  try {
    const real = await realpath(cur);
    const realRoot = await realpath(rootAbs);
    // path.relative is case-insensitive on Windows and handles drive letters
    const r = relative(realRoot, real);
    if (r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)) return { part: rel, reason: 'outsideRoot' };
  } catch {
    // cannot resolve: treat as unsafe
    return { part: rel, reason: 'outsideRoot' };
  }
  return undefined;
}

export async function ensureDefaultCacheIgnore(rootAbs: string): Promise<void> {
  const problem = await unsafeCachePart(rootAbs, DEFAULT_CACHE_PARTS);
  if (problem !== undefined) return;
  // Exclusive creation preserves any existing file or symlink. If the cache directory does not
  // exist (e.g. no files were parsed), this fails without creating the directory.
  await writeFile(join(rootAbs, ...DEFAULT_CACHE_PARTS, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined);
}

export class FactsCache {
  // dir = undefined: cache is off (every get is a miss, set does nothing)
  constructor(private readonly dir: string | undefined) {}

  async get(key: string): Promise<FileFacts | undefined> {
    if (this.dir === undefined) return undefined;
    try {
      const buf = await readLimited(join(this.dir, `${key}.json`), MAX_CACHE_FILE_BYTES);
      const parsed: unknown = JSON.parse(buf.toString('utf8'));
      return isFileFacts(parsed) ? parsed : undefined;
    } catch {
      return undefined; // missing, broken or fake file = cache miss
    }
  }

  async set(key: string, facts: FileFacts): Promise<void> {
    if (this.dir === undefined) return;
    // Random, unguessable tmp name + exclusive create ('wx' fails if the name exists, even as a
    // symlink), so a planted link can never be written through (review R1).
    const tmp = join(this.dir, `${key}.${randomBytes(16).toString('hex')}.tmp`);
    try {
      await mkdir(this.dir, { recursive: true });
      await writeFile(tmp, JSON.stringify(facts), { encoding: 'utf8', flag: 'wx' });
      await rename(tmp, join(this.dir, `${key}.json`));
    } catch {
      // rm never follows a link; the name is random, so this is only ever our own tmp file.
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }
}
