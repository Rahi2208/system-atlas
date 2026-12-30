// u12-error-place (spec 12.5, P1): "the recording does not know" is not "the app is safe".
// A clean 204 and no JSON error of the node's own, BUT the recording holds a client error WITHOUT A PLACE (no nodeId, and no file or no line) whose
// text names JSON (any flow, a late error can land on another action): the finding is kept as a static finding (`source: 'code'`, default
// severity/confidence, no link). Without such an error the old `finding.suppressed` behavior is unchanged.
// Pure functions, golden recording edited as copies in memory.
import { describe, expect, it } from 'vitest';
import { RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Finding, RuntimeRecording } from '@system-atlas/schema';
import { findFindings } from '../src/index.ts';
import { NODE, clone, copingRecording, deleteFlow, graphOf, handGraph, handRecording } from './helpers.ts';

const run = (recording?: RuntimeRecording) => findFindings({ graph: graphOf('team-chat'), ...(recording ? { recording } : {}) });
const valid = (r: RuntimeRecording): RuntimeRecording => RuntimeRecordingSchema.parse(clone(r));
const JSON_MSG = "SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input";
const copes = (r: ReturnType<typeof run>): void => {
  expect(r.findings).toEqual([]);
  expect(r.diagnostics).toEqual([{ code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', NODE] }]);
};
const kept = (r: ReturnType<typeof run>): Finding => {
  expect(r.diagnostics.filter((d) => d.code === 'finding.suppressed')).toEqual([]);
  expect(r.findings).toHaveLength(1);
  const f = r.findings[0] as Finding;
  const staticOnly = run().findings[0] as Finding; // no recording at all: the plain static finding
  expect(f.source).toBe('code');
  expect(f.link).toBeUndefined();
  expect(f.severity).toBe(staticOnly.severity);
  expect(f.confidence).toBe(staticOnly.confidence);
  expect(f.file).toBe(staticOnly.file);
  expect(f.line).toBe(staticOnly.line);
  expect(f.nodeId).toBe(NODE);
  expect(f.evidence.some((e) => e.kind === 'recording')).toBe(false);
  return f;
};
const withUnplaced = (errors: RuntimeRecording['flows'][number]['clientErrors'], where: 'own' | 'otherAction' = 'own'): RuntimeRecording => {
  const rec = copingRecording();
  if (where === 'own') deleteFlow(rec).clientErrors = errors;
  else rec.flows.push({ actionId: 'a1', flowId: null, steps: [], clientErrors: errors });
  return valid(rec);
};

describe('u12 P1: an unplaced JSON error keeps the finding (static)', () => {
  it('P1 RED: clean 204, the only error has no nodeId, no file, no line, and names JSON -> the finding stays, source code, no link', () => {
    kept(run(withUnplaced([{ message: JSON_MSG }])));
  });
  it('P1 RED: the unplaced JSON error sits in a flowId:null flow of ANOTHER action -> the finding stays', () => {
    kept(run(withUnplaced([{ message: JSON_MSG }], 'otherAction')));
  });
  it('P1 RED: a file but NO line (and no nodeId) is still unplaced -> the finding stays', () => {
    kept(run(withUnplaced([{ message: JSON_MSG, file: 'client/src/api.js' }])));
  });
  it('P1 RED: a line but NO file (and no nodeId) is still unplaced -> the finding stays', () => {
    kept(run(withUnplaced([{ message: JSON_MSG, line: 18 }])));
  });
  it('P1 RED: a placed error of the node (no JSON) next to an unplaced JSON error -> the finding stays', () => {
    kept(run(withUnplaced([{ message: 'TypeError: x is not a function', file: 'client/src/api.js', line: 18, nodeId: NODE }, { message: JSON_MSG }])));
  });
});

describe('u12 P1: everything else keeps the old behavior', () => {
  it('P1 GREEN: the app copes, no client error at all -> zero findings + one finding.suppressed (unchanged)', () => {
    copes(run(valid(copingRecording())));
  });
  it('P1 GREEN: an unplaced error WITHOUT "JSON" in the text -> still suppressed', () => {
    copes(run(withUnplaced([{ message: 'TypeError: x is not a function' }])));
  });
  it('P1 GREEN: "json" in lower case is not "JSON" (A-M4.1-6) -> still suppressed', () => {
    copes(run(withUnplaced([{ message: 'failed to read json body' }])));
  });
  it('P1 GREEN: a JSON error that HAS a place (file + line, no nodeId) is not unplaced -> still suppressed', () => {
    copes(run(withUnplaced([{ message: JSON_MSG, file: 'client/src/other.js', line: 3 }])));
  });
  it('P1 GREEN: a JSON error placed on ANOTHER node (nodeId set) is not unplaced -> still suppressed', () => {
    copes(run(withUnplaced([{ message: JSON_MSG, file: 'client/src/other.js', line: 3, nodeId: 'client:client/src/other.js#other' }])));
  });
  it('P1 GREEN: the node\'s own placed JSON error still gives the recorded finding (rec/high)', () => {
    const rec = copingRecording();
    deleteFlow(rec).clientErrors = [{ message: JSON_MSG, file: 'client/src/api.js', line: 18, nodeId: NODE }];
    const f = run(valid(rec)).findings[0] as Finding;
    expect(f).toMatchObject({ source: 'rec', severity: 'high' });
  });
});

it('G2: all candidate flows use the current recording when calls alternate between clean and uncertain 204s', () => {
  const graph = handGraph([{ fn: 'deleteFirst', path: '/api/first' }, { fn: 'deleteSecond', path: '/api/second' }]);
  const nodeIds = ['client:client/src/api.js#deleteFirst', 'client:client/src/api.js#deleteSecond'];
  const clean = handRecording(graph.flows.map(({ id }, i) => ({ flowId: id, fnId: nodeIds[i]!, httpStatus: 204 })));
  const uncertain = clone(clean);
  uncertain.flows.unshift({ actionId: 'a0', flowId: null, steps: [], clientErrors: [{ message: JSON_MSG }] });

  const expectedClean = {
    schemaVersion: 1,
    findings: [],
    diagnostics: nodeIds.map((nodeId) => ({ code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', nodeId] })),
  };
  const expectedStatic = findFindings({ graph });
  expect(expectedStatic.findings).toHaveLength(2);
  expect(findFindings({ graph, recording: clean })).toEqual(expectedClean);
  expect(findFindings({ graph, recording: valid(uncertain) })).toEqual(expectedStatic);
  expect(findFindings({ graph, recording: clean })).toEqual(expectedClean);
});
