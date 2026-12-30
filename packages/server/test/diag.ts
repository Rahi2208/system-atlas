/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b rider R4-1 (tester side): what a real-recorder e2e test prints when "the finding turns into rec" times out, so a flake under load can be read instead of guessed.
// The message has: the last job status + step + error code, the recording `diagnostics` CODES (action.failed, limit.hit, net.blocked ...), the number of observations,
// the step durations, and the tail of the server's stderr. Nothing else: no token, no machine path (the server already writes names only; `redact` is a second wall).
import { homedir, tmpdir } from 'node:os';

export interface Facts {
  job: { status: string; step: string | null; errorCode: string | null } | null;
  /** `null` = there is no recording (404 not.ready) or it could not be read */
  recording: { diagnostics: string[]; observations: { actions: number; flows: number; steps: number; clientErrors: number }; durationsMs: number[] } | null;
  recordingNote: string;
  stderrTail: string[];
}

const TOKEN_LIKE = /\b[A-Za-z0-9_-]{43}\b/g;
const UNIX_PATH = /(?:\/[\w.@~+-]+){3,}\/?/g;
const WIN_PATH = /\b[A-Za-z]:[\\/][^\s"']*/g;
/** every secret string (and its JSON/URL forms) -> `<redacted>`; a token-shaped word -> `<token>`; an absolute path -> `<path>` */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  const forms = new Set<string>();
  for (const s of [...secrets, tmpdir(), homedir(), process.cwd()]) {
    if (s.length < 4) continue;
    forms.add(s);
    forms.add(s.replace(/\\/g, '/'));
    forms.add(encodeURI(s));
    forms.add(JSON.stringify(s).slice(1, -1));
  }
  for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.split(f).join('<redacted>');
  return out.replace(TOKEN_LIKE, '<token>').replace(WIN_PATH, '<path>').replace(UNIX_PATH, '<path>');
}

export async function gatherFacts(o: { getJson(path: string): Promise<{ status: number; body: any }>; jobId?: string | null; stderr: string[]; secrets: string[]; tail?: number }): Promise<Facts> {
  const facts: Facts = { job: null, recording: null, recordingNote: 'not asked', stderrTail: [] };
  try {
    if (o.jobId) {
      const r = await o.getJson(`/api/jobs/${encodeURIComponent(o.jobId)}`);
      if (r.status === 200) facts.job = { status: String(r.body.status), step: r.body.step ?? null, errorCode: r.body.error?.code ?? null };
    }
  } catch {
    /* the facts are best effort: the original failure matters more */
  }
  try {
    const r = await o.getJson('/api/recording');
    if (r.status === 200) {
      const rec = r.body.recording ?? {};
      const flows: any[] = rec.flows ?? [];
      facts.recording = {
        diagnostics: (rec.diagnostics ?? []).map((d: any) => String(d.code)),
        observations: {
          actions: (rec.actions ?? []).length,
          flows: flows.length,
          steps: flows.reduce((n, f) => n + (f.steps ?? []).length, 0),
          clientErrors: flows.reduce((n, f) => n + (f.clientErrors ?? []).length, 0),
        },
        durationsMs: flows.flatMap((f) => (f.steps ?? []).map((s: any) => Number(s.durationMs))),
      };
      facts.recordingNote = 'read';
    } else facts.recordingNote = `none (HTTP ${r.status} ${r.body?.error?.code ?? ''})`.trim();
  } catch {
    facts.recordingNote = 'could not be read';
  }
  facts.stderrTail = o.stderr.slice(-(o.tail ?? 20)).map((l) => redact(l.replace(/\r?\n$/, ''), o.secrets).slice(0, 300));
  return facts;
}

export function failureMessage(what: string, f: Facts, secrets: string[] = []): string {
  const lines = [`${what}`];
  lines.push(f.job ? `last job: status=${f.job.status} step=${f.job.step ?? '-'} error=${f.job.errorCode ?? '-'}` : 'last job: unknown');
  if (f.recording) {
    const d = f.recording.diagnostics;
    const o = f.recording.observations;
    lines.push(`recording diagnostics: ${d.length ? d.join(', ') : '(none)'}`);
    lines.push(`observations: actions=${o.actions} flows=${o.flows} steps=${o.steps} clientErrors=${o.clientErrors}`);
    lines.push(`durations (ms): ${f.recording.durationsMs.length ? f.recording.durationsMs.map((x) => Math.round(x * 10) / 10).join(', ') : '(none)'}`);
  } else lines.push(`recording: ${f.recordingNote}`);
  lines.push(`server stderr (last ${f.stderrTail.length} lines):`, ...f.stderrTail.map((l) => `  ${l}`));
  return redact(lines.join('\n'), secrets);
}

/** the lines the process wrote to stderr since `tapStderr()` (they still go to the real stderr) */
export function tapStderr(): { lines(): string[]; stop(): void } {
  const seen: string[] = [];
  const orig = process.stderr.write;
  (process.stderr as any).write = (chunk: any, ...rest: any[]): boolean => {
    seen.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return (orig as any).call(process.stderr, chunk, ...rest);
  };
  return {
    lines: () => seen.flatMap((c) => c.split(/\r?\n/)).filter((l) => l !== ''),
    stop: () => void ((process.stderr as any).write = orig),
  };
}

/** run `fn`; when it throws, throw again with the facts of the failed job appended (the original error is the `cause`) */
export async function withFacts<T>(what: string, fn: () => Promise<T>, gather: () => Promise<Facts>, secrets: string[]): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    let msg: string;
    try {
      msg = failureMessage(`${what}: ${(e as Error).message}`, await gather(), secrets);
    } catch {
      msg = redact(`${what}: ${(e as Error).message} (the facts could not be gathered)`, secrets);
    }
    throw new Error(msg, { cause: e });
  }
}
