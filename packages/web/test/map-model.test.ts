/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: `src/map/model.ts` (pure): E130-E135 and the model part of E136/E139/E140 and rule 7 (`Map`, never plain objects keyed by data).
// Pinned readings (03-tests.md "M4.3b tests-first", F-M1..F-M8):
//  - `nodes` come out sorted by (tier, order, id) with plain code-unit comparison of the id (not locale); `tiers` ascending; `col` = index of the compacted tier;
//  - the FIRST node of a duplicated id (input order) wins; every later one is counted in `skipped.duplicateNodes`;
//  - `skipped.edges` counts STEPS (not distinct pairs) that are not a response and not a self-step but have a missing `from` or `to`;
//  - an edge is one per directed (from,to); `label` = label of the first step that made it, `flowIds` = flows in graph order, no repeats;
//  - `key` depends on ids, tier, order and edge keys ONLY (not on title, kind, file, step labels, flow names) and not on the order of the input array;
//  - model strings are the input strings, verbatim (truncation is CSS, bidi marks are the UI's `Safe`).
import { describe, expect, it } from 'vitest';
import { buildModel } from '../src/map/model.ts';
import { F, G, N, S } from './map-helpers.ts';

const ids = (m: ReturnType<typeof buildModel>): string[] => m.nodes.map((n) => n.id);
const deepFreeze = <T>(o: T): T => {
  if (o !== null && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as object)) deepFreeze(v);
  }
  return o;
};

describe('buildModel: the direct path', () => {
  it('happy-path: nodes in columns by tier, sorted by order; edges from the flow steps; one tier entry per tier; col = compacted index', () => {
    const g = G(
      [N('c', 2, 0), N('a', 0, 0), N('b', 0, 1), N('d', 4, 0)],
      [F('f1', 'one', [S('a', 'c', 'x'), S('c', 'd', 'y')]), F('f2', 'two', [S('b', 'c', 'z')])],
    );
    const m = buildModel(g);
    expect(ids(m)).toEqual(['a', 'b', 'c', 'd']);
    expect(m.nodes.map((n) => [n.id, n.tier, n.col, n.order])).toEqual([['a', 0, 0, 0], ['b', 0, 0, 1], ['c', 2, 1, 0], ['d', 4, 2, 0]]);
    expect(m.tiers).toEqual([{ tier: 0, ids: ['a', 'b'] }, { tier: 2, ids: ['c'] }, { tier: 4, ids: ['d'] }]);
    expect(m.edges.map((e) => [e.from, e.to, e.label, e.flowIds])).toEqual([['a', 'c', 'x', ['f1']], ['c', 'd', 'y', ['f1']], ['b', 'c', 'z', ['f2']]]);
    expect(m.skipped).toEqual({ edges: 0, duplicateNodes: 0 });
    expect(typeof m.key).toBe('string');
    expect(m.key.length).toBeGreaterThan(0);
    expect(new Set(m.edges.map((e) => e.key)).size, 'edge keys are unique').toBe(m.edges.length);
  });

  it('a node keeps its title, kind and file verbatim (the model never shortens or cleans text)', () => {
    const t = `<img src=x onerror=1>${'W'.repeat(5000)}‮`;
    const m = buildModel(G([N('a', 0, 0, { title: t, kind: 'db', file: 'sqlite' })]));
    expect(m.nodes[0]).toMatchObject({ id: 'a', title: t, kind: 'db', file: 'sqlite', tier: 0, order: 0, col: 0 });
  });

  it('the input graph is not changed (a frozen graph is fine) and the same input gives the same model (deterministic)', () => {
    const g = deepFreeze(G([N('b', 1, 0), N('a', 0, 0)], [F('f', 'n', [S('a', 'b'), S('a', 'ghost')])]));
    const a = buildModel(g);
    const b = buildModel(g);
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe('E130 / E131: nothing to draw', () => {
  it('E130 zero nodes: an empty model, never a throw (flows with steps are all skipped, counted)', () => {
    const m = buildModel(G([], [F('f', 'n', [S('a', 'b')])]));
    expect(m.nodes).toEqual([]);
    expect(m.edges).toEqual([]);
    expect(m.tiers).toEqual([]);
    expect(m.skipped.edges).toBe(1);
    expect(typeof m.key).toBe('string');
    expect(buildModel(G([])).skipped).toEqual({ edges: 0, duplicateNodes: 0 });
  });

  it('E131 nodes but no flows: nodes only, no edge, nothing skipped', () => {
    const m = buildModel(G([N('a', 0, 0), N('b', 2, 0)]));
    expect(ids(m)).toEqual(['a', 'b']);
    expect(m.edges).toEqual([]);
    expect(m.skipped).toEqual({ edges: 0, duplicateNodes: 0 });
  });
});

describe('E132 / rule 3: which steps become edges', () => {
  it('direction matters: a>b and b>a are two edges; the same pair in two flows is ONE edge with both flow ids (graph order, no repeats)', () => {
    const m = buildModel(G([N('a', 0, 0), N('b', 1, 0)], [F('f1', 'one', [S('a', 'b', 'go'), S('b', 'a', 'back'), S('a', 'b', 'again')]), F('f2', 'two', [S('a', 'b', 'other')])]));
    expect(m.edges.map((e) => [e.from, e.to])).toEqual([['a', 'b'], ['b', 'a']]);
    expect(m.edges[0]).toMatchObject({ label: 'go', flowIds: ['f1', 'f2'] });
    expect(m.edges[1]).toMatchObject({ label: 'back', flowIds: ['f1'] });
    expect(m.edges[0]!.key).not.toBe(m.edges[1]!.key);
  });

  it('a response step and a self-step (from === to) are not edges and are not counted as skipped', () => {
    const m = buildModel(G([N('a', 0, 0), N('b', 1, 0)], [F('f', 'n', [S('a', 'b', 'req'), S('b', 'a', 'res', true), S('a', 'a', 'self'), S('ghost', 'ghost', 'self'), S('ghost', 'a', 'res', true)])]));
    expect(m.edges.map((e) => [e.from, e.to])).toEqual([['a', 'b']]);
    expect(m.skipped.edges).toBe(0);
  });

  it('E132 a step to or from a node that does not exist is skipped and COUNTED once per step (two steps = 2, even to the same ghost)', () => {
    const m = buildModel(G([N('a', 0, 0), N('b', 1, 0)], [F('f', 'n', [S('a', 'b'), S('a', 'ghost'), S('ghost', 'b'), S('a', 'ghost')])]));
    expect(m.edges.map((e) => [e.from, e.to])).toEqual([['a', 'b']]);
    expect(m.skipped.edges).toBe(3);
  });

  it('rule 7 edge keys cannot collide even when ids contain the separator: "a>b" -> "c" and "a" -> "b>c" are two different edges with two different keys', () => {
    const m = buildModel(G([N('a>b', 0, 0), N('c', 1, 0), N('a', 0, 1), N('b>c', 1, 1)], [F('f', 'n', [S('a>b', 'c'), S('a', 'b>c')])]));
    expect(m.edges).toHaveLength(2);
    expect(new Set(m.edges.map((e) => e.key)).size).toBe(2);
    expect(m.edges.map((e) => [e.from, e.to])).toEqual([['a>b', 'c'], ['a', 'b>c']]);
  });
});

describe('E133 duplicate ids', () => {
  it('E133 the first node with an id wins, the others are dropped and counted', () => {
    const m = buildModel(G([N('x', 0, 0, { title: 'first' }), N('y', 0, 1), N('x', 4, 3, { title: 'second' }), N('x', 2, 0, { title: 'third' })]));
    expect(ids(m)).toEqual(['x', 'y']);
    expect(m.nodes[0]).toMatchObject({ title: 'first', tier: 0 });
    expect(m.skipped.duplicateNodes).toBe(2);
    expect(m.tiers).toEqual([{ tier: 0, ids: ['x', 'y'] }]);
  });
});

describe('E134 tiers: gaps and huge numbers', () => {
  it('E134 tiers 0, 3, 2147483647 become columns 0, 1, 2 (compacted); the real tier number stays on the node and in `tiers`', () => {
    const m = buildModel(G([N('a', 0, 0), N('b', 3, 0), N('c', 2147483647, 0)]));
    expect(m.nodes.map((n) => [n.id, n.tier, n.col])).toEqual([['a', 0, 0], ['b', 3, 1], ['c', 2147483647, 2]]);
    expect(m.tiers.map((t) => t.tier)).toEqual([0, 3, 2147483647]);
  });

  it('E134 a graph that starts at tier 5 still starts at column 0', () => {
    const m = buildModel(G([N('a', 5, 0), N('b', 5, 1)]));
    expect(m.nodes.map((n) => n.col)).toEqual([0, 0]);
  });
});

describe('E135 several nodes with the same (tier, order)', () => {
  it('E135 stable order: by order, then by id with a plain code-unit compare ("B" before "a", "a10" before "a2"), whatever the input order', () => {
    const a = buildModel(G([N('a', 0, 1), N('B', 0, 1), N('a2', 0, 0), N('a10', 0, 0)]));
    const b = buildModel(G([N('a10', 0, 0), N('a', 0, 1), N('a2', 0, 0), N('B', 0, 1)]));
    expect(ids(a)).toEqual(['a10', 'a2', 'B', 'a']);
    expect(ids(b)).toEqual(ids(a));
    expect(a.tiers[0]!.ids).toEqual(ids(a));
  });
});

describe('E136 / rule 7: hostile ids never reach a plain object', () => {
  const HOSTILE = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'a b', '"><x', 'url(#x)', '<img src=x onerror=1>', '‮evil', ''];
  it('rule 7 ids like __proto__ / constructor / toString work as ids: nodes and edges are kept, nothing on Object.prototype changes, the result is plain data', () => {
    const before = Object.getOwnPropertyNames(Object.prototype).sort().join();
    const nodes = HOSTILE.map((id, i) => N(id, i % 3, i));
    const steps = HOSTILE.slice(1).map((id, i) => S(HOSTILE[i]!, id, `l${i}`));
    const m = buildModel(G(nodes, [F('__proto__', 'f', steps), F('constructor', 'g', [S('__proto__', 'constructor')])]));
    expect(m.nodes.map((n) => n.id).sort()).toEqual([...HOSTILE].sort());
    expect(m.edges.length).toBe(HOSTILE.length - 1);
    expect(m.edges.find((e) => e.from === '__proto__' && e.to === 'constructor')!.flowIds).toEqual(['__proto__', 'constructor']);
    expect(Object.getOwnPropertyNames(Object.prototype).sort().join()).toBe(before);
    expect(({} as any).polluted).toBeUndefined();
    expect(JSON.parse(JSON.stringify(m)).nodes).toHaveLength(HOSTILE.length);
    expect(new Set(m.edges.map((e) => e.key)).size).toBe(m.edges.length);
  });

  it('rule 7 a duplicate `__proto__` id is a duplicate like any other (first wins, counted)', () => {
    const m = buildModel(G([N('__proto__', 0, 0, { title: 'one' }), N('__proto__', 1, 0, { title: 'two' })]));
    expect(m.nodes).toHaveLength(1);
    expect(m.nodes[0]!.title).toBe('one');
    expect(m.skipped.duplicateNodes).toBe(1);
  });

  it('E136 5000-character names and ids are kept as they are and do not slow the model down (400 of them in under 400 ms)', () => {
    const long = 'W'.repeat(5000);
    const nodes = Array.from({ length: 400 }, (_, i) => N(`${long}${i}`, i % 6, Math.floor(i / 6), { title: long }));
    const t0 = performance.now();
    const m = buildModel(G(nodes, [F('f', long, nodes.slice(1).map((n, i) => S(nodes[i].id, n.id, long)))]));
    expect(performance.now() - t0).toBeLessThan(400);
    expect(m.nodes).toHaveLength(400);
    expect(m.edges).toHaveLength(399);
    expect(m.nodes[0]!.title.length).toBe(5000);
  });
});

describe('model.key: the structural hash (decides "keep the view" or "refit", E141)', () => {
  const base = (): any[] => [N('a', 0, 0), N('b', 1, 0), N('c', 1, 1)];
  const flows = (): any[] => [F('f', 'name', [S('a', 'b', 'x')])];
  const key = (nodes: any[], fl: any[] = flows()): string => buildModel(G(nodes, fl)).key;

  it('E141 same structure, other texts: the key is the SAME (titles, kinds, files, flow names, step labels, health do not refit the view)', () => {
    const k = key(base());
    expect(key(base().map((n) => ({ ...n, title: `${n.title}!`, file: 'other.js:9', kind: 'db' })))).toBe(k);
    expect(key(base(), [F('f2', 'other name', [S('a', 'b', 'different label')])])).toBe(k);
  });

  it('the key does not depend on the order of the input arrays', () => {
    expect(key([...base()].reverse())).toBe(key(base()));
  });

  it('E141 the key changes with an id, a tier, an order, a new/removed node, a new edge, a removed edge or a reversed edge', () => {
    const k = key(base());
    const changed = [
      key([N('a', 0, 0), N('b', 1, 0), N('z', 1, 1)]),
      key([N('a', 0, 0), N('b', 2, 0), N('c', 1, 1)]),
      key([N('a', 0, 0), N('b', 1, 0), N('c', 1, 2)]),
      key([...base(), N('d', 2, 0)]),
      key(base().slice(0, 2)),
      key(base(), [F('f', 'name', [S('a', 'b', 'x'), S('a', 'c', 'x')])]),
      key(base(), []),
      key(base(), [F('f', 'name', [S('b', 'a', 'x')])]),
    ];
    for (const c of changed) expect(c).not.toBe(k);
    expect(new Set(changed).size, 'each change gives its own key').toBe(changed.length);
  });
});

describe('E139 / E140 the model has no health: recording changes never touch it', () => {
  it('E140 a graph where a node vanished and another is new gives a plain new model (no crash on the old ids)', () => {
    const m1 = buildModel(G([N('old', 0, 0), N('keep', 1, 0)]));
    const m2 = buildModel(G([N('new', 0, 0), N('keep', 1, 0)]));
    expect(ids(m1)).toEqual(['old', 'keep']);
    expect(ids(m2)).toEqual(['new', 'keep']);
    expect(m1.key).not.toBe(m2.key);
  });
});

it('shares the first node for each ID across map and finding lookups, including reserved names', () => {
  const m = buildModel(G([N('__proto__', 2, 0), N('constructor', 1, 1), N('__proto__', 0, 0)]));
  expect(m.byId.size).toBe(2);
  expect(m.byId.get('__proto__')).toBe(m.nodes[1]);
  expect(m.byId.get('constructor')).toBe(m.nodes[0]);
  expect(m.byId.has('toString')).toBe(false);
});
