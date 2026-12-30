import { findingLabels } from '@system-atlas/schema';
import type { ResolvedDeps } from './deps.ts';
import type { JobManager } from './jobs.ts';

/**
 * The body of GET /api/findings (also the answer of POST/DELETE /api/ignore): findings plus the labels of the nodes and flows they point to,
 * so the UI never needs a second call. Recomputed from the latest graph + latest recording + ignore.json on every call (cheap, pure).
 * Returns undefined while there is no graph yet. The result is NOT trusted: the caller validates it against its strict schema.
 */
export async function buildFindings(rootDir: string, deps: ResolvedDeps, jobs: JobManager, useGraphLabels = false): Promise<unknown> {
  const { graph, analysisRevision } = jobs;
  if (!graph) return undefined;
  const ign = await deps.readIgnore(rootDir);
  const res = deps.findFindings({ graph, ...(jobs.recording ? { recording: jobs.recording } : {}), ignore: ign.entries });
  const diagnostics: unknown = Array.isArray(res.diagnostics) ? [...ign.diagnostics, ...res.diagnostics] : res.diagnostics;
  const body = { apiVersion: 1, analysisRevision, findings: res.findings, diagnostics };
  return useGraphLabels
    ? { ...body, graphLabels: true }
    : { ...body, ...findingLabels(graph, res.findings) };
}
