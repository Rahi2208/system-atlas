// This page never runs dynamic code, and its CSP has no 'unsafe-eval'. One library still PROBES for it while the schemas are built: zod's object
// parser tries `new Function("")` inside a try/catch to decide whether it may compile a faster parser. The throw is swallowed, but the browser
// still reports the blocked call as a `securitypolicyviolation` event (E153: a full session must raise none). zod's own switch (`jitless`) has to
// be set BEFORE the schemas exist, and the web package has no `zod` of its own to set it on (D-M3: no new dependency; the schema package does not
// export it). So this module is imported FIRST by `main.tsx`: the `Function` constructor refuses at once, zod's probe fails quietly, the
// schemas parse the plain way, and nothing can build code from a string by this route either.
function refuse(): never {
  throw new EvalError('dynamic code is not allowed on this page');
}
Object.defineProperty(refuse, 'prototype', { value: Function.prototype });
Object.defineProperty(globalThis, 'Function', { value: refuse, writable: true, configurable: true });
