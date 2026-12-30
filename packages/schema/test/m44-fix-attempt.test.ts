// M4.4a tests-first (tester): the FixAttempt schema and the codes that slice 4a needs, from "M4.4 SPEC > Contract (4a)".
// RED ON PURPOSE until the coder replaces the M1 `FixAttempt` interface stub with a strict Zod schema.
// Scope: 4a only. The server-only codes (`fix.needsRecording`, `finding.unknown`, `finding.ignored`) and the `fix` job wiring belong to 4b
// and are NOT tested here (F-1 in 03-tests.md). Pinned readings: F-1, F-2.
/* eslint-disable @typescript-eslint/no-explicit-any -- the tests mutate deep parts of untyped sample objects on purpose */
import { describe, expect, it } from 'vitest';
import * as schema from '../src/index.ts';
import {
  API_ERROR_CODES,
  API_ERROR_STATUS,
  JOB_KINDS,
  JobKindSchema,
  JobRequestSchema,
  SseJobEventSchema,
} from '../src/index.ts';
import type { AtlasErrorCode } from '../src/index.ts';

const FixAttemptSchema = (schema as any).FixAttemptSchema as
  { safeParse(v: unknown): { success: boolean }; parse(v: unknown): any } | undefined;
const need = () => {
  if (!FixAttemptSchema)
    throw new Error(
      'FixAttemptSchema is not exported by @system-atlas/schema yet (M4.4a, RED on purpose)',
    );
  return FixAttemptSchema;
};
const sample = (): Record<string, any> => ({
  id: 'fix-1',
  findingId: 'no-json-on-204:client:client/src/api.js#deleteMessage:route:DELETE /api/messages/:id',
  candidateId: 'guard-status',
  result: 'verified',
  heldBecause: [],
  file: 'client/src/api.js',
  diff: [
    {
      kind: 'ctx',
      text: '  const res = await fetch(`/api/messages/${id}`, { method: "DELETE" });',
    },
    { kind: 'add', text: '  if (res.status === 204) return null;' },
    { kind: 'ctx', text: '  return res.json();' },
  ],
  createdAt: 1_764_374_400_000,
});
const ok = (v: unknown) => need().safeParse(v).success;
const mutate = (f: (s: Record<string, any>) => void) => {
  const s = sample();
  f(s);
  return s;
};

describe('FixAttemptSchema (strict Zod, B7)', () => {
  it('happy-path: a verified attempt and a held attempt with reasons parse', () => {
    expect(ok(sample())).toBe(true);
    expect(
      ok(
        mutate((s) => {
          s.result = 'held';
          s.heldBecause = ['finding.remains', 'tests.broke:a.test.js::x'];
          s.candidateId = 'drop-json';
        }),
      ),
    ).toBe(true);
  });
  it('S1: the schema is exported and the old interface stub shape (n, candidate, string diff) is gone', () => {
    expect(FixAttemptSchema).toBeDefined();
    expect(ok({ n: 1, candidate: 'guard-status', result: 'verified', diff: 'x' })).toBe(false);
  });
  it('S2 (contract comment: newText and baseSha256 NEVER leave the server): extra keys are rejected (strict)', () => {
    for (const k of ['newText', 'baseSha256', 'n', 'extra'])
      expect(
        ok(
          mutate((s) => {
            s[k] = 'x';
          }),
        ),
        k,
      ).toBe(false);
  });
  it('S3: every field is required', () => {
    for (const k of Object.keys(sample()))
      expect(
        ok(
          mutate((s) => {
            delete s[k];
          }),
        ),
        `missing ${k}`,
      ).toBe(false);
  });
  it('S4: candidateId and result are closed enums', () => {
    expect(
      ok(
        mutate((s) => {
          s.candidateId = 'other';
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.result = 'ok';
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.result = 'VERIFIED';
        }),
      ),
    ).toBe(false);
  });
  it('S5: id <= 64, findingId <= 512, file <= 512 characters, and no control characters in any plain string', () => {
    expect(
      ok(
        mutate((s) => {
          s.id = 'a'.repeat(64);
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        mutate((s) => {
          s.id = 'a'.repeat(65);
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.findingId = 'a'.repeat(512);
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        mutate((s) => {
          s.findingId = 'a'.repeat(513);
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.file = 'a'.repeat(512);
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        mutate((s) => {
          s.file = 'a'.repeat(513);
        }),
      ),
    ).toBe(false);
    for (const bad of ['a\nb', 'a\u0000b', 'a\tb', 'a\u007fb', 'a\u009fb']) {
      expect(
        ok(
          mutate((s) => {
            s.id = bad;
          }),
        ),
        JSON.stringify(bad),
      ).toBe(false);
      expect(
        ok(
          mutate((s) => {
            s.findingId = bad;
          }),
        ),
        JSON.stringify(bad),
      ).toBe(false);
      expect(
        ok(
          mutate((s) => {
            s.file = bad;
          }),
        ),
        JSON.stringify(bad),
      ).toBe(false);
      expect(
        ok(
          mutate((s) => {
            s.heldBecause = [bad];
          }),
        ),
        JSON.stringify(bad),
      ).toBe(false);
    }
  });
  it('S6: heldBecause has at most 20 entries of at most 200 characters', () => {
    expect(
      ok(
        mutate((s) => {
          s.heldBecause = Array.from({ length: 20 }, (_, i) => `r${i}`);
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        mutate((s) => {
          s.heldBecause = Array.from({ length: 21 }, (_, i) => `r${i}`);
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.heldBecause = ['a'.repeat(200)];
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        mutate((s) => {
          s.heldBecause = ['a'.repeat(201)];
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.heldBecause = [1];
        }),
      ),
    ).toBe(false);
  });
  it('S7: diff has at most 200 lines; a line has kind ctx|add|del, text <= 400, and no extra key', () => {
    const line = { kind: 'add', text: 'x' };
    expect(
      ok(
        mutate((s) => {
          s.diff = Array.from({ length: 200 }, () => line);
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        mutate((s) => {
          s.diff = Array.from({ length: 201 }, () => line);
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.diff = [{ kind: 'add', text: 'x'.repeat(400) }];
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        mutate((s) => {
          s.diff = [{ kind: 'add', text: 'x'.repeat(401) }];
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.diff = [{ kind: 'hunk', text: 'x' }];
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.diff = [{ kind: 'add', text: 'x', n: 1 }];
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.diff = [{ kind: 'add' }];
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.diff = 'a string';
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.diff = [];
        }),
      ),
    ).toBe(true); // a held attempt with nothing applicable has no diff
  });
  it('S8: diff text is NOT limited to plain text here (the UI renders it as text, F6): a tab or a bidi mark is accepted', () => {
    expect(
      ok(
        mutate((s) => {
          s.diff = [{ kind: 'ctx', text: '\treturn ‮res.json();' }];
        }),
      ),
    ).toBe(true);
  });
  it('S9: createdAt is a number', () => {
    expect(
      ok(
        mutate((s) => {
          s.createdAt = '1';
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        mutate((s) => {
          s.createdAt = null;
        }),
      ),
    ).toBe(false);
  });
  it('S10: not an object / null / array is rejected, no throw', () => {
    for (const v of [null, undefined, 1, 'x', [], [sample()]]) expect(ok(v)).toBe(false);
  });
});

describe('codes that 4a needs (F-1)', () => {
  const APPLY_CODES = [
    'apply.noGit',
    'apply.noCommit',
    'apply.untracked',
    'apply.special',
    'apply.dirty',
    'apply.stale',
    'apply.mixedEol',
    'apply.branchConflict',
    'apply.git',
    'apply.done',
  ] as const;
  it('A1: every apply.* code applyAttempt throws is an API error code with HTTP 409 (the server maps a thrown AtlasError by this table)', () => {
    for (const c of APPLY_CODES) {
      expect(API_ERROR_CODES, c).toContain(c);
      expect((API_ERROR_STATUS as Record<string, number>)[c], c).toBe(409);
    }
  });
  it('A2 (type level, checked by `pnpm typecheck`, not by vitest): the same codes are valid `AtlasErrorCode`s', () => {
    const all: AtlasErrorCode[] = [...APPLY_CODES];
    expect(all).toHaveLength(10);
  });
  it('A3: JobKind gains `fix` and the SSE job event can carry it', () => {
    expect(JOB_KINDS).toContain('fix');
    expect(JOB_KINDS).toEqual(expect.arrayContaining(['analyze', 'test', 'record']));
    expect(JobKindSchema.safeParse('fix').success).toBe(true);
    expect(
      SseJobEventSchema.safeParse({ jobId: 'j1', kind: 'fix', status: 'running', step: 'copy' })
        .success,
    ).toBe(true);
  });
  it('A4 (F-2, pinned): `POST /api/jobs` ({ kind }) must NOT accept `fix`: a fix job needs a findingId and has its own endpoint', () => {
    expect(JobRequestSchema.safeParse({ kind: 'fix' }).success).toBe(false);
    for (const k of ['analyze', 'test', 'record'])
      expect(JobRequestSchema.safeParse({ kind: k }).success, k).toBe(true);
  });
  it('A5: no existing API code or status changed (regression pin, green on purpose)', () => {
    expect(API_ERROR_STATUS['trust.required']).toBe(403);
    expect(API_ERROR_STATUS['job.busy']).toBe(409);
    expect(API_ERROR_STATUS['not.found']).toBe(404);
  });
});
