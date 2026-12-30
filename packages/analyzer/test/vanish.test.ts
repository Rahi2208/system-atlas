// R6: a file that vanishes after readdir (scan) or between scan and read must not crash analyze.
// A real race cannot be made deterministic, so this is FAULT INJECTION: node:fs/promises `lstat` is
// wrapped and throws ENOENT for one file name at a chosen call. Everything else is the real fs and the
// real scan/analyze code. It proves the catch blocks work; it does not prove a real race.
import { describe, expect, it, vi } from 'vitest';
import { GraphSchema } from '@system-atlas/schema';

const state = vi.hoisted(() => ({ target: '', failFromCall: 0, calls: 0 }));

vi.mock('node:fs/promises', async (orig) => {
  const actual = await orig<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      const p = String(args[0]);
      if (state.target !== '' && (p.endsWith(`/${state.target}`) || p.endsWith(`\\${state.target}`))) {
        state.calls++;
        if (state.calls >= state.failFromCall) {
          throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${p}'`), { code: 'ENOENT' });
        }
      }
      return actual.lstat(...args);
    }) as typeof actual.lstat,
  };
});

const { analyze } = await import('../src/index.ts');
const { cleanupTmpAfterAll, tmp, tmpApp } = await import('./helpers.ts');
cleanupTmpAfterAll();

const okServer = `const express = require('express');\nconst app = express();\napp.get('/ok', (req, res) => res.json([]));\nmodule.exports = app;\n`;
const files = {
  'server/index.js': okServer,
  'server/gone.js': 'module.exports = 1;\n',
  'client/src/api.js': "export async function getOk() { const r = await fetch('/ok'); return r.json(); }\n",
  'client/src/App.jsx': `import React from 'react';\nimport { getOk } from './api.js';\nexport default function App() {\n  getOk();\n  return <main />;\n}\n`,
};

describe('R6 vanished file (fault injection on lstat, not a real race)', () => {
  it('R6 (M1.3): file gone between readdir and the scan lstat: skipped, no throw, rest analyzed', async () => {
    const root = await tmpApp(files);
    const cacheDir = await tmp('atlas-cache-');
    state.target = 'gone.js';
    state.failFromCall = 1; // the scan's lstat is the first call for this file
    state.calls = 0;
    try {
      const r = await analyze({ rootDir: root, cacheDir });
      expect(state.calls).toBeGreaterThanOrEqual(1); // the injection really fired
      expect(r.stats.filesRead).toBe(3);
      expect(r.graph.nodes.some((n) => n.id === 'route:GET /ok')).toBe(true);
      expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    } finally {
      state.target = '';
    }
  });

  it('R6 (M1.3): file passes the scan but is gone when read (second lstat): skipped, no throw, rest analyzed', async () => {
    const root = await tmpApp(files);
    const cacheDir = await tmp('atlas-cache-');
    state.target = 'gone.js';
    state.failFromCall = 2; // scan lstat ok, readLimited lstat fails
    state.calls = 0;
    try {
      const r = await analyze({ rootDir: root, cacheDir });
      expect(state.calls).toBe(2);
      expect(r.stats.filesRead).toBe(3);
      expect(r.graph.nodes.some((n) => n.id === 'route:GET /ok')).toBe(true);
      expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    } finally {
      state.target = '';
    }
  });
});
