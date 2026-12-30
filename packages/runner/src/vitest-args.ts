import { posix, win32 } from 'node:path';
import { compareCodePoints } from './rerun.ts';

/** A literal path for Vitest's exclude glob. On Windows, normalize separators before escaping. */
function globLiteral(path: string, windows: boolean): string {
  if (windows) return path.replace(/\\/g, '/').replace(/[()[\]{}!+@]/g, '\\$&');
  return path.replace(/[()[\]{}!+@*?|\\]/g, '\\$&');
}

/** Length in UTF-16 code units after libuv's default Windows argument quoting. */
function windowsArgLength(arg: string): number {
  if (arg.length === 0) return 2;
  if (!/[ \t"]/.test(arg)) return arg.length;

  // Add enclosing quotes, escape literal quotes, and double the backslashes before any quote.
  let length = arg.length + 2;
  for (const match of arg.matchAll(/\\*"|\\+/g)) {
    const chars = match[0];
    if (chars.endsWith('"') || match.index + chars.length === arg.length) length += chars.length;
  }
  return length;
}

export function vitestArgs(
  entry: string,
  reportPath: string,
  dir: string,
  asked: readonly string[],
  known: Iterable<string>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  // ./ keeps a filename starting with "-" from being interpreted as an option.
  const options = ['run', '--reporter=json', `--outputFile=${reportPath}`];
  const args = [...options, ...asked.map((file) => `./${file}`)];
  if (asked.length === 0) return args;

  const windows = platform === 'win32';
  const budget = windows ? 30_000 : 100 * 1024;
  // Windows has one space between arguments and a final NUL. POSIX has a NUL per argument.
  const size = (arg: string): number => (windows ? windowsArgLength(arg) : Buffer.byteLength(arg, 'utf8')) + 1;
  let total = args.reduce((sum, arg) => sum + size(arg), size(process.execPath) + size(entry));
  if (total >= budget) return args;

  // Vitest's filters are case-insensitive substrings. Exclude known collisions and longer paths
  // starting with a requested path, while leaving every requested path eligible.
  const { join } = windows ? win32 : posix;
  const exclude = (file: string, suffix: string): string => `--exclude=${globLiteral(join(dir, ...file.split('/')), windows)}${suffix}`;
  const lower = asked.map((file) => file.toLocaleLowerCase());
  const candidates: string[] = [];
  asked.forEach((file, i) => {
    if (!lower.some((other, j) => j !== i && other.startsWith(lower[i] ?? ''))) candidates.push(exclude(file, '?*'));
  });
  for (const file of known) {
    const path = file.toLocaleLowerCase();
    if (!lower.includes(path) && lower.some((filter) => path.includes(filter))) candidates.push(exclude(file, ''));
  }
  candidates.sort(compareCodePoints);

  // Excludes are optional. Keep the requested filters even when they consume the whole budget.
  // runTests still diagnoses any extra file returned by the rerun.
  let kept = 0;
  for (const arg of candidates) {
    total += size(arg);
    if (total > budget) break;
    kept++;
  }
  args.splice(options.length, 0, ...candidates.slice(0, kept));
  return args;
}
