import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename } from 'node:path';
import {
  API_ERROR_STATUS,
  ApplyRequestSchema,
  ApplyResponseSchema,
  FindingsResponseSchema,
  GRAPH_LABELS_HEADER,
  GraphLabelsFindingsSchema,
  FixRequestSchema,
  FixesResponseSchema,
  GraphResponseSchema,
  IgnoreRequestSchema,
  JobAcceptedSchema,
  JobRequestSchema,
  JobResponseSchema,
  RecordingResponseSchema,
  SessionResponseSchema,
  TestsResponseSchema,
} from '@system-atlas/schema';
import type { ApiErrorCode, ApplyRequest, Finding, FixRequest } from '@system-atlas/schema';
import { checkRequest, tokenOk } from './auth.ts';
import type { ResolvedDeps } from './deps.ts';
import { buildFindings } from './findings.ts';
import {
  ApiError,
  BODY_LIMIT,
  errorName,
  isJsonType,
  logPath,
  parseJson,
  readBody,
  sendApiError,
  sendError,
  sendHtml,
  sendJson,
  sendStatic,
  stderrLine,
} from './http.ts';
import type { Checker } from './http.ts';
import { IgnoreWriter } from './ignore-write.ts';
import { JobManager, asAtlasError, jobInfo } from './jobs.ts';
import { SseHub } from './sse.ts';
import { STATUS_PAGE } from './status-page.ts';
import type { StaticHandler } from './static.ts';

export interface AppContext {
  getPort: () => number;
  token: Buffer;
  rootDir: string;
  trust: boolean;
  startedAt: number;
  now: () => number;
  deps: ResolvedDeps;
  jobs: JobManager;
  sse: SseHub;
  writer: IgnoreWriter;
  /** the built UI (D-W3); absent = the status page */
  statics?: StaticHandler;
}

const projectName = (rootDir: string): string => {
  const n = Array.from(basename(rootDir))
    .filter((c) => c.charCodeAt(0) > 31 && c.charCodeAt(0) !== 127)
    .join('')
    .slice(0, 64);
  return n === '' ? 'project' : n;
};

/** one stderr line per request: `METHOD /path status ms` (no query, no header, no body, never the token) */
function logWhenDone(req: IncomingMessage, res: ServerResponse, t0: number): void {
  let logged = false;
  const log = (): void => {
    if (logged) return;
    logged = true;
    const method = (req.method ?? '').replace(/[^A-Z]/g, '').slice(0, 10);
    stderrLine(`${method} ${logPath(req.url ?? '')} ${res.headersSent ? res.statusCode : 0} ${Math.round(performance.now() - t0)}`);
  };
  res.once('finish', () => {
    log();
    // the client already half-closed: nothing more can come, so do not hold the connection slot until the keep-alive timeout
    if (req.socket.readableEnded) req.socket.destroySoon();
  });
  res.once('close', log);
}

async function readJsonBody(req: IncomingMessage, res: ServerResponse, schema: Checker): Promise<unknown | undefined> {
  // the size comes first (413, also for a chunked body with no length), then the type (415), then the JSON (400)
  const body = await readBody(req, BODY_LIMIT);
  if (body.kind === 'aborted') return undefined;
  if (body.kind === 'tooLarge') {
    sendError(res, 413, 'body.tooLarge', [BODY_LIMIT], { Connection: 'close' });
    return undefined;
  }
  if (!isJsonType(req.headers['content-type'])) {
    sendError(res, 415, 'body.type');
    return undefined;
  }
  const parsed = parseJson(body.data);
  if (!parsed.ok) {
    sendError(res, 400, 'body.invalid');
    return undefined;
  }
  const checked = schema.safeParse(parsed.value);
  if (!checked.success) {
    sendError(res, 400, 'body.invalid');
    return undefined;
  }
  return checked.data;
}

/** A content-length that is too big is refused before the type is looked at, so a huge upload is never read */
function tooBigAlready(req: IncomingMessage): boolean {
  const cl = req.headers['content-length'];
  return cl !== undefined && /^[0-9]+$/.test(cl) && Number(cl) > BODY_LIMIT;
}

const BRANCH = /^atlas\/fix-([1-9]|[1-4][0-9]|50)$/;

/** F-44: what a failed Apply may say. An `apply.*` code keeps itself (only `apply.done` has an arg: the branch); any other library error is `apply.git`; code only, never a message. */
function applyFailure(e: unknown): ApiError | undefined {
  const a = asAtlasError(e);
  if (!a) return undefined;
  const known = a.code.startsWith('apply.') && Object.hasOwn(API_ERROR_STATUS, a.code);
  if (!known) return new ApiError('apply.git');
  const args = a.code === 'apply.done' ? a.args.filter((x): x is string => typeof x === 'string' && BRANCH.test(x)).slice(0, 1) : [];
  return new ApiError(a.code as ApiErrorCode, args);
}

async function route(ctx: AppContext, req: IncomingMessage, res: ServerResponse, method: string, path: string): Promise<void> {
  const { jobs } = ctx;
  const notReady = (status: number): void => sendError(res, status, 'not.ready');
  const wrongMethod = (): void => sendError(res, 405, 'method.invalid');
  const jobMatch = /^\/api\/jobs\/([^/]+)(\/cancel)?$/.exec(path);

  switch (path) {
    case '/api/session': {
      if (method !== 'GET') return wrongMethod();
      const running = jobs.running();
      sendJson(
        res,
        200,
        {
          apiVersion: 1,
          startedAt: ctx.startedAt,
          project: { name: projectName(ctx.rootDir) },
          trust: { granted: ctx.trust },
          isolation: 'none',
          jobs: { running: running ? jobInfo(running) : null },
        },
        SessionResponseSchema,
      );
      return;
    }
    case '/api/graph': {
      if (method !== 'GET') return wrongMethod();
      if (jobs.analysisError) return sendError(res, 422, jobs.analysisError.code, jobs.analysisError.args);
      if (!jobs.graph) return notReady(409);
      sendJson(res, 200, { apiVersion: 1, analysisRevision: jobs.analysisRevision, graph: jobs.graph, diagnostics: jobs.analysisDiagnostics, stats: jobs.stats }, GraphResponseSchema);
      return;
    }
    case '/api/findings': {
      if (method !== 'GET') return wrongMethod();
      const useGraphLabels = req.headers[GRAPH_LABELS_HEADER] === '1';
      const body = await buildFindings(ctx.rootDir, ctx.deps, jobs, useGraphLabels);
      if (body === undefined) return notReady(409);
      sendJson(res, 200, body, useGraphLabels ? GraphLabelsFindingsSchema : FindingsResponseSchema);
      return;
    }
    case '/api/recording': {
      if (method !== 'GET') return wrongMethod();
      if (!jobs.recording) return notReady(404);
      sendJson(res, 200, { apiVersion: 1, recording: jobs.recording }, RecordingResponseSchema);
      return;
    }
    case '/api/tests': {
      if (method !== 'GET') return wrongMethod();
      if (!jobs.tests) return notReady(404);
      sendJson(res, 200, { apiVersion: 1, tests: jobs.tests }, TestsResponseSchema);
      return;
    }
    case '/api/events': {
      if (method !== 'GET') return wrongMethod();
      req.resume();
      if (!ctx.sse.add(req, res)) sendError(res, 429, 'sse.full');
      return;
    }
    case '/api/jobs': {
      if (method !== 'POST') return wrongMethod();
      if (tooBigAlready(req)) {
        req.resume();
        return sendError(res, 413, 'body.tooLarge', [BODY_LIMIT], { Connection: 'close' });
      }
      const body = (await readJsonBody(req, res, JobRequestSchema)) as { kind: 'analyze' | 'test' | 'record' } | undefined;
      if (body === undefined) return;
      const job = jobs.start(body.kind); // throws trust.required / job.busy
      sendJson(res, 202, { apiVersion: 1, jobId: job.id }, JobAcceptedSchema);
      return;
    }
    case '/api/fix': {
      if (method !== 'POST') return wrongMethod();
      if (tooBigAlready(req)) {
        req.resume();
        return sendError(res, 413, 'body.tooLarge', [BODY_LIMIT], { Connection: 'close' });
      }
      const body = (await readJsonBody(req, res, FixRequestSchema)) as FixRequest | undefined;
      if (body === undefined) return;
      // F-40: trust, then busy, then what the finding is. Nothing of the project is touched before all of these pass.
      if (!ctx.trust) throw new ApiError('trust.required');
      if (jobs.busy()) throw new ApiError('job.busy');
      const now = (await buildFindings(ctx.rootDir, ctx.deps, jobs)) as { findings?: Finding[] } | undefined;
      if (now === undefined || !Array.isArray(now.findings)) return notReady(409);
      const finding = now.findings.find((f) => f.id === body.findingId);
      if (finding === undefined) throw new ApiError('finding.unknown');
      if (finding.ignored) throw new ApiError('finding.ignored');
      const recording = jobs.recording;
      if (finding.source !== 'rec' || recording === undefined) throw new ApiError('fix.needsRecording');
      const listed = [...new Set(finding.candidates.map((c) => c.id))];
      const job = jobs.start('fix', { finding, candidates: body.candidateId === undefined ? listed : [body.candidateId], recording });
      sendJson(res, 202, { apiVersion: 1, jobId: job.id }, JobAcceptedSchema);
      return;
    }
    case '/api/fixes': {
      if (method !== 'GET') return wrongMethod();
      sendJson(res, 200, { apiVersion: 1, fixes: jobs.fixes.list() }, FixesResponseSchema);
      return;
    }
    case '/api/apply': {
      if (method !== 'POST') return wrongMethod();
      if (tooBigAlready(req)) {
        req.resume();
        return sendError(res, 413, 'body.tooLarge', [BODY_LIMIT], { Connection: 'close' });
      }
      const body = (await readJsonBody(req, res, ApplyRequestSchema)) as ApplyRequest | undefined;
      if (body === undefined) return;
      // F-42: trust, busy (a job or another Apply), the attempt, its verdict. The patch text and the hash come from the server's memory only.
      if (!ctx.trust) throw new ApiError('trust.required');
      if (jobs.busy()) throw new ApiError('job.busy');
      const entry = jobs.fixes.get(body.attemptId);
      if (entry === undefined) throw new ApiError('attempt.unknown');
      if (entry.attempt.result !== 'verified') throw new ApiError('attempt.notVerified');
      if (entry.appliedBranch !== undefined) throw new ApiError('apply.done', [entry.appliedBranch]); // F-43/F7
      const done = await jobs.withApply(async () => {
        try {
          return await ctx.deps.applyAttempt({
            rootAbs: ctx.rootDir,
            file: entry.attempt.file,
            newText: entry.newText,
            baseSha256: entry.baseSha256,
            candidateId: entry.attempt.candidateId,
            ruleId: entry.ruleId,
          });
        } catch (e) {
          throw applyFailure(e) ?? e;
        }
      });
      jobs.fixes.markApplied(entry.attempt.id, done.branch);
      sendJson(res, 200, { apiVersion: 1, branch: done.branch, commit: done.commit, identity: done.identity }, ApplyResponseSchema);
      return;
    }
    case '/api/ignore': {
      if (method !== 'POST' && method !== 'DELETE') return wrongMethod();
      if (tooBigAlready(req)) {
        req.resume();
        return sendError(res, 413, 'body.tooLarge', [BODY_LIMIT], { Connection: 'close' });
      }
      const body = (await readJsonBody(req, res, IgnoreRequestSchema)) as { rule: string; file: string; line?: number } | undefined;
      if (body === undefined) return;
      const key = { rule: body.rule, file: body.file, ...(body.line === undefined ? {} : { line: body.line }) };
      if (method === 'POST') {
        const now = (await buildFindings(ctx.rootDir, ctx.deps, jobs)) as { findings?: { rule: string; file: string }[] } | undefined;
        if (now === undefined) return notReady(409);
        if (!Array.isArray(now.findings) || !now.findings.some((f) => f.rule === key.rule && f.file === key.file)) throw new ApiError('ignore.unknownFinding');
        await ctx.writer.add(key);
      } else {
        await ctx.writer.remove(key);
      }
      const after = await buildFindings(ctx.rootDir, ctx.deps, jobs);
      if (after === undefined) return notReady(409);
      sendJson(res, 200, after, FindingsResponseSchema);
      return;
    }
    default:
      break;
  }

  if (jobMatch) {
    let id: string | undefined;
    try {
      id = decodeURIComponent(jobMatch[1] ?? '');
    } catch {
      id = undefined;
    }
    const cancel = jobMatch[2] !== undefined;
    if (cancel ? method !== 'POST' : method !== 'GET') return wrongMethod();
    if (cancel) req.resume();
    const job = id === undefined ? undefined : jobs.jobs.get(id);
    if (!job) return sendError(res, 404, 'not.found');
    if (!cancel) {
      sendJson(res, 200, { apiVersion: 1, ...jobInfo(job) }, JobResponseSchema);
      return;
    }
    const r = jobs.cancel(job.id);
    if (r === 'finished') throw new ApiError('job.finished');
    if (r === 'unknown') return sendError(res, 404, 'not.found');
    sendJson(res, 202, { apiVersion: 1, jobId: job.id }, JobAcceptedSchema);
    return;
  }
  req.resume();
  sendError(res, 404, 'not.found');
}

/** The request handler: Host -> method -> Origin -> Bearer token (this order, always), then the route. Everything fails closed. */
export function createHandler(ctx: AppContext): (req: IncomingMessage, res: ServerResponse) => void {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    logWhenDone(req, res, performance.now());
    const method = req.method ?? '';
    const url = req.url ?? '';
    const q = url.indexOf('?');
    const path = q < 0 ? url : url.slice(0, q);
    try {
      const refused = checkRequest(req, ctx.getPort());
      if (refused) {
        req.resume();
        sendError(res, refused.status, refused.code);
        return;
      }
      if (method === 'GET') {
        // M4.3a (D-W3): the built UI is public code with no data. An exact match in the start-up allowlist needs no token; a miss goes on to the token check.
        const file = ctx.statics?.get(path);
        if (file) {
          req.resume();
          sendStatic(res, file, req.headers['if-none-match']);
          return;
        }
        if (path === '/') {
          req.resume();
          sendHtml(res, STATUS_PAGE); // no UI built: the one route that needs no token, and carries no data
          return;
        }
      }
      if (!tokenOk(req, ctx.token)) {
        req.resume();
        sendError(res, 401, 'auth.required', [], { 'WWW-Authenticate': 'Bearer' });
        return;
      }
      await route(ctx, req, res, method, path);
    } catch (e) {
      if (e instanceof ApiError) {
        sendApiError(res, e);
        return;
      }
      stderrLine(`server.error ${errorName(e)}`);
      if (res.headersSent) res.destroy();
      else sendError(res, 500, 'server.error');
    }
  };
  return (req, res) => {
    void handle(req, res);
  };
}
