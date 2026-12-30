// Fourth fix pass, step 1: R7 (router mounts fan out exponentially). Spec ids: E16 (mount chains /
// cycles must not hang) and E6 (user-code problems never throw). Every app is built at test time.
// The R7 repro tests are RED on purpose until the coder adds a visit budget / memo in link.ts.
import { describe, expect, it } from 'vitest';
import { GraphSchema } from '@system-atlas/schema';
import { canonical, cleanupTmpAfterAll, run, tmpApp } from './helpers.ts';

cleanupTmpAfterAll();

/** Chain of n router files; each mounts the NEXT one twice. The last one has GET /hi. */
function fanChain(n: number, prefixes: [string, string]): Record<string, string> {
  const files: Record<string, string> = {
    'server/index.js': `const express = require('express');\nconst app = express();\napp.use('/x', require('./r0'));\nmodule.exports = app;\n`,
    'client/src/App.jsx': `import React from 'react';\nexport default function App() {\n  fetch('/x/a/a/a/hi');\n  return <main />;\n}\n`,
  };
  for (let i = 0; i < n; i++) {
    const body =
      i + 1 < n
        ? `const next = require('./r${i + 1}');\nrouter.use('${prefixes[0]}', next);\nrouter.use('${prefixes[1]}', next);\n`
        : `router.get('/hi', (req, res) => res.json({}));\n`;
    files[`server/r${i}.js`] =
      `const express = require('express');\nconst router = express.Router();\n${body}module.exports = router;\n`;
  }
  return files;
}

// Rationale for the numbers: the cap is the coder's choice (not in the spec), so we assert only what
// holds for any sane cap. Unbounded, N=24 is 16.7M routes (heap death / Map RangeError). Any bounded
// result stays far below 200k nodes, and a bounded run must finish in seconds, not minutes.
const MAX_NODES = 200_000;
const MAX_MS = 20_000;

async function bounded(files: Record<string, string>): Promise<void> {
  const root = await tmpApp(files);
  const t0 = Date.now();
  const a = await run(root);
  const elapsed = Date.now() - t0;
  expect(elapsed).toBeLessThan(MAX_MS);
  expect(a.graph.nodes.length).toBeLessThan(MAX_NODES);
  expect(() => GraphSchema.parse(a.graph)).not.toThrow();
  // a budget must not make output depend on order or timing: two runs, same bytes
  const b = await run(root);
  expect(JSON.stringify(b.graph)).toBe(JSON.stringify(a.graph));
  expect(canonical(b)).toBe(canonical(a));
}

describe('R7 router mount fan-out is bounded (E16, E6)', () => {
  it('R7 (E16, E6): 24 routers, each mounts the next twice under DIFFERENT prefixes: no throw, bounded nodes, fast, deterministic', async () => {
    await bounded(fanChain(24, ['/a', '/b']));
  }, 60_000);

  it('R7 (E16, E6): 24 routers, each mounts the next twice under the SAME prefix: no throw, bounded nodes, fast, deterministic', async () => {
    await bounded(fanChain(24, ['/a', '/a']));
  }, 60_000);
});

describe('R7 correctness that must survive any fix (E16)', () => {
  const routeIds = (g: { nodes: { id: string }[] }): string[] =>
    g.nodes.map((n) => n.id).filter((i) => i.startsWith('route:'));
  const requestTargets = (g: { flows: { kind: string; steps: { to: string }[] }[] }): string[] =>
    g.flows.filter((f) => f.kind === 'request').flatMap((f) => f.steps.map((s) => s.to));
  const router = (name: string, body: string): string =>
    `const express = require('express');\nconst router = express.Router();\n${body}module.exports = router;\n`;
  const appFile = `const express = require('express');\nconst app = express();\napp.use('/x', require('./a'));\nmodule.exports = app;\n`;

  it('R7 (E16, happy-path): a shared router mounted twice under different prefixes gives BOTH routes, and a client call for each is linked', async () => {
    const root = await tmpApp({
      'server/index.js': appFile,
      'server/a.js': router(
        'a',
        "const b = require('./b');\nrouter.use('/a', b);\nrouter.use('/b', b);\n",
      ),
      'server/b.js': router('b', "router.get('/hi', (req, res) => res.json({}));\n"),
      'client/src/App.jsx': `import React from 'react';\nexport default function App() {\n  fetch('/x/a/hi');\n  fetch('/x/b/hi');\n  return <main />;\n}\n`,
    });
    const r = await run(root);
    const ids = routeIds(r.graph);
    expect(ids).toContain('route:GET /x/a/hi');
    expect(ids).toContain('route:GET /x/b/hi');
    const targets = requestTargets(r.graph);
    expect(targets).toContain('route:GET /x/a/hi');
    expect(targets).toContain('route:GET /x/b/hi');
  });

  it('R7 (E16): diamond A -> B, A -> C, B -> D, C -> D under distinct prefixes gives all four paths', async () => {
    const root = await tmpApp({
      'server/index.js': appFile,
      'server/a.js': router(
        'a',
        "router.use('/b', require('./b'));\nrouter.use('/c', require('./c'));\n",
      ),
      'server/b.js': router(
        'b',
        "const d = require('./d');\nrouter.use('/d1', d);\nrouter.use('/d2', d);\n",
      ),
      'server/c.js': router(
        'c',
        "const d = require('./d');\nrouter.use('/d3', d);\nrouter.use('/d4', d);\n",
      ),
      'server/d.js': router('d', "router.get('/hi', (req, res) => res.json({}));\n"),
      'client/src/App.jsx': `import React from 'react';\nexport default function App() {\n  fetch('/x/b/d1/hi');\n  return <main />;\n}\n`,
    });
    const r = await run(root);
    const ids = routeIds(r.graph);
    for (const p of ['/x/b/d1/hi', '/x/b/d2/hi', '/x/c/d3/hi', '/x/c/d4/hi'])
      expect(ids).toContain(`route:GET ${p}`);
    expect(requestTargets(r.graph)).toContain('route:GET /x/b/d1/hi');
  });

  it('R7 (E16): diamond with the SAME prefix on both branches into D still gives the route (no loss from a memo)', async () => {
    const root = await tmpApp({
      'server/index.js': appFile,
      'server/a.js': router(
        'a',
        "router.use('/b', require('./b'));\nrouter.use('/c', require('./c'));\n",
      ),
      'server/b.js': router('b', "router.use('/d', require('./d'));\n"),
      'server/c.js': router('c', "router.use('/d', require('./d'));\n"),
      'server/d.js': router('d', "router.get('/hi', (req, res) => res.json({}));\n"),
      'client/src/App.jsx': `import React from 'react';\nexport default function App() {\n  fetch('/x/b/d/hi');\n  fetch('/x/c/d/hi');\n  return <main />;\n}\n`,
    });
    const r = await run(root);
    const ids = routeIds(r.graph);
    expect(ids).toContain('route:GET /x/b/d/hi');
    expect(ids).toContain('route:GET /x/c/d/hi');
  });

  it('R7 (E16, E6): a router cycle (A mounts B, B mounts A) does not hang and does not throw', async () => {
    const root = await tmpApp({
      'server/index.js': appFile,
      'server/a.js': router(
        'a',
        "router.get('/ha', (req, res) => res.json({}));\nrouter.use('/b', require('./b'));\n",
      ),
      'server/b.js': router(
        'b',
        "router.get('/hb', (req, res) => res.json({}));\nrouter.use('/a', require('./a'));\n",
      ),
      'client/src/App.jsx': `import React from 'react';\nexport default function App() {\n  fetch('/x/ha');\n  return <main />;\n}\n`,
    });
    const t0 = Date.now();
    const r = await run(root);
    expect(Date.now() - t0).toBeLessThan(MAX_MS);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect(routeIds(r.graph)).toContain('route:GET /x/ha');
  }, 60_000);
});
