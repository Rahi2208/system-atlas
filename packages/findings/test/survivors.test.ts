// M4.1 pass 2 (tester): tests written for the SURVIVORS of the mutant pass (see 03-tests.md "M4.1 pass 2", table). Linux only for now.
// Each test name carries the mutant id (Mxx) it was written to kill. All of them are GREEN on the current code (the code is right,
// the old tests were too weak) unless the name says RED.
import { describe, expect, it } from 'vitest';
import { FindingsResultSchema } from '@system-atlas/schema';
import type { Finding } from '@system-atlas/schema';
import { findFindings } from '../src/index.ts';
import { NODE, clone, copingRecording, deleteFlow, golden, graphOf, handGraph, handRecording } from './helpers.ts';

const JSON_MSG = "SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input";
const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe('sort keys (M06b severity, M06e id): each key of "severity, confidence, file, line, id" is needed on its own', () => {
  it('M06b GREEN: rec with link time (high/MED) in file z.js comes BEFORE a code finding (med/med) in file a.js: severity beats file when the confidence is equal', () => {
    const g = handGraph([
      { fn: 'fa', file: 'client/a.js', path: '/a', line: 10 },
      { fn: 'fz', file: 'client/z.js', path: '/z', line: 10 },
    ]);
    const fzId = 'client:client/z.js#fz';
    const rec = handRecording([{ flowId: 'request:DELETE /z', fnId: fzId, httpStatus: 204, link: 'time', errors: [{ message: JSON_MSG, nodeId: fzId, file: 'client/z.js', line: 12 }] }]);
    const r = findFindings({ graph: g, recording: rec });
    expect(r.findings.map((f) => [f.file, f.severity, f.confidence])).toEqual([['client/z.js', 'high', 'med'], ['client/a.js', 'med', 'med']]);
  });
  it('M06e GREEN: two findings equal in severity, confidence, file and line, graph flows in REVERSE id order: the id decides (/a before /b)', () => {
    const g = handGraph([
      { fn: 'f', path: '/b', line: 10 },
      { fn: 'f', path: '/a', line: 10 },
    ]);
    expect(g.flows.map((f) => f.id)).toEqual(['request:DELETE /b', 'request:DELETE /a']);
    expect(findFindings({ graph: g }).findings.map((f) => f.routeNodeId)).toEqual(['route:DELETE /a', 'route:DELETE /b']);
  });
});

describe('error line checks (M19d, M19e, M19g): a usable error place is a relative file AND an integer line >= 1', () => {
  const run = (file: string, line: number) => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [{ message: JSON_MSG, file, line, nodeId: NODE }]; // not re-parsed on purpose: -1 and 1.5 are what a buggy producer sends
    const r = findFindings({ graph: graphOf('team-chat'), recording: rec });
    expect(() => FindingsResultSchema.parse(JSON.parse(JSON.stringify(r)))).not.toThrow();
    return r.findings[0] as Finding;
  };
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    it(`M19d/M19e GREEN: error line ${bad} in ANOTHER file (so the "line < function start" rule cannot save it) -> fall back to the node client/src/api.js:15`, () => {
      expect(run('client/src/other.js', bad)).toMatchObject({ source: 'rec', file: 'client/src/api.js', line: 15 });
    });
  }
  it('M19g GREEN (reading, listed as ambiguous): an error in ANOTHER file at line 3 (< 15, but the 15 is a line of api.js) is a usable place: kept as client/src/other.js:3', () => {
    expect(run('client/src/other.js', 3)).toMatchObject({ source: 'rec', file: 'client/src/other.js', line: 3 });
  });
});

describe('cut strings (M22 surrogate repair, M40 suppression arg)', () => {
  it('M22 GREEN: an astral character (emoji) that straddles the 512 cut never leaves a lone surrogate in id, nodeId, file or any arg', () => {
    const fn = `${'a'.repeat(486)}\u{1F600}tail`; // "client:client/src/api.js#" is 25 units: the emoji sits on units 511 and 512
    const g = handGraph([{ fn, path: '/x', line: 10 }]);
    const r = findFindings({ graph: g });
    const f = r.findings[0] as Finding;
    expect(f.nodeId.length).toBeLessThanOrEqual(512);
    expect(f.nodeId.length).toBe(511); // the half pair was removed, not kept
    for (const s of [f.id, f.nodeId, f.routeNodeId, f.flowId, f.file, ...f.evidence.map((e) => e.ref), ...f.message.args.map(String), ...f.candidates.flatMap((c) => [c.target.nodeId, ...c.message.args.map(String)])]) {
      expect(lone.test(s), JSON.stringify(s.slice(-12))).toBe(false);
    }
  });
  it('M40 GREEN: the nodeId in a finding.suppressed arg is cleaned and cut like everywhere else (control characters gone, at most 512 units)', () => {
    const fn = `x\u0007\u0000${'b'.repeat(2000)}`;
    const g = handGraph([{ fn, path: '/x', line: 10 }]);
    const fnId = g.nodes.find((n) => n.kind === 'client')?.id as string;
    const rec = handRecording([{ flowId: 'request:DELETE /x', fnId: 'client:client/src/api.js#f', httpStatus: 204 }]); // clean 204, no JSON error: the app copes
    for (const st of (rec.flows[0] as { steps: { from: string; to: string }[] }).steps) {
      if (st.from === 'client:client/src/api.js#f') st.from = fnId; // the hostile id, set after the schema (the recording schema would refuse it)
      if (st.to === 'client:client/src/api.js#f') st.to = fnId;
    }
    const r = findFindings({ graph: g, recording: rec });
    expect(r.findings).toEqual([]);
    expect(r.diagnostics).toHaveLength(1);
    const [rule, nodeId] = (r.diagnostics[0] as { args: string[] }).args;
    expect(rule).toBe('no-json-on-204');
    expect(nodeId).not.toMatch(/\p{Cc}/u);
    expect(nodeId?.length).toBeLessThanOrEqual(512);
    expect(nodeId?.startsWith('client:client/src/api.js#xbbb')).toBe(true);
  });
});

describe('parsesJson is exactly `true` (M39): other truthy values from a hand-made or old graph do not count', () => {
  for (const odd of [1, 'true', {}, []]) {
    it(`M39 GREEN: meta.parsesJson = ${JSON.stringify(odd)} (not the boolean true) -> no finding, no diagnostic`, () => {
      const g = clone(graphOf('team-chat'));
      const node = g.nodes.find((n) => n.id === NODE);
      if (!node?.meta) throw new Error('golden graph changed');
      (node.meta as Record<string, unknown>).parsesJson = odd;
      expect(findFindings({ graph: g, recording: copingRecording() })).toEqual({ schemaVersion: 1, findings: [], diagnostics: [] });
      expect(findFindings({ graph: g })).toEqual({ schemaVersion: 1, findings: [], diagnostics: [] });
    });
  }
});
