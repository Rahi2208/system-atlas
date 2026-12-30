// Our own better-sqlite3 patch (M3-2): makes OTel spans, because no maintained instrumentation exists. Plain JavaScript (A-M3-10).
// Only the SQL TEXT is read, cut to its shape. Parameter values passed to run/get/all are never touched.
import { InstrumentationBase, InstrumentationNodeModuleDefinition } from '@opentelemetry/instrumentation';
import { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
import { shape } from './exporter.mjs';

export class SqliteInstrumentation extends InstrumentationBase {
  constructor() {
    super('atlas-better-sqlite3', '0.0.1', {});
  }

  init() {
    return [
      new InstrumentationNodeModuleDefinition(
        'better-sqlite3',
        ['*'],
        (exp) => {
          this._patch(exp);
          return exp;
        },
        () => {},
      ),
    ];
  }

  _patch(exp) {
    // CJS: exp is the Database class. ESM import: exp is the namespace and the class is exp.default.
    const Database = typeof exp === 'function' ? exp : exp?.default;
    if (typeof Database !== 'function' || Database.prototype.__atlasPatched) return;
    const tracer = () => this.tracer;
    const sqlOf = new WeakMap(); // Statement -> SQL text
    const traced = (op, sql, fn, thisArg, args) => {
      // A-M3-23: shape() and startSpan() are inside a try: if tracing fails, the query still runs untraced
      let span;
      try {
        span = tracer().startSpan(`sqlite ${op}`, {
          kind: SpanKind.CLIENT,
          attributes: { 'db.system': 'sqlite', 'db.statement': shape(sql) },
        });
      } catch {
        return fn.apply(thisArg, args);
      }
      try {
        const r = context.with(trace.setSpan(context.active(), span), () => fn.apply(thisArg, args));
        span.end();
        return r;
      } catch (e) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        throw e;
      }
    };
    const origExec = Database.prototype.exec;
    if (typeof origExec === 'function') {
      Database.prototype.exec = function (sql, ...rest) {
        return traced('exec', sql, origExec, this, [sql, ...rest]);
      };
    }
    const origPrepare = Database.prototype.prepare;
    let stmtPatched = false;
    Database.prototype.prepare = function (sql, ...rest) {
      const stmt = origPrepare.call(this, sql, ...rest);
      try {
        sqlOf.set(stmt, sql);
      } catch {
        /* no SQL text for this statement: its spans get an empty statement */
      }
      if (!stmtPatched) {
        // Statement is not exported: its prototype comes from the first prepare() result
        stmtPatched = true;
        const proto = Object.getPrototypeOf(stmt);
        for (const m of ['run', 'get', 'all', 'iterate']) {
          const orig = proto[m];
          if (typeof orig !== 'function') continue;
          proto[m] = function (...args) {
            return traced(m, sqlOf.get(this) ?? '', orig, this, args);
          };
        }
      }
      return stmt;
    };
    Database.prototype.__atlasPatched = true;
  }
}
