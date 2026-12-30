import { readdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { Diagnostic } from '@system-atlas/schema';
import { AtlasError } from './errors.ts';
import { cmp, SKIP_DIRS } from './paths.ts';
import { readLimited } from './safe-read.ts';

export interface StackInfo {
  supported: boolean;
  frontend: 'react' | null;
  backend: 'express' | null;
  clientDirs: string[]; // relative posix
  serverDirs: string[];
  packageManager: 'pnpm' | 'npm' | 'yarn' | 'bun' | null;
  reasons: Diagnostic[]; // why not supported, or info
}

export interface PackageInfo {
  dir: string; // relative posix, "." for the root
  name?: string;
  deps: Set<string>;
}

const MAX_DEPTH = 3;
const MAX_PACKAGE_JSON_BYTES = 1_048_576; // review F11
const UNSUPPORTED_FRAMEWORKS = (dep: string): boolean =>
  dep === 'vue' || dep === 'fastify' || dep === 'koa' || dep.startsWith('@nestjs/');

export async function assertDirectory(rootAbs: string): Promise<void> {
  let s;
  try {
    s = await stat(rootAbs);
  } catch {
    throw new AtlasError('folder.notFound', `folder not found: ${rootAbs}`);
  }
  if (!s.isDirectory()) throw new AtlasError('folder.notDirectory', `not a folder: ${rootAbs}`);
  try {
    await readdir(rootAbs);
  } catch (err) {
    // unreadable root (review F10, EACCES and similar): its own code. A path that vanished is notFound.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new AtlasError('folder.notFound', `folder not found: ${rootAbs}`);
    throw new AtlasError('folder.unreadable', `folder not readable: ${rootAbs}`);
  }
}

// Every package.json up to depth 3, never inside node_modules, symlinks are not followed.
export async function findPackages(rootAbs: string): Promise<PackageInfo[]> {
  const out: PackageInfo[] = [];
  const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => cmp(a.name, b.name));
    if (entries.some((e) => e.name === 'package.json' && e.isFile())) {
      try {
        const json: unknown = JSON.parse((await readLimited(join(abs, 'package.json'), MAX_PACKAGE_JSON_BYTES)).toString('utf8'));
        out.push(toPackageInfo(rel, json));
      } catch {
        // a broken package.json is treated as "no package.json here"
      }
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || SKIP_DIRS.has(e.name)) continue;
      await walk(join(abs, e.name), rel === '.' ? e.name : `${rel}/${e.name}`, depth + 1);
    }
  };
  await walk(rootAbs, '.', 0);
  return out;
}

function toPackageInfo(dir: string, json: unknown): PackageInfo {
  const deps = new Set<string>();
  let name: string | undefined;
  if (json && typeof json === 'object') {
    const o = json as Record<string, unknown>;
    if (typeof o['name'] === 'string') name = o['name'];
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const v = o[field];
      if (v && typeof v === 'object') for (const k of Object.keys(v)) deps.add(k);
    }
  }
  return name === undefined ? { dir, deps } : { dir, name, deps };
}

async function detectPackageManager(rootAbs: string): Promise<StackInfo['packageManager']> {
  const has = async (f: string): Promise<boolean> => {
    try {
      await stat(join(rootAbs, f));
      return true;
    } catch {
      return false;
    }
  };
  if (await has('pnpm-lock.yaml')) return 'pnpm';
  if (await has('yarn.lock')) return 'yarn';
  if ((await has('bun.lockb')) || (await has('bun.lock'))) return 'bun';
  if (await has('package-lock.json')) return 'npm';
  return null;
}

export async function detectStackFrom(rootAbs: string, packages: PackageInfo[]): Promise<StackInfo> {
  const clientDirs = packages.filter((p) => p.deps.has('react')).map((p) => p.dir);
  const serverDirs = packages.filter((p) => p.deps.has('express')).map((p) => p.dir);
  const hasNext = packages.some((p) => p.deps.has('next'));
  const frontend = clientDirs.length > 0 ? ('react' as const) : null;
  const backend = serverDirs.length > 0 ? ('express' as const) : null;
  const packageManager = await detectPackageManager(rootAbs);
  const base = { frontend, backend, clientDirs, serverDirs, packageManager };

  if (packages.length === 0) {
    return {
      ...base,
      supported: false,
      reasons: [{ code: 'stack.noPackageJson', severity: 'error', args: [] }],
    };
  }
  if (hasNext) {
    return {
      ...base,
      supported: false,
      reasons: [{ code: 'stack.nextjs', severity: 'error', args: ['next'] }],
    };
  }
  if (frontend && backend) return { ...base, supported: true, reasons: [] };

  const unsupported = new Set<string>();
  for (const p of packages) for (const d of p.deps) if (UNSUPPORTED_FRAMEWORKS(d)) unsupported.add(d);
  const args: string[] = [...unsupported].sort(cmp);
  if (args.length === 0) {
    if (!frontend) args.push('missing-client');
    if (!backend) args.push('missing-server');
  }
  return {
    ...base,
    supported: false,
    reasons: [{ code: 'stack.unsupported', severity: 'error', args }],
  };
}

export async function detectStack(rootDir: string): Promise<StackInfo> {
  const rootAbs = resolve(rootDir);
  await assertDirectory(rootAbs);
  return detectStackFrom(rootAbs, await findPackages(rootAbs));
}

export function projectName(rootAbs: string, packages: PackageInfo[]): string {
  const root = packages.find((p) => p.dir === '.');
  return root?.name ?? basename(rootAbs);
}
