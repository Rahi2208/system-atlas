// The recorder hook (M3.2). Loaded with: node --import <file URL of this file> <entry>   (no NODE_OPTIONS, M2-4).
// Plain JavaScript (A-M3-10). It must NEVER break the user's app: any failure here writes one error line to the
// spans file and the app starts without tracing.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { register } from 'node:module';

const FILE = process.env.ATLAS_SPANS_FILE;

// Everything below, even the exporter import, is inside the try: a missing or broken file must not stop the app.
try {
  // 1. the ESM loader hook (import-in-the-middle), BEFORE any instrumentation is created. Resolved from this file.
  // A-M3-21: wrap ONLY the modules our instrumentations patch (the loader's `include` list matches the import specifier,
  // and adds the `node:` form of a builtin itself). Every other ESM module of the app is left alone.
  register('import-in-the-middle/hook.mjs', import.meta.url, {
    data: { include: ['http', 'https', 'express', 'pg', 'undici', 'better-sqlite3'] },
  });

  const { context, trace, propagation, SpanStatusCode } = await import('@opentelemetry/api');
  const { AsyncLocalStorageContextManager } = await import('@opentelemetry/context-async-hooks');
  const { W3CTraceContextPropagator } = await import('@opentelemetry/core');
  const { BasicTracerProvider, SimpleSpanProcessor } = await import('@opentelemetry/sdk-trace-base');
  const { registerInstrumentations } = await import('@opentelemetry/instrumentation');
  const { HttpInstrumentation } = await import('@opentelemetry/instrumentation-http');
  const { ExpressInstrumentation } = await import('@opentelemetry/instrumentation-express');
  const { PgInstrumentation } = await import('@opentelemetry/instrumentation-pg');
  const { UndiciInstrumentation } = await import('@opentelemetry/instrumentation-undici');
  const { SqliteInstrumentation } = await import('./sqlite.mjs');
  const { createExporter } = await import('./exporter.mjs');

  // 2. a context manager (without it there is no parent/child), the provider with a simple processor (one line per
  //    ended span, no batching), and ONLY these instrumentations. No network exporter, no resource detector.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(createExporter(FILE, SpanStatusCode.ERROR))],
  });
  trace.setGlobalTracerProvider(provider);
  // A-M3-22: EXTRACT-ONLY propagation. An incoming `traceparent` is honored (the span joins that trace); `inject` does
  // nothing, so the app's own outgoing requests never get a header added (no CORS preflight, no behavior change).
  const w3c = new W3CTraceContextPropagator();
  propagation.setGlobalPropagator({
    extract: (ctx, carrier, getter) => w3c.extract(ctx, carrier, getter),
    inject: () => {},
    fields: () => [],
  });
  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new HttpInstrumentation(),
      new ExpressInstrumentation(),
      new PgInstrumentation(),
      new UndiciInstrumentation(),
      new SqliteInstrumentation(),
    ],
  });
} catch (err) {
  try {
    const { writeHookError } = await import('./exporter.mjs');
    writeHookError(FILE, err);
  } catch {
    // exporter.mjs itself is missing or broken: write the same marker line by hand (code only, no message)
    try {
      const code = String(err?.code ?? err?.name ?? 'Error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
      if (FILE) mkdirSync(dirname(FILE), { recursive: true });
      if (FILE) appendFileSync(FILE, JSON.stringify({ marker: 'hookError', code }) + '\n');
    } catch {
      /* the app still starts */
    }
  }
}
