import { posix } from 'node:path';
import { ts } from 'ts-morph';

// Resolve an import specifier to a scanned file (relative posix path). No node_modules lookup.

export interface TsconfigAliases {
  dir: string; // relative posix dir of the tsconfig
  baseUrl?: string; // relative posix, from root
  paths: Record<string, string[]>;
}

export function readAliases(dir: string, text: string): TsconfigAliases | undefined {
  const parsed = ts.parseConfigFileTextToJson('tsconfig.json', text);
  const cfg = parsed.config as { compilerOptions?: { baseUrl?: unknown; paths?: unknown } } | undefined;
  const co = cfg?.compilerOptions;
  if (!co) return undefined;
  const paths: Record<string, string[]> = {};
  if (co.paths && typeof co.paths === 'object') {
    for (const [k, v] of Object.entries(co.paths)) {
      if (Array.isArray(v)) paths[k] = v.filter((x): x is string => typeof x === 'string');
    }
  }
  const out: TsconfigAliases = { dir, paths };
  if (typeof co.baseUrl === 'string') out.baseUrl = posix.normalize(posix.join(dir, co.baseUrl));
  if (Object.keys(paths).length === 0 && out.baseUrl === undefined) return undefined;
  return out;
}

const PROBE_EXTS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'];
const JS_TO_TS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

export function createResolver(files: Set<string>, aliases: TsconfigAliases[]) {
  const probe = (base: string): string | null => {
    const b = posix.normalize(base);
    if (b.startsWith('..')) return null;
    if (files.has(b)) return b;
    const ext = posix.extname(b);
    const swaps = JS_TO_TS[ext];
    if (swaps) {
      const stem = b.slice(0, -ext.length);
      for (const s of swaps) if (files.has(stem + s)) return stem + s;
    }
    for (const e of PROBE_EXTS) if (files.has(b + e)) return b + e;
    for (const e of PROBE_EXTS) if (files.has(`${b}/index${e}`)) return `${b}/index${e}`;
    return null;
  };

  const nearestAlias = (from: string): TsconfigAliases | undefined =>
    aliases
      .filter((a) => a.dir === '.' || from.startsWith(`${a.dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length)[0];

  return (from: string, spec: string): string | null => {
    if (spec.startsWith('.')) return probe(posix.join(posix.dirname(from), spec));
    const alias = nearestAlias(from);
    if (!alias) return null;
    const root = alias.baseUrl ?? alias.dir;
    for (const [pattern, targets] of Object.entries(alias.paths)) {
      const star = pattern.indexOf('*');
      let captured: string | undefined;
      if (star === -1) {
        if (spec === pattern) captured = '';
      } else {
        const head = pattern.slice(0, star);
        const tail = pattern.slice(star + 1);
        if (spec.startsWith(head) && spec.endsWith(tail) && spec.length >= head.length + tail.length) {
          captured = spec.slice(head.length, spec.length - tail.length);
        }
      }
      if (captured === undefined) continue;
      for (const t of targets) {
        const hit = probe(posix.join(root, t.replace('*', captured)));
        if (hit) return hit;
      }
    }
    if (alias.baseUrl !== undefined) return probe(posix.join(alias.baseUrl, spec));
    return null;
  };
}
