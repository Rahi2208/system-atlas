// u12-error-place (spec 12.5, P3): `recordWithRetry(attempt, signal)` = the choice between the first recording and its retries, without a browser.
// An attempt is one whole observe + join + health + parse; `flows`, `health` and `diagnostics` of the result always come from ONE attempt.
// Unplaced error = no nodeId and (no file or no line). A retry replaces the first result ONLY when: it is not truncated, it has no unplaced error,
// and every unplaced error of the first result has its OWN placed partner in the retry (same message by the observe.ts rule, one to one).
// At most 3 attempts. A throw in a retry keeps the first result and stops, except `aborted`, which is thrown. Pure: fake attempts only.
import { describe, expect, it } from 'vitest';
import { AtlasError } from '@system-atlas/runner';
import { RuntimeRecordingSchema } from '@system-atlas/schema';
import type { RecordedClientError, RuntimeRecording } from '@system-atlas/schema';
import { sameMessage } from '../src/observe.ts';
import { parseRecording, recordWithRetry } from '../src/record.ts';

const JSON_MSG = "SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input";
const PLACED = { file: 'client/src/api.js', line: 18, nodeId: 'client:client/src/api.js#deleteMessage' };

interface Spec {
  /** the client errors, put in the one flow of action a1 */
  errors?: RecordedClientError[];
  /** more errors, in a flowId:null flow of action a2 (a late error lands on another action) */
  late?: RecordedClientError[];
  truncated?: boolean;
  tag: string;
}
/** a valid recording; `tag` shows in health + diagnostics so a test can tell which attempt a result came from */
function rec(s: Spec): RuntimeRecording {
  return RuntimeRecordingSchema.parse({
    schemaVersion: 1,
    isolation: 'none',
    cpuEnforced: false,
    memoryEnforced: false,
    networkBlocked: 'best-effort',
    guard: 'best-effort',
    guardNotCovered: [],
    pageApisRemoved: [],
    workerApisRemoved: [],
    browserSandbox: true,
    actions: [
      { id: 'a1', kind: 'click', label: 'x', selector: '' },
      { id: 'a2', kind: 'click', label: 'y', selector: '' },
    ],
    flows: [
      { actionId: 'a1', flowId: 'request:DELETE /api/messages/:id', steps: [], clientErrors: s.errors ?? [] },
      ...(s.late ? [{ actionId: 'a2', flowId: null, steps: [], clientErrors: s.late }] : []),
    ],
    health: [{ nodeId: `n:${s.tag}`, status: 'ok', hits: 1 }],
    truncated: s.truncated ?? false,
    diagnostics: [{ code: 'client.error', severity: 'warn', args: [s.tag, 'x'] }],
  });
}
const tagOf = (r: RuntimeRecording): string => r.health[0]?.nodeId.slice(2) ?? '';
/** the attempts are given in order; the fake counts how many were started */
function seq(...items: (RuntimeRecording | Error)[]): { attempt: () => Promise<RuntimeRecording>; calls: () => number } {
  let n = 0;
  return {
    attempt: async () => {
      const it = items[Math.min(n, items.length - 1)] as RuntimeRecording | Error;
      n++;
      if (it instanceof Error) throw it;
      return it;
    },
    calls: () => n,
  };
}
const unplaced = (message = JSON_MSG): RecordedClientError => ({ message });
const placed = (message = JSON_MSG): RecordedClientError => ({ message, ...PLACED });

describe('u12 P3: when there is nothing to retry', () => {
  it('P3 RED: no unplaced error -> ONE attempt, the first result as it is (identity)', async () => {
    const first = rec({ tag: 'first', errors: [placed()] });
    const s = seq(first, rec({ tag: 'retry' }));
    expect(await recordWithRetry(s.attempt)).toBe(first);
    expect(s.calls()).toBe(1);
  });
  it('P3 RED: a file+line error without nodeId is placed (it has a place) -> one attempt', async () => {
    const first = rec({ tag: 'first', errors: [{ message: JSON_MSG, file: 'client/src/x.js', line: 3 }] });
    const s = seq(first, rec({ tag: 'retry' }));
    expect(await recordWithRetry(s.attempt)).toBe(first);
    expect(s.calls()).toBe(1);
  });
  it('P3 RED: the first result is truncated -> ONE attempt even with an unplaced error', async () => {
    const first = rec({ tag: 'first', truncated: true, errors: [unplaced()] });
    const s = seq(first, rec({ tag: 'retry', errors: [placed()] }));
    expect(await recordWithRetry(s.attempt)).toBe(first);
    expect(s.calls()).toBe(1);
  });
  it('P3 RED: the signal is already aborted after the first attempt -> no retry, the first result is used', async () => {
    const ac = new AbortController();
    const first = rec({ tag: 'first', errors: [unplaced()] });
    const retry = rec({ tag: 'retry', errors: [placed()] });
    let n = 0;
    const attempt = async (): Promise<RuntimeRecording> => {
      n++;
      if (n === 1) {
        ac.abort();
        return first;
      }
      return retry;
    };
    expect(await recordWithRetry(attempt, ac.signal)).toBe(first);
    expect(n).toBe(1);
  });
  it('P3 RED: the FIRST attempt throws -> the error goes out, one attempt', async () => {
    const s = seq(new AtlasError('browser.missing', 'browser.missing'));
    await expect(recordWithRetry(s.attempt)).rejects.toMatchObject({ code: 'browser.missing' });
    expect(s.calls()).toBe(1);
  });
});

describe('u12 P3: a retry that is allowed to replace the first result', () => {
  it('P3 RED: the unplaced error comes back placed -> the retry is used, and flows + health + diagnostics are ALL the retry\'s (never mixed)', async () => {
    const first = rec({ tag: 'first', errors: [unplaced()] });
    const retry = rec({ tag: 'retry', errors: [placed()] });
    const s = seq(first, retry);
    const out = await recordWithRetry(s.attempt);
    expect(out).toBe(retry);
    expect(tagOf(out)).toBe('retry');
    expect(out.diagnostics[0]?.args[0]).toBe('retry');
    expect(out.flows).toBe(retry.flows);
    expect(s.calls()).toBe(2);
  });
  it('P3 RED: containment pair (the first text is inside the retry text) -> retry used', async () => {
    const first = rec({ tag: 'first', errors: [unplaced('Unexpected end of JSON input')] });
    const retry = rec({ tag: 'retry', errors: [placed("SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input")] });
    expect(tagOf(await recordWithRetry(seq(first, retry).attempt))).toBe('retry');
  });

  it('P3: normalizes the Uncaught prefix and whitespace before pairing short messages', async () => {
    const first = rec({ tag: 'first', errors: [unplaced('Uncaught   a   b')] });
    const retry = rec({ tag: 'retry', errors: [placed('a b')] });
    const s = seq(first, retry);
    expect(await recordWithRetry(s.attempt)).toBe(retry);
    expect(s.calls()).toBe(2);
  });
  it('P3 RED (round 5, turned around): the partner on ANOTHER action (a late error) is NOT a partner -> the first result stays', async () => {
    const first = rec({ tag: 'first', errors: [unplaced()] });
    const retry = rec({ tag: 'retry', late: [placed()] });
    expect(await recordWithRetry(seq(first, retry).attempt)).toBe(first);
  });
  it('P3 RED: two unplaced errors with the same text and TWO placed partners -> one to one -> retry used', async () => {
    const first = rec({ tag: 'first', errors: [unplaced(), unplaced()] });
    const retry = rec({ tag: 'retry', errors: [placed(), placed()] });
    expect(tagOf(await recordWithRetry(seq(first, retry).attempt))).toBe('retry');
  });
  it('P3 RED: the pairing is a true matching, not greedy: A pairs with {x, y}, B only with {x} -> still one to one', async () => {
        const A = 'Unexpected end of JSON input';
    const B = 'Failed to execute json on Response: Unexpected end of JSON input';
    const first = rec({ tag: 'first', errors: [unplaced(A), unplaced(B)] });
    const retry = rec({ tag: 'retry', errors: [placed(B), placed(`SyntaxError: ${A} and more words`)] });
    // B's text is inside retry error 1 only; A is inside both. A greedy pick of retry error 1 for A would strand B.
    expect(tagOf(await recordWithRetry(seq(first, retry).attempt))).toBe('retry');
  });
  it('P3 RED: the first retry is refused, the SECOND is allowed -> the second is used (3 attempts)', async () => {
    const first = rec({ tag: 'first', errors: [unplaced()] });
    const bad = rec({ tag: 'bad', errors: [unplaced()] });
    const good = rec({ tag: 'good', errors: [placed()] });
    const s = seq(first, bad, good);
    expect(tagOf(await recordWithRetry(s.attempt))).toBe('good');
    expect(s.calls()).toBe(3);
  });
});

describe('u12 P3: a retry that must NOT replace the first result (an error that vanished is not proof)', () => {
  const first = (): RuntimeRecording => rec({ tag: 'first', errors: [unplaced()] });
  it('P3 RED: the error vanished in the retry -> the first result; never more than 3 attempts', async () => {
    const f = first();
    const s = seq(f, rec({ tag: 'retry' }));
    expect(await recordWithRetry(s.attempt)).toBe(f);
    expect(s.calls()).toBeLessThanOrEqual(3);
  });
  it('P3 RED: every attempt is unpaired -> the first result after exactly 3 attempts (2 retries)', async () => {
    const f = first();
    const s = seq(f, rec({ tag: 'r1' }), rec({ tag: 'r2' }));
    expect(await recordWithRetry(s.attempt)).toBe(f);
    expect(s.calls()).toBe(3);
  });
  it('P3 RED: the retry is truncated, even with a good partner -> the first result', async () => {
    const f = first();
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', truncated: true, errors: [placed()] })).attempt)).toBe(f);
  });
  it('P3 RED: the retry has a partner AND a new unplaced error -> the first result', async () => {
    const f = first();
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed(), unplaced('another boom text')] })).attempt)).toBe(f);
  });
  it('P3 RED: two unplaced errors in the first, only ONE partner in the retry -> not one to one -> the first result', async () => {
    const f = rec({ tag: 'first', errors: [unplaced(), unplaced()] });
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed()] })).attempt)).toBe(f);
  });
  it('P3 RED: the partner has another message -> the first result', async () => {
    const f = first();
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed('TypeError: something else entirely')] })).attempt)).toBe(f);
  });
  it('P3 RED: very short messages (< 8 characters) pair only when equal: "boom" vs "boomerang" is NOT a pair', async () => {
    const f = rec({ tag: 'first', errors: [unplaced('boom')] });
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed('boomerang')] })).attempt)).toBe(f);
  });
  it('P3 RED: very short messages that are EQUAL do pair', async () => {
    const f = rec({ tag: 'first', errors: [unplaced('boom')] });
    expect(tagOf(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed('boom')] })).attempt))).toBe('r');
  });
  it('P3 RED: a partner that is itself unplaced (file but no line) is no partner -> the first result', async () => {
    const f = first();
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [{ message: JSON_MSG, file: 'client/src/api.js' }] })).attempt)).toBe(f);
  });
});

describe('u12 P3: a retry that throws', () => {
  it('P3: a retry with non-array clientErrors fails validation and keeps the first result', async () => {
    const first = rec({ tag: 'first', errors: [unplaced()] });
    const retry = rec({ tag: 'retry', errors: [placed()] });
    const malformed = { ...retry, flows: [{ ...retry.flows[0], clientErrors: {} }] };
    expect(() => parseRecording(malformed)).toThrow(expect.objectContaining({ code: 'recording.invalid' }));
    let calls = 0;
    const attempt = async () => ++calls === 1 ? first : parseRecording(malformed);
    expect(await recordWithRetry(attempt)).toBe(first);
    expect(calls).toBe(2);
  });

  it('P3: abort after a rejected retry prevents the third attempt', async () => {
    const controller = new AbortController();
    const first = rec({ tag: 'first', errors: [unplaced()] });
    const rejected = rec({ tag: 'rejected' });
    let calls = 0;
    const attempt = async () => {
      calls++;
      if (calls === 1) return first;
      controller.abort();
      return rejected;
    };
    expect(await recordWithRetry(attempt, controller.signal)).toBe(first);
    expect(calls).toBe(2);
  });

  it('P3 RED: a plain error in the retry -> the first result, and no further attempt', async () => {
    const f = rec({ tag: 'first', errors: [unplaced()] });
    const s = seq(f, new Error('app died'));
    expect(await recordWithRetry(s.attempt)).toBe(f);
    expect(s.calls()).toBe(2);
  });
  it('P3 RED: an AtlasError that is not `aborted` in the retry -> the first result', async () => {
    const f = rec({ tag: 'first', errors: [unplaced()] });
    const s = seq(f, new AtlasError('app.startFailed', 'app.startFailed'));
    expect(await recordWithRetry(s.attempt)).toBe(f);
    expect(s.calls()).toBe(2);
  });
  it('P3 RED: `aborted` in the retry is thrown, the first result is not returned', async () => {
    const f = rec({ tag: 'first', errors: [unplaced()] });
    const s = seq(f, new AtlasError('aborted', 'aborted'));
    await expect(recordWithRetry(s.attempt)).rejects.toMatchObject({ code: 'aborted' });
    expect(s.calls()).toBe(2);
  });
  it('P3 RED: `aborted` in the SECOND retry is thrown too', async () => {
    const f = rec({ tag: 'first', errors: [unplaced()] });
    const s = seq(f, rec({ tag: 'r1' }), new AtlasError('aborted', 'aborted'));
    await expect(recordWithRetry(s.attempt)).rejects.toMatchObject({ code: 'aborted' });
    expect(s.calls()).toBe(3);
  });
});

describe('u12 round 2: ALL errors of the first result are paired one to one (a placed error cannot stand in for a vanished unplaced one)', () => {
  const A = placed();
  const B = unplaced();
  it('R2 RED: first [A placed, B unplaced, same message], retry only [A] -> B vanished -> the first result', async () => {
    const f = rec({ tag: 'first', errors: [A, B] });
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed()] })).attempt)).toBe(f);
  });
  it('R2 RED: the same with the error order reversed ([B, A]) -> the first result', async () => {
    const f = rec({ tag: 'first', errors: [B, A] });
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed()] })).attempt)).toBe(f);
  });
  it('R2 GREEN: first [A, B], retry [A, B now placed] (two errors, same message) -> the retry is used', async () => {
    const f = rec({ tag: 'first', errors: [A, B] });
    expect(tagOf(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed(), placed()] })).attempt))).toBe('r');
  });
  it('R2 GREEN: the same with the error order reversed -> the retry is used', async () => {
    const f = rec({ tag: 'first', errors: [B, A] });
    expect(tagOf(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed(), placed()] })).attempt))).toBe('r');
  });
  it('R2 GREEN: first [A placed, B unplaced, both there again but one on ANOTHER line], retry has A at its line and B at line 99 -> A pairs by file+line, B pairs with the other -> retry used', async () => {
    const f = rec({ tag: 'first', errors: [A, B] });
    expect(tagOf(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed(), { ...placed(), line: 99 }] })).attempt))).toBe('r');
  });
  it('R2 RED: a placed A of the first result vanished (retry has only an error with the same message at ANOTHER line) -> the first result', async () => {
    const f = rec({ tag: 'first', errors: [A, B] });
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [{ ...placed(), line: 99 }, { ...placed(), line: 98 }] })).attempt)).toBe(f);
  });
  it('R2 RED: a placed A (alone with an unplaced C of another message) vanished: retry has C placed but no A -> the first result', async () => {
    const f = rec({ tag: 'first', errors: [placed('TypeError: other text here'), unplaced()] });
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed()] })).attempt)).toBe(f);
  });
  it('R2 RED: a placed error with a nodeId but no file/line pairs only with the same nodeId: another nodeId -> the first result', async () => {
    const f = rec({ tag: 'first', errors: [{ message: JSON_MSG, nodeId: 'client:a#x' }, B] });
    expect(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [{ message: JSON_MSG, nodeId: 'client:b#y' }, placed()] })).attempt)).toBe(f);
  });
  it('R2 GREEN: the same nodeId (no file/line) pairs -> the retry is used', async () => {
    const f = rec({ tag: 'first', errors: [{ message: JSON_MSG, nodeId: 'client:a#x' }, B] });
    expect(tagOf(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [{ message: JSON_MSG, nodeId: 'client:a#x' }, placed()] })).attempt))).toBe('r');
  });
  it('R2 GREEN: a retry that has MORE placed errors than the first is fine', async () => {
    const f = rec({ tag: 'first', errors: [B] });
    expect(tagOf(await recordWithRetry(seq(f, rec({ tag: 'r', errors: [placed(), placed('TypeError: extra thing')] })).attempt))).toBe('r');
  });
});

// Round 4 (spec 12.5 P3, "Penegasan ronde 4"): Chromium writes the SAME error in two ways. These are the two REAL texts (probe-r3/attempts.1.log).
// The old tests above use ONE text for both forms, so they never saw that `sameMessage` says "different" for the real pair.
describe('u12 round 4: the two real Chromium forms of one error pair (browser prefixes are removed first, unplaced vs placed only)', () => {
  const U = 'Uncaught (in promise) SyntaxError: Unexpected end of JSON input'; // no place
  const P = "SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input"; // with place
  const at = (line: number, message = P): RecordedClientError => ({ message, file: 'client/src/api.js', line, nodeId: 'client:client/src/api.js#deleteMessage' });

  it('R4 RED: first = the no-place text, retry = the with-place text with file + line -> the retry is used, 2 attempts', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }] });
    const s = seq(first, rec({ tag: 'retry', errors: [at(18)] }));
    expect(tagOf(await recordWithRetry(s.attempt))).toBe('retry');
    expect(s.calls()).toBe(2);
  });

  it('pairs the two Chromium texts when the unplaced error has the Response form', async () => {
    const first = rec({ tag: 'first', errors: [unplaced(P)] });
    const retry = rec({ tag: 'retry', errors: [at(18, U)] });
    const s = seq(first, retry);
    expect(await recordWithRetry(s.attempt)).toBe(retry);
    expect(s.calls()).toBe(2);
  });

  it.each([
    ['a prefix in the middle of the message', U, "SyntaxError: parser reported Failed to execute 'json' on 'Response': Unexpected end of JSON input"],
    ['a repeated method prefix', U, "SyntaxError: Failed to execute 'json' on 'Response': Failed to execute 'json' on 'Response': Unexpected end of JSON input"],
    ['a repeated promise prefix', 'Uncaught (in promise) (in promise) SyntaxError: Unexpected end of JSON input', P],
    ['a case difference in the error name', 'Uncaught (in promise) syntaxError: Unexpected end of JSON input', P],
    ['a case difference in the remaining text', 'Uncaught (in promise) SyntaxError: unexpected end of JSON input', P],
    ['two empty messages', '', ''],
    ['two prefix-only messages', 'Uncaught (in promise)', "SyntaxError: Failed to execute 'json' on 'Response':"],
  ])('keeps the first recording for %s', async (_case, firstMessage, retryMessage) => {
    const first = rec({ tag: 'first', errors: [unplaced(firstMessage)] });
    const retry = rec({ tag: 'retry', errors: [at(18, retryMessage)] });
    const s = seq(first, retry);
    expect(await recordWithRetry(s.attempt)).toBe(first);
    expect(s.calls()).toBe(3);
  });

  it('pairs messages with a shared long tail at the schema limit and detects a difference at the end', async () => {
    const tail = 'x'.repeat(2048 - P.length - 1);
    const first = rec({ tag: 'first', errors: [unplaced(`${U} ${tail}`)] });
    const wrong = rec({ tag: 'wrong', errors: [at(18, `${P} ${tail.slice(1)}y`)] });
    const retry = rec({ tag: 'retry', errors: [at(18, `${P} ${tail}`)] });
    const s = seq(first, wrong, retry);
    expect(await recordWithRetry(s.attempt)).toBe(retry);
    expect(s.calls()).toBe(3);
  });

  it.each([
    { scenario: 'keeps the first recording when the JSON.parse error is in another action', sameAction: false, attempts: 3 },
    { scenario: 'accepts the known ambiguity when the JSON.parse error is in the same action', sameAction: true, attempts: 2 },
  ])('$scenario', async ({ sameAction, attempts }) => {
    const parseMessage = 'SyntaxError: Unexpected end of JSON input';
    const parseError = { message: parseMessage, file: 'client/src/settings.js', line: 7 };
    const retry = rec({
      tag: 'retry',
      ...(sameAction ? { errors: [parseError] } : { late: [parseError] }),
    });
    expect(sameMessage(U, parseMessage)).toBe(true);
    expect(sameMessage(P, parseMessage)).toBe(false);
    // Within one action, the first error has no origin to distinguish the two call sites.
    for (const message of [U, P]) {
      const first = rec({ tag: 'first', errors: [unplaced(message)] });
      const s = seq(first, retry);
      expect(await recordWithRetry(s.attempt)).toBe(sameAction ? retry : first);
      expect(s.calls()).toBe(attempts);
    }
  });
  it('R4 GREEN: the same, but the error is gone in the retry -> the first result stays, at most 3 attempts', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }] });
    const s = seq(first, rec({ tag: 'retry' }));
    expect(await recordWithRetry(s.attempt)).toBe(first);
    expect(s.calls()).toBeLessThanOrEqual(3);
  });
  it('R4 GREEN: a different error name (TypeError vs SyntaxError) does NOT pair -> the first result', async () => {
    const first = rec({ tag: 'first', errors: [{ message: 'Uncaught (in promise) TypeError: Unexpected end of JSON input' }] });
    expect(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18)] })).attempt)).toBe(first);
  });
  it('R4 GREEN: other text after the prefixes does NOT pair ("Unexpected end of JSON input" vs "Unexpected token <") -> the first result', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }] });
    const other = "SyntaxError: Failed to execute 'json' on 'Response': Unexpected token < in JSON at position 0";
    expect(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18, other)] })).attempt)).toBe(first);
    const first2 = rec({ tag: 'first', errors: [{ message: 'Uncaught (in promise) SyntaxError: Unexpected token <' }] });
    expect(await recordWithRetry(seq(first2, rec({ tag: 'retry', errors: [at(18)] })).attempt)).toBe(first2);
  });
  it('R4 GREEN: one no-place error + one placed error (with-place text); the retry has ONLY the placed one -> the first result (one to one)', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }, at(18)] });
    expect(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18)] })).attempt)).toBe(first);
  });
  it('R4 GREEN: two no-place errors with the same text, the retry has ONE placed -> the first result', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }, { message: U }] });
    expect(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18)] })).attempt)).toBe(first);
  });
  it('R4 RED: two no-place errors with the same text, the retry has TWO placed at different lines -> the retry is used', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }, { message: U }] });
    const s = seq(first, rec({ tag: 'retry', errors: [at(18), at(31)] }));
    expect(tagOf(await recordWithRetry(s.attempt))).toBe('retry');
    expect(s.calls()).toBe(2);
  });
  it('R4 RED: a message that is ONLY a prefix (or empty) never pairs with a real error -> the first result', async () => {
    for (const m of ['Uncaught (in promise) ', 'Uncaught ', '(in promise)', ' ', "Failed to execute 'json' on 'Response': ", 'SyntaxError: ']) {
      const first = rec({ tag: 'first', errors: [{ message: m }] });
      expect(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18)] })).attempt), `unplaced "${m}" vs real`).toBe(first);
      const real = rec({ tag: 'first', errors: [{ message: U }] });
      expect(await recordWithRetry(seq(real, rec({ tag: 'retry', errors: [at(18, m)] })).attempt), `real vs placed "${m}"`).toBe(real);
    }
  });
  it('R4 RED: another method prefix pairs when the name and the rest are equal ("text" on "Response", "getItem" on "Storage")', async () => {
    const t = rec({ tag: 'first', errors: [{ message: 'Uncaught (in promise) TypeError: Body is unusable' }] });
    expect(tagOf(await recordWithRetry(seq(t, rec({ tag: 'r', errors: [at(7, "TypeError: Failed to execute 'text' on 'Response': Body is unusable")] })).attempt))).toBe('r');
    const g = rec({ tag: 'first', errors: [{ message: 'Uncaught SecurityError: access is denied for this document' }] });
    expect(tagOf(await recordWithRetry(seq(g, rec({ tag: 'r', errors: [at(9, "SecurityError: Failed to execute 'getItem' on 'Storage': access is denied for this document")] })).attempt))).toBe('r');
  });
  it('R4 GREEN: another method prefix with other text after it does NOT pair -> the first result', async () => {
    const t = rec({ tag: 'first', errors: [{ message: 'Uncaught (in promise) TypeError: Body is unusable' }] });
    expect(await recordWithRetry(seq(t, rec({ tag: 'r', errors: [at(7, "TypeError: Failed to execute 'text' on 'Response': Failed to fetch")] })).attempt)).toBe(t);
  });
  it('R4 GREEN: two PLACED errors (both with a place) still pair only by the old rule: the two forms at the same place do NOT pair', async () => {
    const first = rec({ tag: 'first', errors: [at(18, U), { message: U }] });
    expect(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18), at(31)] })).attempt)).toBe(first);
  });
});

// Round 5 (spec 12.5 P3, "Penegasan ronde 5", J1): an error with NO place may pair only with a placed error of the SAME action (same actionId).
// `rec`: `errors` sit in action a1, `late` in action a2.
describe('u12 round 5: an unplaced error pairs only with a placed error of the SAME action', () => {
  const U = 'Uncaught (in promise) SyntaxError: Unexpected end of JSON input';
  const P = "SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input";
  const at = (line: number): RecordedClientError => ({ message: P, file: 'client/src/api.js', line, nodeId: 'client:client/src/api.js#deleteMessage' });

  it('R5 RED: first has the no-place error in a1, the retry has the with-place text only in a2 -> the first result stays, 3 attempts', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }] });
    const s = seq(first, rec({ tag: 'retry', late: [at(18)] }));
    expect(await recordWithRetry(s.attempt)).toBe(first);
    expect(s.calls()).toBe(3);
  });
  it('R5 GREEN: the same, but the retry has it in a1 -> the retry is used, 2 attempts', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }] });
    const s = seq(first, rec({ tag: 'retry', errors: [at(18)] }));
    expect(tagOf(await recordWithRetry(s.attempt))).toBe('retry');
    expect(s.calls()).toBe(2);
  });
  it('R5 RED: two actions, each with a no-place error of the same text; the retry has two placed errors BOTH in a1 -> the first result stays', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }], late: [{ message: U }] });
    expect(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18), at(31)] })).attempt)).toBe(first);
  });
  it('R5 GREEN: the same, the retry has one placed in a1 and one in a2 -> the retry is used', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }], late: [{ message: U }] });
    expect(tagOf(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18)], late: [at(31)] })).attempt))).toBe('retry');
  });
  it('R5 RED: the action numbers are shifted between attempts (first in a2, retry in a1) -> the first result stays', async () => {
    const first = rec({ tag: 'first', late: [{ message: U }] });
    expect(await recordWithRetry(seq(first, rec({ tag: 'retry', errors: [at(18)] })).attempt)).toBe(first);
  });
  it('R5 GREEN (control): two PLACED errors in different actions pair as before (no action check) -> the retry is used', async () => {
    const first = rec({ tag: 'first', errors: [{ message: U }, at(18)] });
    const retry = rec({ tag: 'retry', errors: [at(31)], late: [at(18)] });
    expect(tagOf(await recordWithRetry(seq(first, retry).attempt))).toBe('retry');
  });

  it('accepts a placed error on a different flow of the same action', async () => {
    const first = rec({ tag: 'first', errors: [unplaced(U)] });
    const retry = rec({ tag: 'retry', errors: [at(18)] });
    retry.flows[0]!.flowId = null;

    const s = seq(first, retry);
    expect(await recordWithRetry(s.attempt)).toBe(retry);
    expect(s.calls()).toBe(2);
  });

  it('keeps the first recording when the same request flow occurs in a later action', async () => {
    const first = rec({ tag: 'first', errors: [unplaced(U)] });
    const retry = rec({ tag: 'retry', late: [at(18)] });
    retry.flows[1]!.flowId = 'request:DELETE /api/messages/:id';

    const s = seq(first, retry);
    expect(await recordWithRetry(s.attempt)).toBe(first);
    expect(s.calls()).toBe(3);
  });
});
