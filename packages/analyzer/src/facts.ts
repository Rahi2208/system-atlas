// Facts that parseFile pulls out of ONE file. No cross-file logic here.
// They are JSON-safe and do not contain the file path, so they can be cached by content hash.

export type SqlVerb = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

export interface ImportFact {
  local: string;
  source: string; // raw specifier, e.g. "./api.js"
  imported: string; // "default", "*" (namespace) or a named export
  requireKind?: 'bare' | 'member';
}

export interface NetFact {
  method: string | null; // null = could not be read (dynamic)
  url: string | null; // null = dynamic. Otherwise a path pattern like "/api/messages/:param"
  line: number;
}

export interface AxiosCallFact extends NetFact {
  kind: 'axios-candidate';
  receiver: string;
  namespace?: string;
  absolute: boolean;
}

export type RequestFact = (NetFact & { kind: 'network' }) | AxiosCallFact;

export interface SqlFact {
  verb: SqlVerb;
  table: string;
}

export interface FnFact {
  kind: 'top-level' | 'object-literal-method' | 'commonjs-member';
  line: number;
  component: boolean;
  renders: string[]; // JSX tag names (capitalized or dotted)
  calls: string[]; // callee texts, with member receivers checked against module bindings
  requests: RequestFact[]; // scan order, including candidates to resolve at link time
  parsesJson: boolean;
  statuses: number[]; // res.status(n) / res.sendStatus(n)
  sql: SqlFact[];
}

export type MountTarget =
  | { kind: 'ident'; name: string }
  | { kind: 'member'; obj: string; name: string }
  | { kind: 'require'; source: string }
  | { kind: 'call' }; // mount through a function, not resolved

export interface MountFact {
  owner: string; // variable name of the app or router
  prefix: string | null; // null = dynamic
  target: MountTarget;
  line: number;
}

export type HandlerFact =
  | { kind: 'inline'; statuses: number[]; sql: SqlFact[] }
  | { kind: 'ref'; obj?: string; name: string };

export interface RouteFact {
  owner: string;
  method: string; // GET POST PUT DELETE PATCH HEAD OPTIONS ALL
  path: string | null; // null = dynamic
  line: number;
  handlers: HandlerFact[];
}

// Bump this marker for incompatible draft facts while the unreleased analyzer version shares a cache key.
export const FACTS_FORMAT_REVISION = 8;

export interface FileFacts {
  failed?: { line: number; code: number }; // syntax error: all other fields are empty
  formatRevision: typeof FACTS_FORMAT_REVISION;
  imports: ImportFact[];
  importsAxios: boolean;
  exports: Record<string, string>; // export name -> local key
  esmDefault?: string | null; // explicit ESM default: local key, or null when unresolved
  commonJsDefault?: string; // local key assigned to module.exports itself
  commonJsMembers: Record<string, string | null>; // module.exports property -> local key, or null if present but unresolved
  fns: Record<string, FnFact>;
  axiosInstances: Record<string, string | null>; // local name -> base path (null = dynamic)
  apps: { name: string; line: number }[];
  routers: { name: string; line: number }[];
  mounts: MountFact[];
  routes: RouteFact[];
  unfollowedRoutes: { method: string; path: string; line: number }[];
  rootRenders: string[]; // JSX tags inside `.render(...)` calls, used to find the entry component
}

export function emptyFacts(): FileFacts {
  return {
    formatRevision: FACTS_FORMAT_REVISION,
    imports: [],
    importsAxios: false,
    exports: {},
    commonJsMembers: Object.create(null) as FileFacts['commonJsMembers'],
    fns: {},
    axiosInstances: Object.create(null) as FileFacts['axiosInstances'],
    apps: [],
    routers: [],
    mounts: [],
    routes: [],
    unfollowedRoutes: [],
    rootRenders: [],
  };
}
