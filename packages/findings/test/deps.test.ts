// M4.1 tests-first (tester): "Files": only dependency @system-atlas/schema, no network, no process spawn; findFindings is pure, readIgnore (src/ignore.ts) is the only I/O (A5, API).
// These are static guards over the source text: GREEN already on the skeleton, they must stay green when the coder is done.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PKG = fileURLToPath(new URL('..', import.meta.url));
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));
const SRC = files(join(PKG, 'src')).filter((f) => /\.[cm]?[jt]s$/.test(f));
const text = (f: string): string => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');

describe('M4.1 Files: the package stays small and offline', () => {
  it('Files: package.json name, private, type module, and the ONLY dependency is @system-atlas/schema (workspace)', () => {
    const pkg = JSON.parse(text(join(PKG, 'package.json'))) as Record<string, any>;
    expect(pkg['name']).toBe('@system-atlas/findings');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(pkg['dependencies']).toEqual({ '@system-atlas/schema': 'workspace:*' });
    expect(pkg['optionalDependencies'] ?? {}).toEqual({});
    expect(pkg['peerDependencies'] ?? {}).toEqual({});
  });
  it('Files / A5: no source file imports another workspace package (analyzer, recorder, runner), a network module, a process module or a worker', () => {
    expect(SRC.length).toBeGreaterThan(0);
    for (const f of SRC) {
      const t = text(f);
      expect(t, f).not.toMatch(/from ['"]@system-atlas\/(?:analyzer|recorder|runner)['"]/);
      expect(t, f).not.toMatch(/from ['"](?:node:)?(?:child_process|net|http|https|http2|dgram|dns|tls|worker_threads|cluster|vm)['"]/);
      expect(t, f).not.toMatch(/\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bprocess\.(?:env|cwd)\b|\beval\s*\(|new Function\s*\(/);
    }
  });
  it('API: only src/ignore.ts may touch the file system; the engine, the rule and the messages are pure', () => {
    for (const f of SRC) {
      if (/[\\/]ignore\.[cm]?[jt]s$/.test(f)) continue;
      expect(text(f), f).not.toMatch(/from ['"](?:node:)?(?:fs|fs\/promises|path|os)['"]/);
    }
  });
});
