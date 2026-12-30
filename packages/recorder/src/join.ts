import type { Diagnostic, Graph, RecordedAction, RecordedClientError, RecordedFlow, RecordedStep, Span } from '@system-atlas/schema';
import type { ActionObservation, ObservedRequest } from './observe.ts';

// The join (M3.3b): what the browser saw (observations) + what the server did (spans) + the graph = recorded flows.
// A recording FILLS the steps of an existing graph flow with durations and status; it never invents structure. What cannot be
// tied to a graph flow is NOT guessed: it becomes `span.unmapped` (info). Only fields of SpanSchema are read from the spans.

const CONTROL = /\p{Cc}/gu;
/** every string of the recording: no control characters, cut */
export const clean = (s: string, max: number): string => s.replace(CONTROL, ' ').slice(0, max);
/** A-M3-49: only values the schema accepts get into the recording; the rest is left out, never a throw */
const goodStatus = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599;
const goodLine = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n > 0;
const ms3 = (n: number): number => Math.round(n * 1000) / 1000;

interface ServerSpan extends Span {
  'http.method': string;
  'http.route': string;
}
const isServerSpan = (s: Span): s is ServerSpan => s.kind === 1 && s['http.method'] !== undefined && s['http.route'] !== undefined;

/** `/api/messages/:id` -> a regex over a concrete path (`:name` = one segment) */
function routeMatcher(route: string): RegExp {
  const parts = route.split('/').map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  return new RegExp(`^${parts.join('/')}/?$`);
}
const requestFor = (reqs: ObservedRequest[], method: string, route: string): ObservedRequest | undefined => {
  const re = routeMatcher(route);
  return reqs.find((r) => r.method.toUpperCase() === method.toUpperCase() && re.test(r.path));
};

const verbOf = (statement: string | undefined): string => (statement ?? '').trim().split(/\s+/)[0]?.toUpperCase() ?? '';

/** db spans (any span with `db.system`) of the same trace that sit below `http` by following `parentId` up (A-M3-11) */
function dbSpansBelow(http: Span, spans: Span[]): Span[] {
  const byId = new Map<string, Span>();
  for (const s of spans) if (s.traceId === http.traceId) byId.set(s.spanId, s);
  const out: Span[] = [];
  for (const s of byId.values()) {
    if (s['db.system'] === undefined) continue;
    let cur: Span | undefined = s;
    for (let hops = 0; cur !== undefined && cur.parentId !== null && hops < 64; hops++) {
      if (cur.parentId === http.spanId) {
        out.push(s);
        break;
      }
      cur = byId.get(cur.parentId);
    }
  }
  return out;
}

interface Match {
  flowId: string;
  span: ServerSpan;
  link: 'trace' | 'time';
}

export interface JoinInput {
  graph: Graph;
  observations: ActionObservation[];
  spans: Span[];
}
export interface JoinResult {
  actions: RecordedAction[];
  flows: RecordedFlow[];
  diagnostics: Diagnostic[];
}

/** Where does a client error go: the client node of the same file with the largest start line <= the error line. */
function placeError(graph: Graph, file: string | undefined, line: number | undefined): string | undefined {
  if (file === undefined || line === undefined) return undefined;
  let best: { id: string; start: number } | undefined;
  for (const n of graph.nodes) {
    if (n.kind !== 'client') continue;
    const at = n.file.lastIndexOf(':');
    if (at < 0 || n.file.slice(0, at) !== file) continue;
    const start = Number(n.file.slice(at + 1));
    if (!Number.isInteger(start) || start > line) continue;
    if (best === undefined || start > best.start) best = { id: n.id, start };
  }
  return best?.id;
}

function buildSteps(graph: Graph, m: Match, obs: ActionObservation, spans: Span[]): RecordedStep[] | undefined {
  const flow = graph.flows.find((f) => f.id === m.flowId);
  if (flow === undefined) return undefined;
  const method = m.span['http.method'];
  const route = m.span['http.route'];
  const request = requestFor(obs.requests, method, route);
  const http = m.span;
  const dbBelow = dbSpansBelow(http, spans);
  const kindOf = new Map(graph.nodes.map((n) => [n.id, n.kind]));
  return flow.steps.map((st): RecordedStep => {
    const base = { from: clean(st.from, 512), to: clean(st.to, 512), label: clean(st.label, 200), link: m.link };
    if (st.label === 'call') return { ...base, durationMs: 0, status: 'ok' };
    if (m.flowId === `request:${st.label}`) {
      // client function -> app: the browser request
      if (request === undefined) return { ...base, durationMs: 0, status: 'ok' };
      const bad = request.failed || (request.status ?? 0) >= 500;
      return { ...base, durationMs: ms3(request.durationMs), status: bad ? 'error' : 'ok', ...(goodStatus(request.status) ? { httpStatus: request.status } : {}) };
    }
    if (st.label === 'route') {
      // app -> route: the server http span
      const code = http['http.status_code'];
      const bad = http.status === 'error' || (code ?? 0) >= 500;
      return { ...base, durationMs: ms3(http.durationMs), status: bad ? 'error' : 'ok', ...(goodStatus(code) ? { httpStatus: code } : {}) };
    }
    if (kindOf.get(st.to) === 'db') {
      // route -> db: the sum of the db spans below the http span whose verb equals the label; no match = 0 ms, no `unmapped`
      const mine = dbBelow.filter((s) => verbOf(s['db.statement']) === st.label.toUpperCase());
      const sum = mine.reduce((a, s) => a + s.durationMs, 0);
      return { ...base, durationMs: ms3(sum), status: mine.some((s) => s.status === 'error') ? 'error' : 'ok' };
    }
    return { ...base, durationMs: 0, status: 'ok' };
  });
}

/**
 * Tie observations and server spans to the flows of `graph`. Never throws on odd values: a status outside 100..599, a line that is not a
 * safe positive integer and ids that are too long or hold control characters are left out or cut (A-M3-49).
 * Spans: the function sorts a COPY by `startNs` (stable), so "the first span by start wins" holds even for an unsorted input;
 * the db summing below an http span follows `parentId` upwards and stops after 64 parent hops (cycles end there, a deeper db span is not counted).
 */
export function joinRecording(input: JoinInput): JoinResult {
  const { graph, observations } = input;
  const spans = [...input.spans].sort((a, b) => a.startNs - b.startNs);
  const diagnostics: Diagnostic[] = [];
  const actions: RecordedAction[] = [];
  const flows: RecordedFlow[] = [];
  const flowIds = new Set(graph.flows.map((f) => f.id));
  const servers = spans.filter(isServerSpan);
  const traceIds = new Set(observations.map((o) => o.traceId));
  const hasTrace = new Set(spans.map((s) => s.traceId));

  for (const obs of observations) {
    const id = clean(obs.action.id, 16);
    actions.push({ id, kind: obs.action.kind, label: clean(obs.action.label, 80), selector: clean(obs.action.selector, 300) });

    const unmapped = new Set<string>();
    const unmap = (method: string, route: string): void => {
      const key = `${method} ${route}`;
      if (unmapped.has(key)) return;
      unmapped.add(key);
      diagnostics.push({ code: 'span.unmapped', severity: 'info', args: [id, clean(method, 16), clean(route, 200)] });
    };

    const matches: Match[] = [];
    const add = (s: ServerSpan, link: 'trace' | 'time'): void => {
      const flowId = `request:${s['http.method']} ${s['http.route']}`;
      if (!flowIds.has(flowId)) return unmap(s['http.method'], s['http.route']);
      if (!matches.some((m) => m.flowId === flowId)) matches.push({ flowId, span: s, link });
    };

    if (obs.action.kind !== 'load') {
      if (hasTrace.has(obs.traceId)) {
        for (const s of servers) if (s.traceId === obs.traceId) add(s, 'trace');
      } else if (obs.requests.length > 0) {
        // `link: 'time'` (cross-origin calls carry no header): method + route inside the action window, EXACTLY ONE candidate or nothing is guessed
        const cands = servers.filter(
          (s) =>
            !traceIds.has(s.traceId) &&
            s.startNs / 1e6 >= obs.startedAt &&
            s.startNs / 1e6 <= obs.endedAt &&
            requestFor(obs.requests, s['http.method'], s['http.route']) !== undefined,
        );
        if (cands.length === 1) add(cands[0] as ServerSpan, 'time');
        else for (const s of cands) unmap(s['http.method'], s['http.route']);
      }
    }

    const mine: RecordedFlow[] = [];
    for (const m of matches) {
      const steps = buildSteps(graph, m, obs, spans);
      if (steps !== undefined) mine.push({ actionId: id, flowId: clean(m.flowId, 512), steps, clientErrors: [] });
    }

    // client errors: placed on a client node by file + largest start line <= the error line; else kept without nodeId + `client.error`
    for (const e of obs.clientErrors) {
      const line = goodLine(e.line) ? e.line : undefined;
      const rawNode = placeError(graph, e.file, line);
      const nodeId = rawNode === undefined ? undefined : clean(rawNode, 512);
      if (nodeId === undefined) diagnostics.push({ code: 'client.error', severity: 'warn', args: [id, clean(e.file ?? 'unknown', 512)] });
      const rec: RecordedClientError = {
        message: clean(e.message, 2048),
        ...(e.file === undefined ? {} : { file: clean(e.file, 512) }),
        ...(line === undefined ? {} : { line }),
        ...(nodeId === undefined ? {} : { nodeId }),
      };
      let home = nodeId === undefined ? undefined : mine.find((f) => f.steps.some((s) => s.from === nodeId || s.to === nodeId));
      home ??= mine[0];
      if (home === undefined) {
        home = { actionId: id, flowId: null, steps: [], clientErrors: [] };
        mine.push(home);
      }
      home.clientErrors.push(rec);
    }
    flows.push(...mine);
  }
  return { actions, flows, diagnostics };
}
