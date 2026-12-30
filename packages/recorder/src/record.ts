import { AtlasError } from '@system-atlas/runner';
import { RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Graph, RecordedClientError, RuntimeRecording } from '@system-atlas/schema';
import { computeHealth } from './health.ts';
import { joinRecording } from './join.ts';
import { observeApp, sameMessage } from './observe.ts';
import type { ObserveOpts } from './observe.ts';

export interface RecordOpts extends ObserveOpts {
  graph: Graph; // from the analyzer; recordApp does no analysis
}

/**
 * The last check of a recording. A failure is an `AtlasError('recording.invalid')` with NO text of the run (a raw ZodError would
 * quote values, and the recording would be lost the hard way). The join and health steps already cut or drop what the schema refuses,
 * so this is the safety net, not the normal path (A-M3-49).
 */
export function parseRecording(value: unknown): RuntimeRecording {
  const r = RuntimeRecordingSchema.safeParse(value);
  if (!r.success) throw new AtlasError('recording.invalid', 'recording.invalid');
  return r.data;
}

/** u12 (spec 12.5): at most this many attempts in all (the first + 2 retries) */
export const MAX_ATTEMPTS = 3;

const allErrors = (rec: RuntimeRecording): RecordedClientError[] => rec.flows.flatMap((f) => f.clientErrors);
/** an error with the action of its flow (round 5): an unplaced error has no origin, so the action is the only thing that keeps two errors apart */
interface InAction {
  error: RecordedClientError;
  actionId: string;
}
const withActions = (rec: RuntimeRecording): InAction[] => rec.flows.flatMap((f) => f.clientErrors.map((error) => ({ error, actionId: f.actionId })));
/** an error with no place: no nodeId, and no file or no line */
const isUnplaced = (e: RecordedClientError): boolean => e.nodeId === undefined && (e.file === undefined || e.line === undefined);

/**
 * Round 4 (H1): Chromium writes ONE error in two forms: `Uncaught (in promise) SyntaxError: Unexpected end of JSON input` (no place) and
 * `SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input` (with place). Split a message into the error name and the
 * text after the browser's own prefixes: `Uncaught `, `(in promise) `, and `Failed to execute '<x>' on '<X>': ` (at the start, or right after the name).
 * No nested repeats: cheap on long messages.
 */
function splitBrowserMessage(message: string): { name: string; rest: string } {
  let m = message.replace(/\s+/g, ' ').trim();
  m = m.replace(/^Uncaught(?: |$)/, '').replace(/^\(in promise\)(?: |$)/, ''); // trimmed, so a prefix-only message ends right after the prefix
  const named = /^([A-Za-z_$][\w$]*):(?: |$)/.exec(m);
  const name = named === null ? '' : (named[1] as string);
  if (named !== null) m = m.slice(named[0].length);
  return { name, rest: m.replace(/^Failed to execute '\w+' on '\w+':(?: |$)/, '').trim() };
}

/** an unplaced error and a placed one are the same error: same name and same text after the browser prefixes (a prefix-only message never pairs), or the old rule */
function sameUnplacedMessage(unplacedMsg: string, placedMsg: string): boolean {
  const a = splitBrowserMessage(unplacedMsg);
  const b = splitBrowserMessage(placedMsg);
  if (a.rest === '' || b.rest === '') return false;
  return (a.name === b.name && a.rest === b.rest) || sameMessage(unplacedMsg, placedMsg);
}

/** a first-result error and a retry error are the same error: same message, and for a placed one the same place */
function samePlace(x: InAction, y: InAction): boolean {
  const a = x.error;
  const b = y.error;
  // an unplaced error may pair with a placed error of the same message in the SAME action (round 5); a late error on another action is not proof
  if (isUnplaced(a)) return !isUnplaced(b) && x.actionId === y.actionId && sameUnplacedMessage(a.message, b.message);
  if (!sameMessage(a.message, b.message)) return false;
  if (isUnplaced(b)) return false;
  if (a.file !== undefined && a.line !== undefined) return b.file === a.file && b.line === a.line;
  return a.nodeId === b.nodeId; // placed by nodeId only
}

/**
 * Is `retry` allowed to replace `first`? Only when it is complete and adds no doubt: not truncated, no unplaced error of its own, and EVERY error of
 * `first` has ITS OWN partner in `retry` (round 2): one to one, a maximum matching, not a greedy pick. An unplaced error pairs with a placed error of the
 * same message in the same action (rule of observe.ts, round 5); a placed error only with the same message AND the same file + line (same nodeId when it has no file or line).
 * So a placed error that is still there cannot stand in for an unplaced one that vanished. An error that only vanished is NOT proof that the app is fine.
 */
function retryReplaces(first: RuntimeRecording, retry: RuntimeRecording): boolean {
  if (retry.truncated) return false;
  const after = withActions(retry);
  if (after.some((x) => isUnplaced(x.error))) return false;
  const before = withActions(first);
  const owner: number[] = []; // retry error index -> index of the first-result error it is paired with
  const pair = (i: number, seen: Set<number>): boolean => {
    for (let j = 0; j < after.length; j++) {
      if (seen.has(j) || !samePlace(before[i] as InAction, after[j] as InAction)) continue;
      seen.add(j);
      const o = owner[j];
      if (o === undefined || pair(o, seen)) {
        owner[j] = i;
        return true;
      }
    }
    return false;
  };
  return before.every((_, i) => pair(i, new Set<number>()));
}

/**
 * The choice between the first recording and its retries (u12, spec 12.5 P3), apart from the browser so it can be tested. `attempt` is one whole
 * run (observe + join + health + parse): flows, health and diagnostics of the result always come from the SAME attempt.
 * A first result without an unplaced error is returned at once. Otherwise up to `MAX_ATTEMPTS - 1` retries; the first one that `retryReplaces` wins,
 * else the FIRST result stays. No retry when the first result is truncated or `signal` is aborted. A retry that throws keeps the first result and
 * stops the retries, except `aborted`, which is thrown.
 */
export async function recordWithRetry(attempt: () => Promise<RuntimeRecording>, signal?: AbortSignal): Promise<RuntimeRecording> {
  const first = await attempt();
  if (first.truncated || !allErrors(first).some(isUnplaced)) return first;
  for (let n = 1; n < MAX_ATTEMPTS; n++) {
    if (signal?.aborted) return first;
    let retry: RuntimeRecording;
    try {
      retry = await attempt();
    } catch (e) {
      if (e instanceof AtlasError && e.code === 'aborted') throw e;
      return first;
    }
    if (retryReplaces(first, retry)) return retry;
  }
  return first;
}

/** One attempt: start the app, let a browser click through it, tie what the page and the server did to the flows of `graph`. */
async function recordOnce(opts: RecordOpts): Promise<RuntimeRecording> {
  const { graph, ...observeOpts } = opts;
  const obs = await observeApp(observeOpts);
  const joined = joinRecording({ graph, observations: obs.observations, spans: obs.spans.spans });
  return parseRecording({
    schemaVersion: 1,
    isolation: 'none',
    cpuEnforced: false,
    memoryEnforced: false,
    networkBlocked: 'best-effort',
    guard: obs.guard,
    guardNotCovered: obs.guardNotCovered,
    pageApisRemoved: obs.pageApisRemoved,
    workerApisRemoved: obs.workerApisRemoved,
    browserSandbox: obs.browserSandbox,
    actions: joined.actions,
    flows: joined.flows,
    health: computeHealth(graph, joined.flows),
    truncated: obs.truncated || obs.spans.limitHit,
    diagnostics: [...obs.diagnostics, ...obs.spans.diagnostics, ...joined.diagnostics],
  });
}

/**
 * Start the app, let a browser click through it, and tie what the page and the server did to the flows of `graph` (M3.3b).
 * = observeApp + join + health, retried when a client error has no place (see `recordWithRetry`). The guard is best-effort and the recording says so (`networkBlocked`, `guard`, `guardNotCovered`).
 * `spans.sources` (copy paths) and everything else of the observation that is not listed in RuntimeRecording is dropped here.
 */
export async function recordApp(opts: RecordOpts): Promise<RuntimeRecording> {
  return recordWithRetry(() => recordOnce(opts), opts.signal);
}
