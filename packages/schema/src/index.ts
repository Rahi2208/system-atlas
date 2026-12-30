import { z } from 'zod';

export const SCHEMA_VERSION = 1 as const;

// Kinds are exactly the keys the v9 map engine already uses (map.js KIND_LANE / KIND_FAM).
export const NODE_KINDS = [
  'client',
  'mobile',
  'gateway',
  'service',
  'worker',
  'queue',
  'db',
  'cache',
  'storage',
  'search',
  'external',
] as const;
export const NodeKindSchema = z.enum(NODE_KINDS);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const NodeSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  file: z.string(), // "relative/posix/path.js:LINE"; for a db table: "sqlite" (no file)
  kind: NodeKindSchema,
  tier: z.number().int().min(0), // 0 client, 1 gateway, 2 service, 3 queue/worker, 4 data, 5 external
  order: z.number().int().min(0), // position inside the tier
  module: z.string().optional(),
  meta: z
    .strictObject({
      statuses: z.array(z.number().int()).optional(),
      parsesJson: z.boolean().optional(),
    })
    .optional(),
});
export type Node = z.infer<typeof NodeSchema>;

export const StepSchema = z.strictObject({
  from: z.string(),
  to: z.string(),
  label: z.string(),
  response: z.boolean().optional(),
});
export type Step = z.infer<typeof StepSchema>;

export const FlowSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['request', 'render']),
  name: z.string(),
  steps: z.array(StepSchema),
});
export type Flow = z.infer<typeof FlowSchema>;

export const GraphSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  project: z.strictObject({
    name: z.string(),
    stack: z.strictObject({
      frontend: z.literal('react').nullable(),
      backend: z.literal('express').nullable(),
    }),
  }),
  nodes: z.array(NodeSchema),
  flows: z.array(FlowSchema),
});
export type Graph = z.infer<typeof GraphSchema>;

// code + args, never a finished sentence (so it can be translated)
export const DiagnosticSchema = z.strictObject({
  code: z.string(),
  severity: z.enum(['info', 'warn', 'error']),
  file: z.string().optional(),
  line: z.number().int().optional(),
  args: z.array(z.union([z.string(), z.number()])),
});
export type Diagnostic = z.infer<typeof DiagnosticSchema>;

// Every diagnostic code the analyzer can emit, with its severity.
// THE SEVERITY RULE (M2.0), the same for every code, now and later:
//   error = a file or the whole project could not be analyzed.
//   warn  = analysis went on, but part of the result is missing or guessed.
//   info  = nothing is lost.
// A code has ONE severity. A test checks every emitted diagnostic against this map.
export const DIAGNOSTIC_SEVERITY = {
  // error: a file or the whole project could not be analyzed
  'parse.failed': 'error',
  'stack.unsupported': 'error',
  'stack.nextjs': 'error',
  'stack.noPackageJson': 'error',
  // runner (M2.1): the project could not be run, or the run did not give a usable result
  'runner.unsupported': 'error',
  'deps.missing': 'error',
  'copy.tooLarge': 'error',
  'mirror.failed': 'error',
  'run.timeout': 'error',
  'run.reportMissing': 'error',
  'workroot.unsafe': 'error', // the run folder cannot be made or is not safe; args: [step], step is tmpInsideProject, link, owner, mode, runDir, realpath, envDir or reportRemove
  'file.error': 'error', // a test file could not be loaded (import or syntax error); args: [relative file]
  'file.failed': 'error', // the final status of a test file is failed and either no stored test of it has a failed last attempt (a beforeAll/afterAll threw), or its last full report has a failed test that maxTests left out (also when a stored test of the file is flaky or failing); args: [relative file]
  'rerun.extraFile': 'error', // u01 round 12 (U01-15/16): a rerun report lists a file that was not asked (the runner's file filter matched more than the asked file); its result is not used, the run is unsuccessful; args: [relative file], one per path per run
  'run.exitNonZero': 'error', // exit code is not 0 but the report shows no failing test or file; args: [exitCode or 'null', tail, where]; tail = redacted END of stderr (1 KiB max), or of stdout when stderr is empty; where is 'first' or 'rerun:<n>'
  // recorder (M3.1): the app could not be started
  'app.unsupported': 'error', // no usable .system-atlas/run.json or a script we will not run; args: ['run.json'] or [script]
  'app.portBusy': 'error', // a port from run.json is already taken; args: [port]
  'app.startFailed': 'error', // args: [processName, 'exit' | 'timeout' | 'notListening', redacted stderr tail (max 1 KiB)]
  'browser.missing': 'error', // recorder (M3.3a): Chromium could not be launched; args: [short hint]
  'recording.invalid': 'error', // recorder (M3.3b): the finished recording failed its own schema check, so no usable result; thrown by recordApp; args: [] (no text of the run)
  // warn: analysis went on, part of the result is missing or guessed
  'fetch.dynamic': 'warn',
  'fetch.unmatched': 'warn',
  'fetch.none': 'warn', // [routeFactCount, axiosImportFileCount]
  'route.dynamic': 'warn',
  'route.unfollowed': 'warn', // [method, path], with file and line
  'route.unreachable': 'warn',
  'file.tooLarge': 'warn',
  'file.unreadable': 'warn',
  'limit.maxFiles': 'warn',
  'action.failed': 'warn', // recorder (M3.3a): a click/submit failed or the app never got quiet; args: [actionId, 'timeout' | 'error' | 'quiet']
  'client.error': 'warn', // recorder (M3.3b): a client error that could not be placed on a node; args: [actionId, file]
  'limit.hit': 'warn', // args: [limitName, value]; names: mountDepth, mountVisits, routes, matchWork (analyzer link step), spans (recorder M3.2; value = bytes), actions / totalTimeout (recorder M3.3a; value = the cap)
  'source.changed': 'warn', // runner: the user's source tree differs after the run
  'file.flaky': 'warn', // a test file failed with no failing test in one attempt (hook) and passed in its last attempt; args: [relative file]
  'rerun.skipped': 'warn', // u01 F-2e (round 10): a path listed more than once in a report (Vitest `projects`) is not rerun; args: [relative file, 'duplicate-path']
  // info: nothing is lost
  'symlink.skipped': 'info',
  'db.unknown': 'info',
  'graph.empty': 'info',
  'cache.disabled': 'info',
  'option.invalid': 'info',
  'tests.none': 'info',
  'env.refused': 'info',
  'hook.failed': 'warn', // recorder (M3.2, A-M3-15): the span hook could not load, the app ran without tracing; args: [short error code]
  'net.blocked': 'info', // recorder (M3.3a): the browser refused a request to an origin outside the run; args: [origin] (never the full URL)
  'popup.blocked': 'info', // recorder (M3.3a): a new tab/window was closed; args: [count]
  'action.skipped': 'info', // recorder (M3.3a): a form the driver will not submit; args: ['password' | 'file']
  'span.unmapped': 'info', // recorder (M3.3b): a server request or step that could not be tied to a graph flow (never guessed); args: [actionId, method, route]
  'finding.suppressed': 'info', // findings (M4.1): the recording shows the app copes, so the static guess is dropped; args: [rule, nodeId]
  'ignore.invalid': 'warn', // findings (M4.1): entries of ignore.json were bad or over the 1000 cap and dropped; args: [count]
  'ignore.unreadable': 'warn', // findings (M4.1): ignore.json is not a regular file, too big, or not a JSON array; args: [] (no path, no text)
  'span.invalid': 'info', // recorder (M3.2): lines of the spans file that failed the strict check and were dropped; args: [count]
} as const satisfies Record<string, Diagnostic['severity']>;
export type DiagnosticCode = keyof typeof DIAGNOSTIC_SEVERITY;
export const DIAGNOSTIC_CODES = Object.keys(DIAGNOSTIC_SEVERITY) as DiagnosticCode[];

// Errors that are THROWN (the caller asked for something we cannot do at all), as opposed to
// diagnostics, which are returned. Same class for the analyzer and the runner.
export type AtlasErrorCode =
  | 'folder.notFound'
  | 'folder.notDirectory'
  | 'folder.unreadable'
  | 'trust.required'
  | 'aborted'
  // recorder (M3.1): same names as the diagnostics, thrown by startApp; `args` as in the diagnostic
  | 'app.unsupported'
  | 'app.portBusy'
  | 'app.startFailed'
  | 'browser.missing' // recorder (M3.3a): thrown by observeApp; args: [short hint]
  | 'recording.invalid' // recorder (M3.3b): thrown by recordApp when the final RuntimeRecordingSchema check fails; no args
  | 'copy.tooLarge'
  | 'mirror.failed'
  | 'workroot.unsafe'
  // fixer (M4.4a): thrown by applyAttempt; args: [] (apply.done: [branch]); never a git message
  | 'apply.noGit'
  | 'apply.noCommit'
  | 'apply.untracked'
  | 'apply.special'
  | 'apply.dirty'
  | 'apply.stale'
  | 'apply.mixedEol'
  | 'apply.branchConflict'
  | 'apply.git'
  | 'apply.done'
  // runner + recorder (M4.4b round 9): a bad `overlay` option; args [] (never a path or a text); library code, not an API code
  | 'overlay.invalid';

export class AtlasError extends Error {
  code: AtlasErrorCode;
  args: (string | number)[];

  constructor(code: AtlasErrorCode, message?: string, args: (string | number)[] = []) {
    super(message ?? code);
    this.name = 'AtlasError';
    this.code = code;
    this.args = args;
  }
}

// ---------------------------------------------------------------- TestRun (M2)
// Result of running a project's own tests in a working copy (packages/runner).
// Same SCHEMA_VERSION as Graph. `isolation` is always 'none': the tests run on the user's machine
// in a copy, with a scrubbed environment, and that is NOT a sandbox. CPU and memory are not enforced.
// `success` is not a field: derive it as totals.fail === 0, no file with status 'error', and no diagnostic with
// severity error (decision M2-12).
export const TEST_STATUSES = ['pass', 'flaky', 'fail', 'skipped', 'todo'] as const;
export const TestStatusSchema = z.enum(TEST_STATUSES);
export type TestStatus = z.infer<typeof TestStatusSchema>;

export const TestAttemptSchema = z.strictObject({
  n: z.number().int().min(1),
  status: z.enum(['passed', 'failed']),
  durationMs: z.number().min(0),
  message: z.string().optional(), // redacted, max 2 KiB
});
export type TestAttempt = z.infer<typeof TestAttemptSchema>;

export const TestCaseSchema = z.strictObject({
  id: z.string(), // "<relative posix file>::<fullName>", a duplicate gets "#2", "#3" in report order
  file: z.string(),
  fullName: z.string(),
  ancestors: z.array(z.string()),
  title: z.string(),
  status: TestStatusSchema,
  attempts: z.array(TestAttemptSchema),
});
export type TestCase = z.infer<typeof TestCaseSchema>;

export const TestFileResultSchema = z.strictObject({
  file: z.string(),
  status: z.enum(['passed', 'failed', 'skipped', 'error']),
  message: z.string().optional(),
});
export type TestFileResult = z.infer<typeof TestFileResultSchema>;

const count = z.number().int().min(0);
export const TestRunSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runner: z.enum(['vitest', 'jest']).nullable(),
  isolation: z.literal('none'), // always; no report may call this a sandbox
  limits: z.strictObject({
    timeoutMs: count,
    maxOutputBytes: count,
    cpuEnforced: z.literal(false),
    memoryEnforced: z.literal(false),
  }),
  exitCode: z.number().int().nullable(), // of the first attempt; null when killed
  timedOut: z.boolean(),
  truncated: z.boolean(), // output cap or maxTests hit
  durationMs: z.number().min(0),
  totals: z.strictObject({
    files: count,
    tests: count,
    pass: count,
    flaky: count,
    fail: count,
    skipped: count,
    todo: count,
  }),
  files: z.array(TestFileResultSchema),
  tests: z.array(TestCaseSchema),
  diagnostics: z.array(DiagnosticSchema),
});
export type TestRun = z.infer<typeof TestRunSchema>;

// ---------------------------------------------------------------- RunConfig (M3.1)
// `.system-atlas/run.json`, read from the user's ORIGINAL folder. It says how to start the app. No code runs to read it.
const portNumber = z.number().int().min(1).max(65535);

/** relative, no drive, no `..` part, either slash style: the folder must stay inside the project */
function insideProject(p: string): boolean {
  if (p === '' || p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p) || p.includes('\0')) return false;
  return !p.split(/[\\/]/).includes('..');
}

export const RunProcessSchema = z.strictObject({
  name: z.string().min(1).max(64),
  cwd: z.string().refine(insideProject, 'cwd must be relative and inside the project'),
  script: z.string().min(1).max(256), // a package.json script name (M3-3)
  port: portNumber,
  readyPath: z
    .string()
    .max(512)
    .refine((v) => v.startsWith('/'), 'readyPath starts with /')
    .optional(),
  trace: z.boolean().optional(), // A-M3-13: default true. false = start this process without the span hook (e.g. a Vite dev server)
});
export type RunProcess = z.infer<typeof RunProcessSchema>;

export const RunConfigSchema = z.strictObject({
  version: z.literal(1),
  processes: z.array(RunProcessSchema).min(1).max(8),
  baseUrl: z.string().refine((v) => /^https?:\/\//.test(v) && URL.canParse(v), 'baseUrl must be an http(s) URL'),
  // No `steps` in M3 (A-M3-5): the schema is strict, so a `steps` key is refused (app.unsupported). A scripted-steps shape comes with the UI in M4.
});
export type RunConfig = z.infer<typeof RunConfigSchema>;

// One line of the spans file written by the recorder hook (M3.2). The file is UNTRUSTED (the app's own code can write to it),
// so the reader checks every line with this strict schema. Only these fields exist (E7: no bodies, values, headers, cookies, query strings).
const hex = (n: number) => z.string().regex(new RegExp(`^[0-9a-f]{${n}}$`));
export const SpanSchema = z.strictObject({
  traceId: hex(32),
  spanId: hex(16),
  parentId: hex(16).nullable(),
  name: z.string().max(200),
  kind: z.number().int().min(0).max(4),
  startNs: z.number().finite().nonnegative(),
  durationMs: z.number().finite().nonnegative(),
  status: z.enum(['ok', 'error']),
  'http.method': z.string().max(16).optional(),
  'http.route': z.string().max(512).optional(),
  'http.status_code': z.number().int().min(100).max(599).optional(),
  'db.system': z.string().max(32).optional(),
  'db.statement': z.string().max(200).optional(), // the SHAPE only: literals, numbers and comments are cut by the hook
});
export type Span = z.infer<typeof SpanSchema>;

// The runtime recording (M3.3b). Strict, versioned like Graph. Every string is cut and has no control character.
// NEVER in it: spans.sources or any copy/project path, request/response bodies, headers, cookies, query or hash values, SQL parameter values.
// The labels say what the run was: no isolation, no CPU/memory limit, a best-effort browser guard (M3-1b), not a network sandbox.
const CONTROL_CHARS = /\p{Cc}/u;
const plain = (max: number) => z.string().max(max).refine((v) => !CONTROL_CHARS.test(v), 'control characters are not allowed');

export const RecordedActionSchema = z.strictObject({
  id: plain(16), // 'a0' (the first page load, only listed when it had client errors), 'a1' ...
  kind: z.enum(['click', 'submit', 'navigate', 'load']),
  label: plain(80),
  selector: plain(300), // role=<role>[name="<label>"] >> nth=<n>; '' for a0
});
export type RecordedAction = z.infer<typeof RecordedActionSchema>;

export const RecordedStepSchema = z.strictObject({
  from: plain(512),
  to: plain(512),
  label: plain(200),
  durationMs: z.number().finite().nonnegative(),
  status: z.enum(['ok', 'error']),
  httpStatus: z.number().int().min(100).max(599).optional(),
  link: z.enum(['trace', 'time']),
});
export type RecordedStep = z.infer<typeof RecordedStepSchema>;

export const RecordedClientErrorSchema = z.strictObject({
  message: plain(2048),
  file: plain(512).optional(),
  line: z.number().int().nonnegative().optional(),
  nodeId: plain(512).optional(),
});
export type RecordedClientError = z.infer<typeof RecordedClientErrorSchema>;

// `clientErrors` come already merged by observe (the same failure through pageerror and console.error counts once, and two different
// failures with the same text can be merged too): the counts are NOT exact (G-7).
export const RecordedFlowSchema = z.strictObject({
  actionId: plain(16),
  flowId: plain(512).nullable(),
  steps: z.array(RecordedStepSchema),
  clientErrors: z.array(RecordedClientErrorSchema),
});
export type RecordedFlow = z.infer<typeof RecordedFlowSchema>;

export const NodeHealthSchema = z.strictObject({
  nodeId: plain(512),
  status: z.enum(['ok', 'slow', 'error', 'unseen']),
  hits: z.number().int().nonnegative(),
  p95Ms: z.number().finite().nonnegative().optional(), // only when hits > 0
});
export type NodeHealth = z.infer<typeof NodeHealthSchema>;

export const RuntimeRecordingSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  isolation: z.literal('none'),
  cpuEnforced: z.literal(false),
  memoryEnforced: z.literal(false),
  networkBlocked: z.literal('best-effort'),
  guard: z.literal('best-effort'),
  guardNotCovered: z.array(plain(100)),
  pageApisRemoved: z.array(plain(100)),
  workerApisRemoved: z.array(plain(100)),
  browserSandbox: z.boolean(),
  actions: z.array(RecordedActionSchema),
  flows: z.array(RecordedFlowSchema),
  health: z.array(NodeHealthSchema),
  truncated: z.boolean(),
  diagnostics: z.array(DiagnosticSchema),
});
export type RuntimeRecording = z.infer<typeof RuntimeRecordingSchema>;

// Seam for the later architecture phase (S5)
export const FindingCategorySchema = z.enum(['bug', 'reliability', 'architecture']);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

// M4.1: the findings engine's data. Strict; every string is cut and has no control character (`plain`).
// A message is CODE + ARGS (B6), never a finished sentence. `file` is a project-relative posix path.
export const FINDING_RULES = ['no-json-on-204'] as const; // M4.1: one rule
export type FindingRule = (typeof FINDING_RULES)[number];

const MessageSchema = z.strictObject({ code: plain(64), args: z.array(z.union([plain(1100), z.number()])) });

// A fix candidate is DATA only (what to change and where); no diff is written before M4.4.
export const FixCandidateSchema = z.strictObject({
  id: z.enum(['guard-status', 'drop-json']),
  message: MessageSchema,
  target: z.strictObject({ file: plain(512), line: z.number().int().min(1), nodeId: plain(512) }),
});
export type FixCandidate = z.infer<typeof FixCandidateSchema>;

export const FindingSchema = z.strictObject({
  id: plain(512),
  rule: z.enum(FINDING_RULES),
  category: FindingCategorySchema,
  severity: z.enum(['high', 'med', 'low']),
  confidence: z.enum(['high', 'med', 'low']),
  source: z.enum(['test', 'rec', 'code']),
  file: plain(512),
  line: z.number().int().min(1),
  nodeId: plain(512),
  routeNodeId: plain(512),
  flowId: plain(512),
  link: z.enum(['trace', 'time']).optional(), // only when source is 'rec' (copied from the recorded step)
  message: MessageSchema,
  evidence: z.array(z.strictObject({ kind: z.enum(['graph', 'recording']), ref: plain(512) })), // node ids / flow ids / action ids, never free text
  fixable: z.boolean(),
  candidates: z.array(FixCandidateSchema),
  ignored: z.boolean(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const FindingsResultSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  findings: z.array(FindingSchema),
  diagnostics: z.array(DiagnosticSchema),
});
export type FindingsResult = z.infer<typeof FindingsResultSchema>;

// `.system-atlas/ignore.json` entry (B5)
export const IgnoreEntrySchema = z.strictObject({
  rule: plain(64),
  file: plain(512),
  line: z.number().int().min(1).optional(),
  by: plain(64),
  at: plain(32),
});
export type IgnoreEntry = z.infer<typeof IgnoreEntrySchema>;

// FixAttempt (M4.4a, B7): one try of one candidate on one finding. `newText` and `baseSha256` stay on the server and are NOT in here.
export const FixAttemptSchema = z.strictObject({
  id: plain(64),
  findingId: plain(512),
  candidateId: z.enum(['guard-status', 'drop-json']),
  result: z.enum(['verified', 'held']),
  heldBecause: z.array(plain(200)).max(20),
  file: plain(512),
  diff: z.array(z.strictObject({ kind: z.enum(['ctx', 'add', 'del']), text: z.string().max(400) })).max(200),
  createdAt: z.number(),
});
export type FixAttempt = z.infer<typeof FixAttemptSchema>;

export const REPORT_SNAPSHOT_VERSION = 1 as const;
export const ReportFixReasonSchema = z.enum([
  'candidate.notApplicable',
  'tests.unavailable',
  'tests.broke',
  'tests.broke.more',
  'recording.failed',
  'recording.newError',
  'recording.newError.more',
  'recording.nodeError',
  'recording.unplacedError',
  'finding.remains',
]);
const reportNodeId = z.string().regex(/^node-[1-9][0-9]{0,4}$/);
export const reportNodeLabel = (id: string): string => `Component ${id.slice('node-'.length)}`;
const reportFindingId = z.string().regex(/^finding-[1-9][0-9]{0,4}$/);
const reportTests = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('notRun') }),
  z.strictObject({ status: z.literal('loading') }),
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({
    status: z.literal('available'),
    runner: TestRunSchema.shape.runner,
    totals: TestRunSchema.shape.totals,
    durationMs: TestRunSchema.shape.durationMs,
    timedOut: z.boolean(),
    truncated: z.boolean(),
  }),
]);

export const ReportSnapshotSchema = z.strictObject({
  version: z.literal(REPORT_SNAPSHOT_VERSION),
  capturedAt: z.iso.datetime({ precision: 3 }),
  project: z.literal('Project'),
  nodes: z.array(z.strictObject({
    id: reportNodeId,
    label: z.string().max(15),
    kind: NodeKindSchema,
    tier: NodeSchema.shape.tier,
  })).max(10000),
  edges: z.array(z.strictObject({ from: reportNodeId, to: reportNodeId })).max(50000),
  findings: z.array(z.strictObject({
    id: reportFindingId,
    rule: FindingSchema.shape.rule,
    category: FindingCategorySchema,
    severity: FindingSchema.shape.severity,
    confidence: FindingSchema.shape.confidence,
    source: FindingSchema.shape.source,
    nodeIds: z.array(reportNodeId).max(2),
  })).max(10000),
  tests: reportTests,
  fixes: z.array(z.strictObject({
    id: z.string().regex(/^fix-[1-9][0-9]?$/),
    findingId: reportFindingId,
    candidate: FixAttemptSchema.shape.candidateId,
    result: FixAttemptSchema.shape.result,
    applied: z.boolean(),
    reasons: z.array(ReportFixReasonSchema).max(20),
  })).max(50),
  // No current attempt carries a comparable pair of measurements.
  comparison: z.null(),
}).superRefine((report, ctx) => {
  const issue = (path: (string | number)[], message: string): void => {
    ctx.addIssue({ code: 'custom', path, message });
  };
  function uniqueIds(items: readonly { id: string }[], key: string): Set<string> {
    const ids = new Set<string>();
    items.forEach(({ id }, index) => {
      if (ids.has(id)) issue([key, index, 'id'], 'Duplicate report ID');
      ids.add(id);
    });
    return ids;
  }
  const nodes = uniqueIds(report.nodes, 'nodes');
  report.nodes.forEach(({ id, label }, index) => {
    if (label !== reportNodeLabel(id)) issue(['nodes', index, 'label'], 'Expected a generic report node label');
  });
  const findings = uniqueIds(report.findings, 'findings');
  uniqueIds(report.fixes, 'fixes');
  report.edges.forEach(({ from, to }, index) => {
    if (!nodes.has(from)) issue(['edges', index, 'from'], 'Unknown report node');
    if (!nodes.has(to)) issue(['edges', index, 'to'], 'Unknown report node');
  });
  report.findings.forEach(({ nodeIds }, index) => {
    nodeIds.forEach((id, ref) => {
      if (!nodes.has(id)) issue(['findings', index, 'nodeIds', ref], 'Unknown report node');
    });
  });
  report.fixes.forEach(({ findingId, applied, result }, index) => {
    if (!findings.has(findingId)) issue(['fixes', index, 'findingId'], 'Unknown report finding');
    if (applied && result !== 'verified') issue(['fixes', index, 'applied'], 'Apply requires a verified fix');
  });
});
export type ReportSnapshot = z.infer<typeof ReportSnapshotSchema>;

// ID scheme (deterministic, no hand names). Paths are relative and use "/" on every OS.
export const clientId = (relPath: string, symbol: string): string => `client:${relPath}#${symbol}`;
export const serviceId = (relPath: string): string => `service:${relPath}#app`;
export const routeId = (method: string, fullPath: string): string => `route:${method} ${fullPath}`;
export const tableId = (table: string): string => `db:sqlite#${table}`;

// ---------------------------------------------------------------- local server API (M4.2, packages/server)
// Every response of the local server is checked against one of these strict schemas BEFORE it is sent; a response that fails its own
// schema becomes 500 `response.invalid` (fail closed). Errors are `{ error: { code, args } }`: code + args only (B6), never a sentence,
// a path, a response body or a stack trace.
export const API_VERSION = 1 as const;

/** Codes the server (and the CLI) puts into an API error body, one table: code -> default HTTP status. A job error may also carry a
 *  library code (AtlasErrorCode / DIAGNOSTIC_SEVERITY); those are not listed here. `folder.tooBroad` is only used by the CLI (exit 2). */
export const API_ERROR_STATUS = {
  'folder.tooBroad': 400,
  'trust.required': 403,
  'job.busy': 409,
  'job.finished': 409,
  'job.stuck': 409,
  'not.ready': 409,
  'not.found': 404,
  'method.invalid': 405,
  'response.invalid': 500,
  'server.error': 500,
  'ignore.unwritable': 409,
  'ignore.unreadable': 409,
  'ignore.full': 409,
  'ignore.notFound': 404,
  'ignore.unknownFinding': 400,
  'auth.required': 401,
  'host.invalid': 421,
  'origin.invalid': 403,
  'body.tooLarge': 413,
  'body.invalid': 400,
  'body.type': 415,
  'sse.full': 429,
  'header.tooLarge': 431,
  'request.invalid': 400,
  'fix.needsRecording': 409,
  'finding.unknown': 404,
  'finding.ignored': 409,
  'attempt.unknown': 404,
  'attempt.notVerified': 409,
  'apply.noGit': 409,
  'apply.noCommit': 409,
  'apply.untracked': 409,
  'apply.special': 409,
  'apply.dirty': 409,
  'apply.stale': 409,
  'apply.mixedEol': 409,
  'apply.branchConflict': 409,
  'apply.git': 409,
  'apply.done': 409,
} as const;
export type ApiErrorCode = keyof typeof API_ERROR_STATUS;
export const API_ERROR_CODES = Object.keys(API_ERROR_STATUS) as ApiErrorCode[];

const apiArgs = z.array(z.union([z.string().max(1100), z.number()])).max(16);
const apiCode = z.string().min(1).max(64);
export const ApiErrorBodySchema = z.strictObject({ error: z.strictObject({ code: apiCode, args: apiArgs }) });
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

export const JOB_KINDS = ['analyze', 'test', 'record', 'fix'] as const;
export const JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;
export const JobKindSchema = z.enum(JOB_KINDS);
export type JobKind = z.infer<typeof JobKindSchema>;
export const JobStatusSchema = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const JobInfoSchema = z.strictObject({
  id: z.string().min(1).max(64),
  kind: JobKindSchema,
  status: JobStatusSchema,
  step: z.string().max(32).nullable(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  error: z.strictObject({ code: apiCode, args: apiArgs }).optional(),
  diagnostics: z.array(DiagnosticSchema),
});
export type JobInfo = z.infer<typeof JobInfoSchema>;
export const JobResponseSchema = JobInfoSchema.extend({ apiVersion: z.literal(API_VERSION) });

export const SessionResponseSchema = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  startedAt: z.number(),
  project: z.strictObject({ name: z.string().max(64) }),
  trust: z.strictObject({ granted: z.boolean() }),
  isolation: z.literal('none'),
  jobs: z.strictObject({ running: JobInfoSchema.nullable() }),
});

// GET /api/graph, /api/recording, /api/tests: the payload is WRAPPED under one key (decision A-M4.2-5), diagnostics and stats next to it
export const GraphResponseSchema = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  analysisRevision: count.optional(),
  graph: GraphSchema,
  diagnostics: z.array(DiagnosticSchema),
  stats: z.strictObject({ filesRead: count, cacheHits: count, nodesOmitted: count, ms: z.number().min(0) }),
});
export const RecordingResponseSchema = z.strictObject({ apiVersion: z.literal(API_VERSION), recording: RuntimeRecordingSchema });
export const TestsResponseSchema = z.strictObject({ apiVersion: z.literal(API_VERSION), tests: TestRunSchema });

export const FindingsResponseSchema = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  analysisRevision: count.optional(),
  findings: z.array(FindingSchema),
  nodes: z.record(z.string(), z.strictObject({ title: z.string(), kind: NodeKindSchema, file: z.string() })),
  flows: z.record(z.string(), z.strictObject({ name: z.string() })),
  diagnostics: z.array(DiagnosticSchema),
});
export type FindingsResponse = z.infer<typeof FindingsResponseSchema>;

export const GRAPH_LABELS_HEADER = 'x-atlas-graph-labels';
export const GraphLabelsFindingsSchema = FindingsResponseSchema.omit({ nodes: true, flows: true }).extend({
  graphLabels: z.literal(true),
  analysisRevision: count,
});
export type PairedFindingsResponse = z.infer<typeof GraphLabelsFindingsSchema> | FindingsResponse;

/** Match lookup behavior on both sides of the workspace API. */
export function findingLabels(graph: Graph, findings: readonly Finding[]): Pick<FindingsResponse, 'nodes' | 'flows'> {
  const nodeIds = new Set<string>();
  const flowIds = new Set<string>();
  for (const finding of findings) {
    nodeIds.add(finding.nodeId);
    nodeIds.add(finding.routeNodeId);
    for (const evidence of finding.evidence) {
      if (evidence.kind === 'graph') nodeIds.add(evidence.ref);
    }
    flowIds.add(finding.flowId);
  }
  // Write directly into dictionaries without inherited keys. Project IDs may be "__proto__".
  const nodes: FindingsResponse['nodes'] = Object.create(null);
  const flows: FindingsResponse['flows'] = Object.create(null);
  for (const { id, title, kind, file } of graph.nodes) {
    if (nodeIds.has(id)) nodes[id] = { title, kind, file };
  }
  for (const { id, name } of graph.flows) {
    if (flowIds.has(id)) flows[id] = { name };
  }
  return { nodes, flows };
}

export const JobAcceptedSchema = z.strictObject({ apiVersion: z.literal(API_VERSION), jobId: z.string().min(1).max(64) });
export const SseHelloSchema = z.strictObject({ apiVersion: z.literal(API_VERSION) });
export const SseJobEventSchema = z.strictObject({ jobId: z.string().min(1).max(64), kind: JobKindSchema, status: JobStatusSchema, step: z.string().max(32).nullable() });
export const SseHeartbeatSchema = z.strictObject({ t: z.number() });

// request bodies (strict: an unknown key, `__proto__` included, is a 400)
// `fix` is a job kind but NOT startable here: it needs a findingId and has its own endpoint (M4.4b)
export const JobRequestSchema = z.strictObject({ kind: z.enum(['analyze', 'test', 'record']) });
// M4.4b: the client sends ids only, never a path, a patch or text (F2)
export const FixRequestSchema = z.strictObject({ findingId: z.string().min(1).max(512), candidateId: z.enum(['guard-status', 'drop-json']).optional() });
export type FixRequest = z.infer<typeof FixRequestSchema>;
export const ApplyRequestSchema = z.strictObject({ attemptId: z.string().min(1).max(64) });
export type ApplyRequest = z.infer<typeof ApplyRequestSchema>;
// GET /api/fixes: the attempts of this session, newest first, at most 50. `newText` and `baseSha256` are not in a FixAttempt.
export const FixesResponseSchema = z.strictObject({ apiVersion: z.literal(API_VERSION), fixes: z.array(FixAttemptSchema).max(50) });
export type FixesResponse = z.infer<typeof FixesResponseSchema>;
// POST /api/apply: the branch is `atlas/fix-N` (N 1..50) and the commit is 40 lower-case hex, because the UI puts them into a command the user copies
export const ApplyResponseSchema = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  branch: z.string().regex(/^atlas\/fix-([1-9]|[1-4][0-9]|50)$/),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  identity: z.enum(['user', 'fallback']),
});
export type ApplyResponse = z.infer<typeof ApplyResponseSchema>;
export const IgnoreRequestSchema = z.strictObject({ rule: z.enum(FINDING_RULES), file: z.string().min(1).max(512), line: z.number().int().min(1).optional() });
export type IgnoreRequest = z.infer<typeof IgnoreRequestSchema>;
