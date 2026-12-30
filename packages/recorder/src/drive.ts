import type { Page } from 'playwright-core';
import { AtlasError } from '@system-atlas/runner';
import type { Redactor } from '@system-atlas/runner';
import type { Diagnostic } from '@system-atlas/schema';
import type { ActionObservation, Observer, RecordedAction } from './observe.ts';

// The click driver (M3.3-3). Scan the page, take the first candidate not done yet, run it, wait until the app is quiet, scan again.
// Limits (guesses A10): 20 actions, 60 s in total, 5 s per action step. It never logs in: a form with a password or file input is skipped.

export const DEFAULT_MAX_ACTIONS = 20;
export const DEFAULT_TOTAL_TIMEOUT_MS = 60_000;
const ACTION_TIMEOUT_MS = 5_000;
const QUIET_MS = 300;
const SETTLE_MS = 300; // A-M3-29: an action stays open at least this long after the click, so a late error lands on it
const QUIET_MAX_MS = 5_000;

interface Candidate {
  key: string;
  kind: 'click' | 'submit' | 'navigate';
  role: string;
  name: string; // the full accessible name (the locator needs it exactly)
  nth: number; // among the visible elements with the same role + name
  formIndex: number; // -1 = not a form
  fills: { i: number; value: string }[]; // i = index in the form's `input, textarea` list
  hasSubmit: boolean;
  skip: 'password' | 'file' | null;
}

// Runs INSIDE the page. Plain JavaScript on purpose (a string, so no build tool can rewrite it). Returns the candidates,
// forms first (so team-chat sends a message before it looks for the delete button, E46), then the rest in DOM order.
const SCAN = `(arg) => {
  const allowed = new Set(arg.allowed);
  const clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el.isConnected) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    return !el.closest('[aria-hidden="true"], [inert]');
  };
  const nameOf = (el) => {
    const al = clean(el.getAttribute('aria-label'));
    if (al) return al;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\\s+/).map((id) => { const n = document.getElementById(id); return n ? clean(n.textContent) : ''; }).filter(Boolean).join(' ');
      if (t) return t;
    }
    if (el.tagName === 'INPUT') {
      const v = clean(el.getAttribute('value'));
      if (v) return v;
      const ty = String(el.type || '').toLowerCase();
      return ty === 'submit' ? 'Submit' : ty === 'reset' ? 'Reset' : '';
    }
    const txt = clean(el.textContent);
    if (txt) return txt;
    const img = el.querySelector('img[alt]');
    if (img && clean(img.getAttribute('alt'))) return clean(img.getAttribute('alt'));
    return clean(el.getAttribute('title'));
  };
  const path = location.pathname;
  const counts = new Map();
  const nthOf = new Map();
  const items = [];
  for (const el of document.querySelectorAll('button, [role=button], input[type=submit], input[type=button], a[href]')) {
    if (!visible(el)) continue;
    if (el.matches(':disabled') || el.closest('[aria-disabled="true"]')) continue; // A-M3-30
    const explicit = clean(el.getAttribute('role')).split(' ')[0];
    const role = explicit || (el.tagName === 'A' ? 'link' : 'button');
    if (role !== 'button' && role !== 'link') continue;
    const name = nameOf(el);
    const ck = role + '\\u0000' + name;
    const nth = counts.get(ck) || 0;
    counts.set(ck, nth + 1);
    nthOf.set(el, nth);
    items.push({ el, role, name, nth });
  }
  const forms = [];
  document.querySelectorAll('form').forEach((form, formIndex) => {
    if (!visible(form)) return;
    const fields = [...form.querySelectorAll('input, textarea')];
    let skip = null;
    if (fields.some((f) => String(f.type || '').toLowerCase() === 'password')) skip = 'password';
    else if (fields.some((f) => String(f.type || '').toLowerCase() === 'file')) skip = 'file';
    const fills = [];
    fields.forEach((f, i) => {
      if (f.disabled || f.readOnly || !visible(f)) return;
      const ty = f.tagName === 'TEXTAREA' ? 'text' : String(f.getAttribute('type') || 'text').toLowerCase();
      const value = ty === 'text' || ty === 'search' ? 'atlas-demo' : ty === 'email' ? 'demo@example.invalid' : ty === 'number' ? '1' : ty === 'url' ? 'http://127.0.0.1/' : ty === 'date' ? '2020-01-01' : null;
      if (value !== null) fills.push({ i, value });
    });
    const submit = form.querySelector('button:not([type]), button[type=submit], input[type=submit]');
    let role = 'form';
    let name = clean(form.getAttribute('aria-label') || form.getAttribute('name'));
    let nth = formIndex;
    if (submit && nthOf.has(submit)) {
      role = 'button';
      name = nameOf(submit);
      nth = nthOf.get(submit);
    }
    forms.push({ key: 'form|' + role + '|' + name + '|' + nth + '|' + path, kind: 'submit', role, name, nth, formIndex, fills, hasSubmit: !!submit, skip });
  });
  const inForm = new Set();
  document.querySelectorAll('form').forEach((form) => {
    const submit = form.querySelector('button:not([type]), button[type=submit], input[type=submit]');
    if (submit) inForm.add(submit);
  });
  const rest = [];
  for (const it of items) {
    if (inForm.has(it.el)) continue;
    let kind = 'click';
    if (it.el.tagName === 'A' && it.role === 'link') {
      let u;
      try { u = new URL(it.el.href); } catch (e) { continue; }
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !allowed.has(u.origin)) continue;
      const target = clean(it.el.getAttribute('target'));
      if ((target && target !== '_self') || it.el.hasAttribute('download')) continue;
      kind = 'navigate';
    }
    rest.push({ key: it.role + '|' + it.name + '|' + it.nth + '|' + path, kind, role: it.role, name: it.name, nth: it.nth, formIndex: -1, fills: [], hasSubmit: false, skip: null });
  }
  return forms.concat(rest);
}`;

export interface DriveOpts {
  page: Page;
  observer: Observer;
  allowedOrigins: string[]; // 'http://127.0.0.1:<port>' for every run.json port
  redact: Redactor;
  maxActions?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
}
export interface DriveResult {
  observations: ActionObservation[];
  diagnostics: Diagnostic[];
  truncated: boolean;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** Control characters out, whitespace folded, redacted, max 80. */
export function cleanLabel(text: string, redact: Redactor): string {
  return redact(text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim(), 80);
}

const q = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

function selectorOf(c: Candidate, label: string): string {
  if (c.role === 'form') return `form >> nth=${c.nth}`;
  return label === '' ? `role=${c.role} >> nth=${c.nth}` : `role=${c.role}[name="${q(label)}"] >> nth=${c.nth}`;
}

async function scan(page: Page, allowedOrigins: string[]): Promise<Candidate[]> {
  return (await page.evaluate(`(${SCAN})(${JSON.stringify({ allowed: allowedOrigins })})`)) as Candidate[];
}

export async function drive(o: DriveOpts): Promise<DriveResult> {
  const maxActions = o.maxActions ?? DEFAULT_MAX_ACTIONS;
  const total = o.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const until = Date.now() + total;
  const observations: ActionObservation[] = [];
  const diagnostics: Diagnostic[] = [];
  const done = new Set<string>();
  let truncated = false;
  let n = 0;

  for (;;) {
    if (o.signal?.aborted) throw new AtlasError('aborted');
    let cands: Candidate[];
    try {
      cands = await scan(o.page, o.allowedOrigins);
    } catch {
      break; // the page is gone or in the middle of a navigation that never ends: stop here with what we have
    }
    const next = cands.find((c) => !done.has(c.key));
    if (next === undefined) break;
    if (next.skip !== null) {
      done.add(next.key);
      diagnostics.push({ code: 'action.skipped', severity: 'info', args: [next.skip] });
      continue;
    }
    if (n >= maxActions) {
      truncated = true;
      diagnostics.push({ code: 'limit.hit', severity: 'warn', args: ['actions', maxActions] });
      break;
    }
    if (Date.now() >= until) {
      truncated = true;
      diagnostics.push({ code: 'limit.hit', severity: 'warn', args: ['totalTimeout', total] });
      break;
    }
    done.add(next.key);
    n++;
    const label = cleanLabel(next.name === '' ? next.role : next.name, o.redact);
    const action: RecordedAction = { id: `a${n}`, kind: next.kind, label, selector: selectorOf(next, label) };
    o.observer.begin(action);
    let failure: 'timeout' | 'error' | undefined;
    try {
      const timeout = Math.max(1, Math.min(ACTION_TIMEOUT_MS, until - Date.now()));
      if (next.kind === 'submit') {
        const form = o.page.locator('form').nth(next.formIndex);
        for (const f of next.fills) await form.locator('input, textarea').nth(f.i).fill(f.value, { timeout });
        if (next.hasSubmit) await form.locator('button:not([type]), button[type=submit], input[type=submit]').first().click({ timeout });
        else await form.evaluate('(f) => f.requestSubmit()', undefined, { timeout });
      } else {
        const loc = o.page.getByRole(next.role as 'button' | 'link', next.name === '' ? {} : { name: next.name, exact: true }).nth(next.nth);
        await loc.click({ timeout });
      }
    } catch (e) {
      failure = (e as Error).name === 'TimeoutError' ? 'timeout' : 'error';
    }
    if (failure !== undefined) {
      diagnostics.push({ code: 'action.failed', severity: 'warn', args: [action.id, failure] });
    } else {
      await new Promise((ok) => setTimeout(ok, SETTLE_MS));
      if (!(await o.observer.quiet(QUIET_MS, QUIET_MAX_MS))) diagnostics.push({ code: 'action.failed', severity: 'warn', args: [action.id, 'quiet'] });
    }
    const obs = o.observer.end();
    if (obs !== undefined) observations.push(obs);
  }
  return { observations, diagnostics, truncated };
}
