// The web package parses every API response with the strict schemas of `@system-atlas/schema` (rule 6): nothing is redefined here.
export {
  ApiErrorBodySchema,
  ApplyResponseSchema,
  FindingsResponseSchema,
  GRAPH_LABELS_HEADER,
  GraphLabelsFindingsSchema,
  findingLabels,
  FixesResponseSchema,
  GraphResponseSchema,
  IgnoreRequestSchema,
  JobAcceptedSchema,
  JobResponseSchema,
  RecordingResponseSchema,
  SessionResponseSchema,
  SseHeartbeatSchema,
  SseHelloSchema,
  SseJobEventSchema,
  TestsResponseSchema,
  API_ERROR_CODES,
  DIAGNOSTIC_CODES,
  FINDING_RULES,
  JOB_KINDS,
  JOB_STATUSES,
} from '@system-atlas/schema';
export type { ApplyResponse, Diagnostic, FindingsResponse, PairedFindingsResponse, FixesResponse, IgnoreRequest, JobInfo, JobKind, JobStatus } from '@system-atlas/schema';
import type {
  GraphResponseSchema,
  JobResponseSchema,
  RecordingResponseSchema,
  SessionResponseSchema,
  TestsResponseSchema,
} from '@system-atlas/schema';

// the schema package exports these schemas but not their types (spec gap F4): derived here
export type SessionResponse = ReturnType<typeof SessionResponseSchema.parse>;
export type GraphResponse = ReturnType<typeof GraphResponseSchema.parse>;
export type RecordingResponse = ReturnType<typeof RecordingResponseSchema.parse>;
export type TestsResponse = ReturnType<typeof TestsResponseSchema.parse>;
export type JobResponse = ReturnType<typeof JobResponseSchema.parse>;
