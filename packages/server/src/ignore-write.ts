import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { IgnoreEntry } from '@system-atlas/schema';
import type { ResolvedDeps } from './deps.ts';
import { ApiError } from './http.ts';

const MAX_ENTRIES = 1000;
const MAX_BYTES = 64 * 1024;

export interface IgnoreKey {
  rule: string;
  file: string;
  line?: number;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sameKey = (e: IgnoreEntry, k: IgnoreKey): boolean => e.rule === k.rule && e.file === k.file && e.line === k.line;

function render(entries: IgnoreEntry[], compact = false): string {
  const sorted = [...entries].sort((a, b) => cmp(a.rule, b.rule) || cmp(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0));
  return `${compact ? JSON.stringify(sorted) : JSON.stringify(sorted, null, 2)}\n`;
}

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

/**
 * Windows refuses a rename over a file that another program has open at that moment. These waits (about 1.3 s in all) are tried before the
 * write is given up. On other systems the same codes mean "not allowed" and stay an error at once.
 */
const BUSY_WAITS_MS = [10, 20, 40, 80, 160, 320, 640] as const;
const BUSY_CODES: ReadonlySet<string | undefined> = new Set(['EPERM', 'EACCES', 'EBUSY']);
class BusyError extends Error {}

/** Serialized, atomic writer of `<root>/.system-atlas/ignore.json` (decision 3). It only ever writes that one file in that one folder. */
export class IgnoreWriter {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    /** `platform` is a test seam */
    private readonly o: { rootDir: string; deps: ResolvedDeps; now: () => number; platform?: NodeJS.Platform },
  ) {}

  /** one write at a time: a second call waits for the first (no lost entry, no torn file) */
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  add(key: IgnoreKey): Promise<void> {
    return this.lock(() => this.changeOrWait('add', key));
  }
  remove(key: IgnoreKey): Promise<void> {
    return this.lock(() => this.changeOrWait('remove', key));
  }

  /** the WHOLE change is done again: each try reads the file again, so an edit made by hand that is finished before that reading is kept */
  private async changeOrWait(op: 'add' | 'remove', key: IgnoreKey): Promise<void> {
    for (const ms of BUSY_WAITS_MS) {
      try {
        return await this.change(op, key);
      } catch (e) {
        if (!(e instanceof BusyError)) throw e;
        await new Promise((r) => setTimeout(r, ms));
      }
    }
    try {
      await this.change(op, key);
    } catch (e) {
      throw e instanceof BusyError ? new ApiError('ignore.unwritable') : e;
    }
  }

  private async change(op: 'add' | 'remove', key: IgnoreKey): Promise<void> {
    const { rootDir, deps } = this.o;
    const dir = join(rootDir, '.system-atlas');
    const file = join(dir, 'ignore.json');

    // (1) the project folder and `.system-atlas` must be real folders: a link, a file or a missing project is refused (never followed)
    let dirExists = false;
    try {
      const root = await deps.fs.lstat(rootDir);
      if (!root.isDirectory()) throw new ApiError('ignore.unwritable');
    } catch (e) {
      throw e instanceof ApiError ? e : new ApiError('ignore.unwritable');
    }
    try {
      const st = await deps.fs.lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new ApiError('ignore.unwritable');
      dirExists = true;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (code(e) !== 'ENOENT') throw new ApiError('ignore.unwritable');
    }

    // (2) the current file must be clean: never overwrite what the user may have edited by hand
    const current = await deps.readIgnore(rootDir);
    if (current.diagnostics.length > 0) throw new ApiError('ignore.unreadable');
    const entries = [...current.entries];

    // (3) the change
    let next: IgnoreEntry[];
    if (op === 'add') {
      if (entries.some((e) => sameKey(e, key))) return; // idempotent: nothing to write
      if (entries.length + 1 > MAX_ENTRIES) throw new ApiError('ignore.full');
      const at = new Date(this.o.now()).toISOString().slice(0, 10);
      next = [...entries, { rule: key.rule, file: key.file, ...(key.line === undefined ? {} : { line: key.line }), by: 'local', at }];
    } else {
      next = entries.filter((e) => !sameKey(e, key));
      if (next.length === entries.length) throw new ApiError('ignore.notFound');
    }
    let text = render(next);
    if (Buffer.byteLength(text) > MAX_BYTES) {
      // an add is refused; a delete writes compact json so the file stays readable (never an unreadable ignore.json)
      if (op === 'add') throw new ApiError('ignore.full');
      text = render(next, true);
      if (Buffer.byteLength(text) > MAX_BYTES) throw new ApiError('ignore.full');
    }

    // (4) write: temp file in the SAME folder (`wx`, 0o644), fsync, rename over `ignore.json`; the temp file is removed on any failure
    const tmpPath = join(dir, `ignore.json.tmp-${randomBytes(8).toString('hex')}`);
    let made = false;
    try {
      if (!dirExists) {
        try {
          await deps.fs.mkdir(dir);
        } catch (e) {
          if (code(e) !== 'EEXIST') throw e;
        }
        const st = await deps.fs.lstat(dir); // whatever is there now must still be a real folder
        if (st.isSymbolicLink() || !st.isDirectory()) throw new ApiError('ignore.unwritable');
      }
      const fh = await deps.fs.open(tmpPath, 'wx', 0o644);
      made = true;
      try {
        await fh.writeFile(text, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      try {
        await deps.fs.rename(tmpPath, file);
      } catch (e) {
        throw (this.o.platform ?? process.platform) === 'win32' && BUSY_CODES.has(code(e)) ? new BusyError() : e;
      }
      made = false;
    } catch (e) {
      if (made) await deps.fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw e instanceof ApiError || e instanceof BusyError ? e : new ApiError('ignore.unwritable');
    }
  }
}
