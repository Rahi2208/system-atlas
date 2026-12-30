import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One file of the built UI, read once at start-up. */
export interface StaticFile {
  bytes: Buffer;
  /** the full `Content-Type` value (fixed table: html, js, css, woff2, svg, json, ico) */
  type: string;
  /** a quoted entity tag, stable for the same bytes */
  etag: string;
  /** the `Cache-Control` value: `public, max-age=31536000, immutable` for hashed files under `/assets/`, `no-store` for `index.html` */
  cache: string;
}
export interface StaticHandler {
  /** the file for an EXACT url path (no decoding, no query, no normalising); `/` is `index.html`; anything else undefined */
  get(urlPath: string): StaticFile | undefined;
  /** the number of files in the allowlist */
  readonly size: number;
  /** true when `index.html` is in the allowlist: only then the server serves the UI (else the status page) */
  readonly hasIndex: boolean;
  /** short notes about what was refused or skipped (no absolute paths) */
  readonly warnings: readonly string[];
}

const PACKAGE_NAME = '@system-atlas/server';

/**
 * R4-2: the folder of the built UI, found from where this code runs. From the folder of `fromUrl` it walks UP to the nearest `package.json` whose
 * `name` is exactly `@system-atlas/server` (a package.json without that name, like a build marker inside `dist/`, is passed over) and answers
 * `<that folder>/../web/dist`. So it is right from `src/` AND from a compiled `dist/server/src/`. Anything else (no such package, a broken
 * package.json, a URL that is not a file) is `null` = no UI = the status page. Never throws.
 */
export function resolveStaticRoot(fromUrl: string | URL): string | null {
  let dir: string;
  try {
    const u = typeof fromUrl === 'string' ? new URL(fromUrl) : fromUrl;
    if (u.protocol !== 'file:') return null;
    dir = dirname(fileURLToPath(u));
  } catch {
    return null;
  }
  for (;;) {
    try {
      const pkg: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (typeof pkg === 'object' && pkg !== null && !Array.isArray(pkg) && (pkg as { name?: unknown }).name === PACKAGE_NAME) return resolve(dir, '..', 'web', 'dist');
    } catch {
      /* no package.json here, or not readable JSON: keep walking */
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** the default folder of the built UI: `packages/web/dist`; if the package cannot be found from here, the old fixed place (it is then simply missing: the status page) */
export const DEFAULT_STATIC_ROOT = resolveStaticRoot(import.meta.url) ?? fileURLToPath(new URL('../../web/dist', import.meta.url));

const TYPES: Readonly<Record<string, string>> = Object.freeze({
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  woff2: 'font/woff2',
  svg: 'image/svg+xml',
  json: 'application/json; charset=utf-8',
  ico: 'image/x-icon',
});
const MAX_FILES = 200;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_DEPTH = 8;
const IMMUTABLE = 'public, max-age=31536000, immutable';
// 0 where the platform has no such flag (Windows): the `lstat` check above stays the guard there
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const empty = (warnings: string[]): StaticHandler => ({ get: () => undefined, size: 0, hasIndex: false, warnings });

/**
 * D-W3: at start-up read `root` (the built `packages/web/dist`) once: regular files only (`lstat`, no link followed), at most 200 files
 * (more = nothing is served), at most 4 MB each (a bigger one is skipped), only the fixed type table. Never throws: a missing or
 * unreadable root is an empty handler (`hasIndex` false).
 */
export async function createStaticHandler(opts: { root: string }): Promise<StaticHandler> {
  const warnings: string[] = [];
  try {
    const top = await lstat(opts.root).catch(() => undefined);
    if (top === undefined) return empty(['the UI folder does not exist']);
    if (top.isSymbolicLink()) return empty(['the UI folder is a link: not used']);
    if (!top.isDirectory()) return empty(['the UI folder is not a folder']);

    const found: { rel: string; abs: string; ext: string }[] = [];
    const skipped = { link: 0, special: 0, type: 0, dot: 0, big: 0, deep: 0 };
    const stack: { abs: string; rel: string; depth: number }[] = [{ abs: opts.root, rel: '', depth: 0 }];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let names: string[];
      try {
        names = (await readdir(dir.abs)).sort();
      } catch {
        warnings.push('a folder in the UI folder could not be read');
        continue;
      }
      for (const name of names) {
        const abs = join(dir.abs, name);
        const rel = dir.rel === '' ? name : `${dir.rel}/${name}`;
        if (name.startsWith('.')) {
          skipped.dot++;
          continue;
        }
        const st = await lstat(abs).catch(() => undefined);
        if (st === undefined) continue;
        if (st.isSymbolicLink()) {
          skipped.link++;
        } else if (st.isDirectory()) {
          if (dir.depth + 1 > MAX_DEPTH) skipped.deep++;
          else stack.push({ abs, rel, depth: dir.depth + 1 });
        } else if (st.isFile()) {
          const dot = name.lastIndexOf('.');
          const ext = dot < 0 ? '' : name.slice(dot + 1);
          if (!Object.hasOwn(TYPES, ext)) skipped.type++;
          else if (st.size > MAX_BYTES) skipped.big++;
          else found.push({ rel, abs, ext });
        } else {
          skipped.special++;
        }
      }
    }
    for (const [k, n] of Object.entries(skipped)) if (n > 0) warnings.push(`skipped ${n} (${k}) in the UI folder`);
    if (found.length > MAX_FILES) {
      warnings.push(`the UI folder has more than ${MAX_FILES} files: nothing is served`);
      return empty(warnings);
    }

    const map = new Map<string, StaticFile>();
    let size = 0;
    for (const f of found) {
      let bytes: Buffer;
      try {
        const fh = await open(f.abs, constants.O_RDONLY | NOFOLLOW);
        try {
          const st = await fh.stat();
          if (!st.isFile() || st.size > MAX_BYTES) {
            warnings.push('a file of the UI folder changed while it was read: skipped');
            continue;
          }
          bytes = await fh.readFile();
        } finally {
          await fh.close();
        }
      } catch {
        warnings.push('a file of the UI folder could not be read: skipped');
        continue;
      }
      const url = `/${f.rel}`;
      const file: StaticFile = {
        bytes,
        type: TYPES[f.ext]!,
        etag: `"${createHash('sha256').update(bytes).digest('base64url').slice(0, 27)}"`,
        cache: url.startsWith('/assets/') ? IMMUTABLE : 'no-store',
      };
      map.set(url, file);
      size++;
      if (url === '/index.html') map.set('/', file);
    }
    const hasIndex = map.has('/index.html');
    if (!hasIndex) {
      warnings.push('the UI folder has no index.html: nothing is served');
      return empty(warnings);
    }
    return { get: (p) => map.get(p), size, hasIndex, warnings };
  } catch {
    return empty([...warnings, 'the UI folder could not be read']);
  }
}
