/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): valid fix data for the web tests (built through nothing but plain objects; the strict schema decides in the code under test).
export const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
export function attempt(i = 1, over: Record<string, unknown> = {}): any {
  return {
    id: `fix-${String(i).padStart(16, '0')}`,
    findingId: 'no-json-on-204:client/src/api.js:18',
    candidateId: 'guard-status',
    result: 'verified',
    heldBecause: [],
    file: 'client/src/api.js',
    diff: [
      { kind: 'ctx', text: '  const res = await fetch(`/api/messages/${id}`, { method: "DELETE" });' },
      { kind: 'add', text: '  if (res.status === 204) return null;' },
      { kind: 'ctx', text: '  return res.json();' },
    ],
    createdAt: 1_764_374_400_000 + i,
    ...over,
  };
}
export const fixesResponse = (list: any[] = [attempt(1)]): any => ({ apiVersion: 1, fixes: list });
export const applyResponse = (over: Record<string, unknown> = {}): any => ({ apiVersion: 1, branch: 'atlas/fix-1', commit: COMMIT, identity: 'user', ...over });
/** a `rec` finding with both candidates, as the real server gives it after a recording */
export function recFinding(finding: (i: number, o?: Record<string, unknown>) => any, over: Record<string, unknown> = {}): any {
  const f = finding(1, { source: 'rec', severity: 'high', confidence: 'high', ...over });
  f.candidates = [
    f.candidates[0],
    { id: 'drop-json', message: { code: 'fix.dropJson', args: ['fn1', 'client/src/f1.js:1'] }, target: f.candidates[0].target },
  ];
  return f;
}
