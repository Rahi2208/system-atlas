import { ApiErrorBodySchema, ApplyResponseSchema, FindingsResponseSchema, GRAPH_LABELS_HEADER, GraphLabelsFindingsSchema, FixesResponseSchema, GraphResponseSchema, JobAcceptedSchema, JobResponseSchema, RecordingResponseSchema, SessionResponseSchema, TestsResponseSchema } from './schema.ts';
import type {
  ApplyResponse,
  FindingsResponse,
  PairedFindingsResponse,
  FixesResponse,
  GraphResponse,
  IgnoreRequest,
  JobKind,
  JobResponse,
  RecordingResponse,
  SessionResponse,
  TestsResponse,
} from './schema.ts';

export interface Api {
  session(): Promise<SessionResponse>;
  graph(): Promise<GraphResponse>;
  findings(): Promise<FindingsResponse>;
  recording(): Promise<RecordingResponse>;
  tests(): Promise<TestsResponse>;
  startJob(kind: JobKind): Promise<{ jobId: string }>;
  job(id: string): Promise<JobResponse>;
  cancel(id: string): Promise<void>;
  ignore(req: IgnoreRequest): Promise<FindingsResponse>;
  unignore(req: IgnoreRequest): Promise<FindingsResponse>;
  /** M4.4b: ids only, never a path, a patch or text (F2). The body is built from these fields, so an extra key of a buggy caller is not sent. */
  fix(req: { findingId: string; candidateId?: 'guard-status' | 'drop-json' }): Promise<{ jobId: string }>;
  fixes(): Promise<FixesResponse>;
  apply(req: { attemptId: string }): Promise<ApplyResponse>;
}

/** Code + args + HTTP status (0 = no answer at all: code `network.down`). `message` is the code and nothing else. */
export class ApiError extends Error {
  readonly code: string;
  readonly args: (string | number)[];
  readonly status: number;
  constructor(code: string, args: (string | number)[], status: number) {
    super(code);
    this.name = 'ApiError';
    this.code = code;
    this.args = args;
    this.status = status;
  }
}

interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

const pairedFindingsParser: Parser<PairedFindingsResponse> = {
  safeParse(value) {
    // Select the strict schema before parsing the findings array, especially for legacy responses.
    const schema = value !== null && typeof value === 'object' && Object.hasOwn(value, 'graphLabels')
      ? GraphLabelsFindingsSchema
      : FindingsResponseSchema;
    return schema.safeParse(value);
  },
};

/** the token goes into the `Authorization` header and nowhere else; no cookies; every answer is parsed by its strict schema (rule 6) */
export function createApi(opts: { token: string; fetch?: typeof fetch; base?: string }): Api & { pairedFindings(): Promise<PairedFindingsResponse> } {
  const base = opts.base ?? '';

  async function call<T>(method: string, path: string, schema: Parser<T>, body?: unknown, useGraphLabels = false): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${opts.token}`, Accept: 'application/json' };
    if (useGraphLabels) headers[GRAPH_LABELS_HEADER] = '1';
    const init: RequestInit = { method, headers, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      const f = opts.fetch ?? globalThis.fetch;
      res = await f(`${base}${path}`, init);
    } catch {
      throw new ApiError('network.down', [], 0);
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new ApiError('network.down', [], 0);
    }
    let json: unknown;
    let parsedOk = true;
    try {
      json = JSON.parse(text);
    } catch {
      parsedOk = false;
    }
    if (res.status === 401) throw new ApiError('auth.required', [], 401);
    if (res.status < 200 || res.status > 299) {
      const e = parsedOk ? ApiErrorBodySchema.safeParse(json) : undefined;
      if (e?.success) throw new ApiError(e.data.error.code, e.data.error.args, res.status);
      throw new ApiError('response.invalid', [], res.status);
    }
    const ok = parsedOk ? schema.safeParse(json) : undefined;
    if (!ok?.success) throw new ApiError('response.invalid', [], res.status);
    return ok.data;
  }

  const id = (s: string): string => encodeURIComponent(s);
  return {
    session: () => call('GET', '/api/session', SessionResponseSchema),
    graph: () => call('GET', '/api/graph', GraphResponseSchema),
    findings: () => call('GET', '/api/findings', FindingsResponseSchema),
    pairedFindings: () => call('GET', '/api/findings', pairedFindingsParser, undefined, true),
    recording: () => call('GET', '/api/recording', RecordingResponseSchema),
    tests: () => call('GET', '/api/tests', TestsResponseSchema),
    startJob: async (kind) => {
      const r = await call('POST', '/api/jobs', JobAcceptedSchema, { kind });
      return { jobId: r.jobId };
    },
    job: (jobId) => call('GET', `/api/jobs/${id(jobId)}`, JobResponseSchema),
    cancel: async (jobId) => {
      await call('POST', `/api/jobs/${id(jobId)}/cancel`, JobAcceptedSchema);
    },
    ignore: (req) => call('POST', '/api/ignore', FindingsResponseSchema, req),
    unignore: (req) => call('DELETE', '/api/ignore', FindingsResponseSchema, req),
    fix: async (req) => {
      const r = await call('POST', '/api/fix', JobAcceptedSchema, { findingId: req.findingId, ...(req.candidateId === undefined ? {} : { candidateId: req.candidateId }) });
      return { jobId: r.jobId };
    },
    fixes: () => call('GET', '/api/fixes', FixesResponseSchema),
    apply: (req) => call('POST', '/api/apply', ApplyResponseSchema, { attemptId: req.attemptId }),
  };
}
