// M2.0 fault injection: file.unreadable, folder.unreadable and cache.disabled "outsideRoot".
// These need an fs error that this box cannot make for real (it runs as root, so chmod 000 does not block
// reads, and a real folder cannot be "outside the root" without being a symlink). node:fs/promises is wrapped
// and throws for ONE chosen path. Everything else is the real fs and the real analyzer code.
// It proves the catch blocks and the codes; it does not prove a real EACCES.
import { describe, expect, it, vi } from 'vitest';
import { GraphSchema } from '@system-atlas/schema';

const state = vi.hoisted(() => ({
  lstatTarget: '',
  lstatFromCall: 0,
  lstatCalls: 0,
  lstatCode: 'ENOENT',
  readdirTarget: '',
  readdirCode: 'EACCES',
  readdirHits: 0,
  realpathSuffix: '',
  realpathHits: 0,
}));

const endsWithName = (p: string, name: string): boolean => p.endsWith(`/${name}`) || p.endsWith(`\\${name}`);

vi.mock('node:fs/promises', async (orig) => {
  const actual = await orig<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      const p = String(args[0]);
      if (state.lstatTarget !== '' && endsWithName(p, state.lstatTarget)) {
        state.lstatCalls++;
        if (state.lstatCalls >= state.lstatFromCall) {
          throw Object.assign(new Error(`${state.lstatCode}: injected, lstat '${p}'`), { code: state.lstatCode });
        }
      }
      return actual.lstat(...args);
    }) as typeof actual.lstat,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      const p = String(args[0]);
      if (state.readdirTarget !== '' && (p === state.readdirTarget || p.endsWith(state.readdirTarget))) {
        state.readdirHits++;
        throw Object.assign(new Error(`${state.readdirCode}: injected, readdir '${p}'`), { code: state.readdirCode });
      }
      return actual.readdir(...args);
    }) as typeof actual.readdir,
    realpath: (async (...args: Parameters<typeof actual.realpath>) => {
      const p = String(args[0]);
      if (state.realpathSuffix !== '' && (p.endsWith(`/${state.realpathSuffix}`) || p.endsWith(`\\${state.realpathSuffix.replace(/\//g, '\\')}`))) {
        state.realpathHits++;
        throw Object.assign(new Error(`EACCES: injected, realpath '${p}'`), { code: 'EACCES' });
      }
      return actual.realpath(...args);
    }) as typeof actual.realpath,
  };
});

const { analyze, AtlasError } = await import('../src/index.ts');
const { cleanupTmpAfterAll, copyFixture, tmp, tmpApp } = await import('./helpers.ts');
const { mkdir } = await import('node:fs/promises');
const { join } = await import('node:path');
cleanupTmpAfterAll();

const files = {
  'server/index.js': `const express = require('express');\nconst app = express();\napp.get('/ok', (req, res) => res.json([]));\nmodule.exports = app;\n`,
  'server/gone.js': 'module.exports = 1;\n',
  'client/src/api.js': "export async function getOk() { const r = await fetch('/ok'); return r.json(); }\n",
  'client/src/App.jsx': `import React from 'react';\nimport { getOk } from './api.js';\nexport default function App() {\n  getOk();\n  return <main />;\n}\n`,
};

function reset(): void {
  state.lstatTarget = '';
  state.lstatFromCall = 0;
  state.lstatCalls = 0;
  state.lstatCode = 'ENOENT';
  state.readdirTarget = '';
  state.readdirHits = 0;
  state.realpathSuffix = '';
  state.realpathHits = 0;
}

describe('file.unreadable (M2.0, closes R4): fault injection on lstat, not a real race', () => {
  it('file.unreadable: file vanishes at the scan lstat -> warn, args [ENOENT], file named, the rest is analyzed', async () => {
    const root = await tmpApp(files);
    const cacheDir = await tmp('atlas-cache-');
    state.lstatTarget = 'gone.js';
    state.lstatFromCall = 1;
    try {
      const r = await analyze({ rootDir: root, cacheDir });
      expect(state.lstatCalls).toBeGreaterThanOrEqual(1); // the injection fired
      const d = r.diagnostics.filter((x) => x.code === 'file.unreadable');
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({ severity: 'warn', file: 'server/gone.js', args: ['ENOENT'] });
      expect(r.stats.filesRead).toBe(3);
      expect(r.graph.nodes.some((n) => n.id === 'route:GET /ok')).toBe(true);
      expect(GraphSchema.safeParse(r.graph).success).toBe(true);
    } finally {
      reset();
    }
  });

  it('file.unreadable: file passes the scan but fails when read (second lstat) -> same diagnostic, once', async () => {
    const root = await tmpApp(files);
    const cacheDir = await tmp('atlas-cache-');
    state.lstatTarget = 'gone.js';
    state.lstatFromCall = 2;
    try {
      const r = await analyze({ rootDir: root, cacheDir });
      expect(state.lstatCalls).toBe(2);
      const d = r.diagnostics.filter((x) => x.code === 'file.unreadable');
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({ severity: 'warn', file: 'server/gone.js', args: ['ENOENT'] });
      expect(r.stats.filesRead).toBe(3);
    } finally {
      reset();
    }
  });

  it('file.unreadable: another errno (EACCES) is reported by its own code', async () => {
    const root = await tmpApp(files);
    const cacheDir = await tmp('atlas-cache-');
    state.lstatTarget = 'gone.js';
    state.lstatFromCall = 1;
    state.lstatCode = 'EACCES';
    try {
      const r = await analyze({ rootDir: root, cacheDir });
      const d = r.diagnostics.filter((x) => x.code === 'file.unreadable');
      expect(d.map((x) => x.args)).toEqual([['EACCES']]);
    } finally {
      reset();
    }
  });

  it('file.unreadable: a normal run has none (control)', async () => {
    const root = await tmpApp(files);
    const cacheDir = await tmp('atlas-cache-');
    const r = await analyze({ rootDir: root, cacheDir });
    expect(r.diagnostics.filter((x) => x.code === 'file.unreadable')).toEqual([]);
  });
});

describe('folder.unreadable (M2.0): fault injection on readdir of the root (this box runs as root, so a real chmod 000 cannot be tested)', () => {
  it('folder.unreadable: readdir of the root fails with EACCES -> AtlasError folder.unreadable', async () => {
    const root = await tmpApp(files);
    state.readdirTarget = root;
    state.readdirCode = 'EACCES';
    try {
      const e = await analyze({ rootDir: root, cacheDir: await tmp('atlas-cache-') }).then(() => null, (x: unknown) => x);
      expect(state.readdirHits).toBeGreaterThanOrEqual(1);
      expect(e).toBeInstanceOf(AtlasError);
      expect((e as InstanceType<typeof AtlasError>).code).toBe('folder.unreadable');
    } finally {
      reset();
    }
  });

  it('folder.unreadable: readdir fails with ENOENT (the folder vanished after stat) -> folder.notFound, not folder.unreadable', async () => {
    const root = await tmpApp(files);
    state.readdirTarget = root;
    state.readdirCode = 'ENOENT';
    try {
      const e = await analyze({ rootDir: root, cacheDir: await tmp('atlas-cache-') }).then(() => null, (x: unknown) => x);
      expect((e as InstanceType<typeof AtlasError>).code).toBe('folder.notFound');
    } finally {
      reset();
    }
  });
});

describe('cache.disabled (M2.0) reason outsideRoot: fault injection on realpath of the cache folder', () => {
  it('cache.disabled outsideRoot: the cache folder cannot be resolved -> cache.disabled ["outsideRoot"] (info), analysis goes on without cache', async () => {
    const root = await copyFixture('team-chat');
    await mkdir(join(root, '.system-atlas', 'cache'), { recursive: true });
    state.realpathSuffix = '.system-atlas/cache';
    try {
      const r = await analyze({ rootDir: root });
      expect(state.realpathHits).toBeGreaterThanOrEqual(1);
      const d = r.diagnostics.filter((x) => x.code === 'cache.disabled');
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({ severity: 'info', file: '.system-atlas/cache', args: ['outsideRoot'] });
      expect(r.stats.cacheHits).toBe(0);
      expect(r.graph.nodes.length).toBeGreaterThan(0);
    } finally {
      reset();
    }
  });
});
