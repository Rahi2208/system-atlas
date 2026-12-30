import type { Finding, FindingsResult, Graph, IgnoreEntry, RecordedFlow, RecordedStep, RuntimeRecording } from '@system-atlas/schema';
import { clean, splitFileLine } from '../clean.ts';
import { dropJson, guard204, noJson204 } from '../messages.ts';

// Rule `no-json-on-204`: a route answers 204 (no body) and the client function that calls it does `.json()`.
// Pure: no I/O, never mutates its input, every string that goes out is cut and cleaned.
export const RULE = 'no-json-on-204' as const;
const MAX_ID = 512;
const MAX_ROUTE_ARG = 600;

type Diag = FindingsResult['diagnostics'][number];
export interface RuleOutput {
  findings: Finding[];
  diagnostics: Diag[];
}

interface JsonError {
  file?: string;
  line?: number;
}

// A-M4.1-8/-12/-17: an error file that is absolute, holds a sentinel, climbs out (`..` part on / or \), hides a separator in %-form or is too long is "no file"
const unusableFile = (f: string): boolean =>
  f === '' ||
  f.length > MAX_ID ||
  /^[\\/]/.test(f) ||
  /^[A-Za-z]:/.test(f) ||
  f.toLowerCase().includes('file:') ||
  f.includes('<') ||
  f.includes('>') ||
  f.startsWith('~/') ||
  /%2f|%5c/i.test(f) ||
  f.split(/[\\/]/).includes('..');

/** the first JSON client error for `nodeId` in these flows, in recording order */
function firstJsonError(flows: readonly RecordedFlow[], nodeId: string): JsonError | undefined {
  for (const flow of flows) {
    for (const e of Array.isArray(flow.clientErrors) ? flow.clientErrors : []) {
      if (e.nodeId !== nodeId || typeof e.message !== 'string' || !e.message.includes('JSON')) continue; // case-sensitive (A-M4.1-6)
      const found: JsonError = {};
      if (e.file !== undefined) found.file = e.file;
      if (e.line !== undefined) found.line = e.line;
      return found;
    }
  }
  return undefined;
}

/**
 * u12 (spec 12.5 P1): a JSON error with NO PLACE (no nodeId, and no file or no line), in ANY flow: Chromium sometimes sends the `res.json()` error
 * without an exception object, so the recorder cannot tie it to a node. "Not known" is not "safe": the caller keeps the static finding.
 */
function hasUnplacedJsonError(flows: readonly RecordedFlow[]): boolean {
  for (const flow of flows) {
    for (const e of Array.isArray(flow.clientErrors) ? flow.clientErrors : []) {
      if (e.nodeId !== undefined || (e.file !== undefined && e.line !== undefined)) continue;
      if (typeof e.message === 'string' && e.message.includes('JSON')) return true; // case-sensitive, like firstJsonError
    }
  }
  return false;
}

/** a recorded flow is a clean 204 when no step is in error and some client->app step has httpStatus 204; gives the FIRST such step (A-M4.1-15) */
function cleanStep(flow: RecordedFlow, clientId: string, appId: string): RecordedStep | undefined {
  const steps = Array.isArray(flow.steps) ? flow.steps : [];
  if (steps.some((s) => s.status === 'error')) return undefined;
  return steps.find((s) => s.from === clientId && s.to === appId && s.httpStatus === 204);
}

export function runNoJsonOn204(graph: Graph, recording: RuntimeRecording | undefined, ignore: readonly IgnoreEntry[]): RuleOutput {
  const nodes = new Map<string, Graph['nodes'][number]>();
  for (const n of Array.isArray(graph.nodes) ? graph.nodes : []) nodes.set(n.id, n);
  const recFlows: RecordedFlow[] | undefined = recording ? (Array.isArray(recording.flows) ? recording.flows : []) : undefined;
  // u12 G2: the answer is the same for every candidate flow of THIS call, so it is found at most once, and only when first needed (no cache outside this call)
  let unplacedJson: boolean | undefined;
  const unplacedJsonError = (flows: readonly RecordedFlow[]): boolean => (unplacedJson ??= hasUnplacedJsonError(flows));

  const ignored = new Map<string, { any: boolean; lines: Set<number> }>();
  for (const e of ignore) {
    const key = `${e.rule}\u0000${e.file}`;
    const slot = ignored.get(key) ?? { any: false, lines: new Set<number>() };
    if (e.line === undefined) slot.any = true;
    else slot.lines.add(e.line);
    ignored.set(key, slot);
  }

  const findings: Finding[] = [];
  const diagnostics: Diag[] = [];
  for (const flow of Array.isArray(graph.flows) ? graph.flows : []) {
    if (flow.kind !== 'request') continue;
    const steps = Array.isArray(flow.steps) ? flow.steps : [];
    // the step whose `to` is the Express app node and whose `from` is a client function node
    let clientNode: Graph['nodes'][number] | undefined;
    let appId = '';
    for (const s of steps) {
      const from = nodes.get(s.from);
      if (from !== undefined && from.kind === 'client' && s.to.startsWith('service:') && nodes.has(s.to)) {
        clientNode = from;
        appId = s.to;
        break;
      }
    }
    const routeStep = steps.find((s) => s.to.startsWith('route:') && nodes.has(s.to));
    const routeNode = routeStep ? nodes.get(routeStep.to) : undefined;
    if (clientNode === undefined || routeNode === undefined) continue;
    if (!(Array.isArray(routeNode.meta?.statuses) && routeNode.meta.statuses.includes(204))) continue;
    if (clientNode.meta?.parsesJson !== true) continue;

    const start = splitFileLine(clientNode.file);
    const nodeId = clientNode.id;
    const routeId = routeNode.id;
    let source: Finding['source'] = 'code';
    let severity: Finding['severity'] = 'med';
    let confidence: Finding['confidence'] = 'med';
    let file = start.file;
    let line = start.line;
    let link: Finding['link'];
    let actionId: string | undefined;

    if (recFlows !== undefined) {
      const recorded = recFlows.filter((f) => f.flowId === flow.id);
      const clean204 = recorded.map((f) => ({ f, step: cleanStep(f, nodeId, appId) })).find((x) => x.step !== undefined);
      if (clean204 !== undefined && clean204.step !== undefined) {
        // A-M4.1-11/-17: errors count in this flow, or in a flowId:null flow of the same action; the own flow wins
        const sameAction = recFlows.filter((f) => f.flowId === null && f.actionId === clean204.f.actionId);
        const err = firstJsonError(recorded, nodeId) ?? firstJsonError(sameAction, nodeId);
        if (err === undefined) {
          // u12 P1: a JSON error with no place may be this node's: the evidence does not prove the app copes, the static guess stays
          if (!unplacedJsonError(recFlows)) {
            // the app copes: evidence beats the static guess
            diagnostics.push({ code: 'finding.suppressed', severity: 'info', args: [RULE, clean(nodeId, MAX_ID)] });
            continue;
          }
        } else {
          source = 'rec';
          severity = 'high';
          confidence = clean204.step.link === 'time' ? 'med' : 'high';
          link = clean204.step.link;
          actionId = clean204.f.actionId;
          // where the error happened; the node's own file:line when the error has no usable place (E66, A-M4.1-8)
          if (typeof err.file === 'string' && !unusableFile(err.file) && typeof err.line === 'number' && Number.isInteger(err.line) && err.line >= 1) {
            if (err.file !== start.file || err.line >= start.line) {
              file = err.file;
              line = err.line;
            }
          }
        }
      } else if (recorded.length > 0) {
        confidence = 'low'; // the flow ran but is not a clean 204: the static guess stays, with less trust
      }
    }

    // A-M4.1-13: no place of its own -> the route node's place; none at all -> no finding (the schema never sees file '')
    if (file === '') {
      const rs = splitFileLine(routeNode.file);
      file = rs.file;
      line = rs.line;
    }
    if (clean(file, MAX_ID) === '') {
      diagnostics.push({ code: 'finding.suppressed', severity: 'info', args: [RULE, clean(nodeId, MAX_ID)] });
      continue;
    }

    const fileOut = clean(file, MAX_ID);
    const fnName = clean(nodeId.includes('#') ? nodeId.slice(nodeId.lastIndexOf('#') + 1) : nodeId, 200);
    const nodeOut = clean(nodeId, MAX_ID);
    const routeOut = clean(routeId, MAX_ID);
    const target = { file: fileOut, line, nodeId: nodeOut };
    const methodRoute = clean(routeId.startsWith('route:') ? routeId.slice('route:'.length) : routeId, MAX_ROUTE_ARG);
    const evidence: Finding['evidence'] = [
      { kind: 'graph', ref: routeOut },
      { kind: 'graph', ref: nodeOut },
    ];
    if (source === 'rec') {
      evidence.push({ kind: 'recording', ref: clean(flow.id, MAX_ID) });
      if (actionId !== undefined) evidence.push({ kind: 'recording', ref: clean(actionId, 16) });
    }
    const slot = ignored.get(`${RULE}\u0000${fileOut}`);
    const finding: Finding = {
      id: clean(`${RULE}:${nodeId}:${routeId}`, MAX_ID),
      rule: RULE,
      category: 'bug',
      severity,
      confidence,
      source,
      file: fileOut,
      line,
      nodeId: nodeOut,
      routeNodeId: routeOut,
      flowId: clean(flow.id, MAX_ID),
      ...(link !== undefined && source === 'rec' ? { link } : {}),
      message: noJson204(methodRoute, fileOut, line),
      evidence,
      fixable: true,
      candidates: [
        { id: 'guard-status', message: guard204(fnName, fileOut, line), target: { ...target } },
        { id: 'drop-json', message: dropJson(fnName, fileOut, line), target: { ...target } },
      ],
      ignored: slot !== undefined && (slot.any || slot.lines.has(line)),
    };
    findings.push(finding);
  }
  return { findings, diagnostics };
}
