/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3a tests-first: rule 5 and the "quality" edge cases in a REAL headless Chromium against the fake API server:
// E112 (hostile strings), rule 6 in the browser (an answer that fails its schema), E113 (1000 findings under 200 ms), E115 (theme + contrast),
// E116 (keyboard, focus, aria-live, reduced motion), E117 (360 px). Same `data-testid` contract as behavior.e2e.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { WEB, newToken } from '../helpers.ts';
import { contrastOf, cleanBuild, consoleProblems, count, finding, findingsResponse, launchBrowser, makeFake, newUiPage, openPanel, session, text, tid, until } from './helpers.ts';
import type { FakeApi } from './helpers.ts';
import { e113BudgetMs } from './e113-budget.ts';

const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const ID = dict('id');
const TOKEN = newToken();
let browser: any;
let fake: FakeApi;
let dist = '';
let setup: Promise<void> | undefined;
// a failed build shows as a RED test in every test (not as skipped ones), so the setup runs from beforeEach, once
beforeEach(async () => {
  setup ??= (async () => {
    ({ fake, dist } = await makeFake(TOKEN));
    browser = await launchBrowser();
  })();
  await setup;
  fake.reset();
  fake.requests.length = 0;
}, 200_000);
afterAll(async () => {
  await browser?.close().catch(() => undefined);
  await fake?.stop();
  await cleanBuild();
});

async function open(o: Parameters<typeof newUiPage>[1] = {}): Promise<{ page: any; context: any; log: any }> {
  const ui = await newUiPage(browser, o);
  await ui.page.goto(`${fake.origin}/#t=${TOKEN}`);
  return ui;
}
const quiet = (log: any, allow: string[] = []): void => {
  expect(consoleProblems(log, allow), 'console errors/warnings (CSP violations too)').toEqual([]);
  expect(log.pageErrors).toEqual([]);
  expect(log.dialogs, 'no alert/confirm/prompt').toEqual([]);
};

// ------------------------------------------------------------------------------------------------ E112
const HOSTILE = {
  img: '<img src=x onerror="window.__pwned=1">',
  script: '</script><script>window.__pwned=1</script>',
  js: 'javascript:window.__pwned=1',
  svg: '"><svg onload=window.__pwned=1>',
  tmpl: '{{constructor.constructor("window.__pwned=1")()}}',
  rtl: '‮evil.js‬',
  zw: 'zero​width​split',
  long: 'W'.repeat(5000),
  unicode: '\u{1F4A5}'.repeat(300),
};
const hostileFinding = (): any =>
  finding(1, {
    file: `${HOSTILE.script.slice(0, 40)}/${HOSTILE.rtl}.js`,
    message: { code: 'rule.noJson204', args: [HOSTILE.img, `${HOSTILE.js}:1`] },
    candidates: [{ id: 'guard-status', message: { code: 'fix.guard204', args: [HOSTILE.svg, HOSTILE.tmpl] }, target: { file: 'client/src/f1.js', line: 1, nodeId: 'client:client/src/f1.js#fn1' } }],
  });

describe('E112 / rule 5: everything from the API is untrusted data', () => {
  it('E112 hostile titles, files, message args, labels, diagnostics and the project name are shown as TEXT: no element injected, no script ran, no dialog, no handler attribute, no javascript: link, the page does not overflow', async () => {
    const f = hostileFinding();
    const body: any = findingsResponse([f, finding(2)], {
      diagnostics: [{ code: HOSTILE.img, severity: 'warn', args: [HOSTILE.script, HOSTILE.long] }],
    });
    body.nodes[f.nodeId] = { title: `${HOSTILE.img}${HOSTILE.long}`, kind: 'client', file: HOSTILE.script };
    body.nodes[f.routeNodeId] = { title: HOSTILE.svg, kind: 'gateway', file: HOSTILE.js };
    body.flows[f.flowId] = { name: `${HOSTILE.tmpl} ${HOSTILE.zw} ${HOSTILE.unicode}` };
    fake.replies['GET /api/findings'] = { status: 200, body };
    fake.replies['GET /api/session'] = { status: 200, body: session({ project: { name: HOSTILE.img.slice(0, 40) } }) };
    const { page, context, log } = await open();
    try {
      await until(async () => (await count(page, 'finding')) === 2, 'the hostile finding renders', 30_000);
      await page.locator('[data-testid=notes-box] summary').click({ timeout: 5000 });
      fake.replies['GET /api/jobs/j-new'] = { status: 200, body: { apiVersion: 1, id: 'j-new', kind: 'record', status: 'failed', step: 'record', startedAt: 1, endedAt: 2, error: { code: 'app.startFailed', args: [HOSTILE.img, 'exit', HOSTILE.script] }, diagnostics: [] } };
      fake.job({ kind: 'record', status: 'failed', step: 'record' });
      await until(async () => (await count(page, 'job-error')) > 0, 'the failed job shows its error', 15_000);
      // text, verbatim
      const title: string = await page.getByTestId('finding-title').first().textContent();
      expect(title).toContain(HOSTILE.img);
      expect(await page.locator('body').innerText()).toContain(HOSTILE.script.slice(0, 20));
      // nothing was injected or executed
      expect(await page.evaluate(() => (window as any).__pwned), 'no hostile script ran').toBeUndefined();
      const scriptsInHtml = (readFileSync(join(dist, 'index.html'), 'utf8').match(/<script\b/gi) ?? []).length;
      expect(await page.evaluate(() => document.scripts.length), 'no script element was added').toBe(scriptsInHtml);
      expect(await page.locator('img[src="x"], svg[onload], [onerror], [onload], iframe, object, embed, base, form').count()).toBe(0);
      const withHandlers = await page.evaluate(() => [...document.querySelectorAll('*')].filter((e) => [...e.attributes].some((a) => /^on/i.test(a.name))).length);
      expect(withHandlers, 'no on... attribute anywhere').toBe(0);
      expect(await page.locator('a[href^="javascript:" i], [src^="javascript:" i]').count()).toBe(0);
      const hrefs: string[] = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') ?? ''));
      for (const h of hrefs) expect(h, 'an href is never built from data').not.toMatch(/img|script|javascript|W{20}/i);
      // layout: the long and RTL strings do not break the page
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, 'no horizontal page scroll').toBeLessThanOrEqual(0);
      quiet(log, ['404 /api/recording']); // the failed record job: the server has no recording to give (a browser console line, not app code)
    } finally {
      await context.close();
    }
  });

  it('E112 the finding TITLE wraps (A-M4.3a-11: no ellipsis, full text visible at 360 px); the `where` line is still cut by CSS; the FULL text is in the `title` attribute (a React prop, not markup)', async () => {
    const f = hostileFinding();
    const body: any = findingsResponse([f]);
    body.nodes[f.nodeId] = { title: HOSTILE.long, kind: 'client', file: 'client/src/f1.js' };
    fake.replies['GET /api/findings'] = { status: 200, body };
    const { page, context } = await open({ viewport: { width: 360, height: 740 } });
    try {
      await until(async () => (await count(page, 'finding')) === 1, 'finding', 30_000);
      for (const id of ['finding-title', 'finding-where']) {
        const el = tid(page, id).first();
        const css = await el.evaluate((e: Element) => {
          const s = getComputedStyle(e);
          return { textOverflow: s.textOverflow, overflow: s.overflowX, whiteSpace: s.whiteSpace, box: e.getBoundingClientRect().width, scroll: e.scrollWidth, client: e.clientWidth, titleAttr: e.getAttribute('title') ?? '' };
        });
        if (id === 'finding-title') {
          // A-M4.3a-11: the title wraps, nothing is cut
          expect(css.whiteSpace, `${id} wraps (not nowrap)`).not.toBe('nowrap');
          expect(css.textOverflow, `${id} no ellipsis`).not.toBe('ellipsis');
          expect(css.scroll, `${id} full text visible (nothing clipped sideways)`).toBeLessThanOrEqual(css.client);
        } else {
          expect(css.textOverflow, `${id} ellipsis`).toBe('ellipsis');
          expect(css.overflow, `${id} overflow hidden`).toBe('hidden');
          expect(css.whiteSpace, `${id} one line`).toBe('nowrap');
        }
        expect(css.box, `${id} fits the 360 px screen`).toBeLessThanOrEqual(360);
        expect(css.titleAttr.length, `${id} has the full text in title=`).toBeGreaterThan(0);
      }
      const titleAttr: string = await tid(page, 'finding-title').first().getAttribute('title');
      const pageScroll = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      expect(pageScroll.sw, 'no horizontal page scroll at 360 px').toBeLessThanOrEqual(pageScroll.cw);
      const shown: string = await tid(page, 'finding-title').first().evaluate((e: Element) => e.textContent ?? '');
      expect(shown, 'the full title text is in the DOM').toContain(f.message.args[0]);
      expect(titleAttr).toContain(f.message.args[0]); // the full hostile text, only as an attribute VALUE
      expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it('E112 hostile text in the project name, a failed job and an error code cannot break out either; an unknown error code in a toast is the code as text', async () => {
    fake.replies['POST /api/jobs'] = { status: 409, body: { error: { code: HOSTILE.img, args: [HOSTILE.script] } } };
    const { page, context, log } = await open();
    try {
      await until(async () => (await count(page, 'finding')) === 1, 'finding', 30_000);
      await openPanel(page, 'work');
      await tid(page, 'job-analyze').click();
      await until(async () => (await page.getByTestId('toast').allInnerTexts()).join('|').includes(HOSTILE.img), 'the unknown code is shown as text', 10_000);
      expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
      expect(await page.locator('img[src="x"], [onerror]').count()).toBe(0);
      quiet(log, ['409 /api/jobs']);
    } finally {
      await context.close();
    }
  });
});

describe('rule 6 in the browser', () => {
  it('E-rule6 an answer that fails its strict schema (an unknown key, a wrong type) is shown as a translated error box `response.invalid`; the page does not crash and nothing of the bad answer is rendered', async () => {
    const bad: any = findingsResponse([finding(1)]);
    bad.findings[0].secretExtra = '<img src=x onerror=window.__pwned=1>';
    fake.replies['GET /api/findings'] = { status: 200, body: bad };
    const { page, context } = await open();
    try {
      await tid(page, 'error-box').first().waitFor({ timeout: 20_000 });
      expect(await tid(page, 'error-box').first().getAttribute('data-code')).toBe('response.invalid');
      expect(await text(page, 'error-box')).toContain(ID['code.response.invalid']);
      expect(await count(page, 'finding')).toBe(0);
      expect(await page.locator('body').innerText()).not.toContain('secretExtra');
      expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
      expect(await tid(page, 'job-analyze').isEnabled()).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('E113: a very long list', () => {
  const budget = e113BudgetMs();
  it.each(['full', 'compact'] as const)(`E113 1000 complete findings (%s) render in under ${budget} ms after the answer arrives (best of 3 loads)`, async (format) => {
    const list = Array.from({ length: 1000 }, (_, i) => finding(i + 1));
    const full = findingsResponse(list);
    if (format === 'compact') {
      const graph = fake.replies['GET /api/graph']!;
      const body = graph.body as { graph: { nodes: unknown[]; flows: unknown[] }; analysisRevision: number };
      body.graph = {
        ...body.graph,
        nodes: Object.entries(full.nodes).map(([id, label], order) => ({ id, ...label, order, tier: label.kind === 'client' ? 0 : 1 })),
        flows: Object.entries(full.flows).map(([id, label]) => ({ id, ...label, kind: 'request', steps: [] })),
      };
      const { apiVersion, diagnostics, findings } = full;
      fake.replies['GET /api/findings'] = { status: 200, body: { apiVersion, diagnostics, findings, graphLabels: true, analysisRevision: body.analysisRevision } };
    } else {
      fake.replies['GET /api/findings'] = { status: 200, body: full };
    }
    const init = `
      (() => {
        window.__done = 0;
        const complete = ['finding', 'finding-source', 'finding-severity', 'finding-confidence', 'evidence', 'candidate'];
        const check = () => {
          if (window.__done) return;
          const now = performance.now();
          if (complete.every((id) => document.querySelectorAll('[data-testid="' + id + '"]').length === 1000)) {
            window.__done = now;
          }
        };
        new MutationObserver(check).observe(document, { subtree: true, childList: true });
      })();`;
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const { page, context } = await open({ init });
      try {
        await page.waitForFunction(() => (window as any).__done > 0, null, { timeout: 30_000 });
        const t = await page.evaluate(() => {
          const entries = performance.getEntriesByType('resource').filter((r) => r.name.endsWith('/api/findings'));
          if (entries.length !== 1) throw new Error('expected exactly one findings response');
          const e = entries[0] as PerformanceResourceTiming;
          if (!(e.responseEnd > 0 && e.responseEnd <= (window as any).__done)) throw new Error('invalid findings response timing');
          return (window as any).__done - e.responseEnd;
        });
        times.push(Math.round(t));
        expect(await count(page, 'finding')).toBe(1000);
      } finally {
        await context.close();
      }
    }
    console.info(`E113 ${format} ms: ${JSON.stringify(times)}`);
    expect(Math.min(...times), `ms from the end of the answer to 1000 complete findings in the DOM: ${JSON.stringify(times)}; budget ${budget} ms`).toBeLessThan(budget);
  }, 120_000);
});

describe('E117: 360 px', () => {
  it('E117 at 360 px wide nothing scrolls sideways, every button and the language/theme controls are fully on screen, the connection bar and the findings are readable', async () => {
    fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse([hostileFinding(), finding(2, { source: 'rec', severity: 'high', confidence: 'high' }), finding(3, { ignored: true })]) };
    const { page, context, log } = await open({ viewport: { width: 360, height: 740 } });
    try {
      await until(async () => (await count(page, 'finding')) === 3, 'findings', 30_000);
      const m = await page.evaluate(() => {
        const vw = window.innerWidth;
        const off = [...document.querySelectorAll('button, select, summary, [data-testid]')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > vw + 0.5 || r.left < -0.5); }).map((e) => e.getAttribute('data-testid') ?? e.tagName);
        return { vw, scrollW: document.documentElement.scrollWidth, bodyScrollW: document.body.scrollWidth, off };
      });
      expect(m.vw).toBe(360);
      expect(m.scrollW, 'page width').toBeLessThanOrEqual(360);
      expect(m.bodyScrollW).toBeLessThanOrEqual(360);
      expect(m.off, 'elements sticking out of the screen').toEqual([]);
      await openPanel(page, 'work');
      for (const id of ['job-analyze', 'job-test', 'job-record', 'lang-select', 'theme-toggle', 'conn-bar']) {
        const box = await tid(page, id).first().boundingBox();
        expect(box, id).not.toBeNull();
        expect(box!.width, id).toBeGreaterThan(20);
        expect(box!.x + box!.width, id).toBeLessThanOrEqual(360.5);
      }
      quiet(log);
    } finally {
      await context.close();
    }
  });
});

describe('E115: light and dark', () => {
  it('E115 the theme follows `prefers-color-scheme` first (data-theme on <html>); the toggle flips it and the choice is remembered; badges pass 4.5:1 contrast in BOTH themes', async () => {
    fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1), finding(2, { source: 'rec', severity: 'high', confidence: 'high' }), finding(3, { severity: 'low', confidence: 'low' })]) };
    for (const scheme of ['light', 'dark'] as const) {
      const { page, context } = await open({ colorScheme: scheme });
      try {
        await until(async () => (await count(page, 'finding')) === 3, 'findings', 30_000);
        expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), `follows ${scheme}`).toBe(scheme);
        const bad: string[] = [];
        for (const id of ['finding-source', 'finding-severity', 'finding-confidence']) {
          const els = tid(page, id);
          const n = await els.count();
          expect(n, id).toBeGreaterThan(0);
          for (let i = 0; i < n; i++) {
            const ratio = await contrastOf(els.nth(i), `${scheme} ${id}#${i}`);
            if (!(ratio >= 4.5)) bad.push(`${scheme} ${id}#${i}: ${ratio.toFixed(2)}`);
          }
        }
        expect(bad, 'badges below 4.5:1').toEqual([]);
        const other = scheme === 'light' ? 'dark' : 'light';
        await tid(page, 'theme-toggle').click();
        await until(async () => (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) === other, 'the toggle flips the theme', 5000);
        const bad2: string[] = [];
        for (const id of ['finding-source', 'finding-severity', 'finding-confidence']) {
          const els = tid(page, id);
          for (let i = 0; i < (await els.count()); i++) {
            const ratio = await contrastOf(els.nth(i), `${other} ${id}#${i}`);
            if (!(ratio >= 4.5)) bad2.push(`${other} ${id}#${i}: ${ratio.toFixed(2)}`);
          }
        }
        expect(bad2, 'badges below 4.5:1 after the toggle').toEqual([]);
        await page.reload();
        await until(async () => (await count(page, 'finding')) === 3, 'findings after reload', 30_000);
        expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'the user\'s choice wins over the system setting after a reload').toBe(other);
        expect(await page.evaluate(() => Object.values(localStorage).join('|')).then((v: string) => v.includes(TOKEN))).toBe(false);
      } finally {
        await context.close();
      }
    }
  });
});

describe('E116: keyboard, focus, live regions, reduced motion', () => {
  it('E116 every control is reachable with Tab in a sensible order, each focus shows a visible indicator, Enter and Space work on the buttons', async () => {
    const { page, context, log } = await open();
    try {
      await until(async () => (await count(page, 'finding')) === 1, 'finding', 30_000);
      await openPanel(page, 'work');
      const stops: { id: string; visible: boolean; focusVisible: boolean }[] = [];
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press('Tab');
        const s = await page.evaluate(() => {
          const e = document.activeElement as HTMLElement | null;
          if (!e || e === document.body) return { id: '', visible: true, focusVisible: true };
          const cs = getComputedStyle(e);
          const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
          const shadow = cs.boxShadow !== 'none';
          return { id: e.getAttribute('data-testid') ?? e.tagName.toLowerCase(), visible: outline || shadow || /^(input|select)$/i.test(e.tagName) && cs.borderStyle !== 'none', focusVisible: e.matches(':focus-visible') };
        });
        stops.push(s);
      }
      const ids = new Set(stops.map((s) => s.id));
      for (const need of ['job-analyze', 'job-test', 'job-record', 'lang-select', 'theme-toggle', 'finding-ignore']) expect(ids.has(need), `Tab reaches ${need} (got ${[...ids].join(', ')})`).toBe(true);
      expect(stops.filter((s) => s.id !== '' && !s.visible).map((s) => s.id), 'a focused control with no visible focus indicator').toEqual([]);
      expect(stops.filter((s) => s.id !== '' && !s.focusVisible).map((s) => s.id)).toEqual([]);
      // Enter on a focused button starts the job; Space on "Bukan bug" sends the ignore
      await tid(page, 'job-analyze').focus();
      await page.keyboard.press('Enter');
      await until(() => fake.count('POST', '/api/jobs') === 1, 'Enter on "Analisis" sends the job', 10_000);
      fake.job({ status: 'done', step: null });
      await until(async () => await tid(page, 'job-analyze').isEnabled(), 'enabled again', 10_000);
      fake.replies['POST /api/ignore'] = { status: 200, body: findingsResponse([finding(1, { ignored: true })]) };
      await tid(page, 'finding-ignore').first().focus();
      await page.keyboard.press('Space');
      await until(() => fake.count('POST', '/api/ignore') === 1, 'Space on "Bukan bug" sends the ignore', 10_000);
      quiet(log);
    } finally {
      await context.close();
    }
  });

  it('E116 buttons are real <button> elements with an accessible name; the select has a label; the findings are a list; progress is a live region', async () => {
    const { page, context } = await open();
    try {
      await until(async () => (await count(page, 'finding')) === 1, 'finding', 30_000);
      for (const id of ['job-analyze', 'job-test', 'job-record', 'finding-ignore', 'theme-toggle']) {
        const el = tid(page, id).first();
        expect(await el.evaluate((e: Element) => e.tagName.toLowerCase()), id).toBe('button');
        const name = (await el.innerText()).trim() || (await el.getAttribute('aria-label')) || '';
        expect(name.length, `${id} has an accessible name`).toBeGreaterThan(0);
      }
      const labelled = await tid(page, 'lang-select').evaluate((e: Element) => (e.getAttribute('aria-label') ?? '') !== '' || !!(e as HTMLSelectElement).labels?.length);
      expect(labelled, 'lang-select has a label').toBe(true);
      expect(await tid(page, 'findings-list').evaluate((e: Element) => e.tagName.toLowerCase() === 'ul' || e.getAttribute('role') === 'list' || e.tagName.toLowerCase() === 'ol')).toBe(true);
      fake.job({ status: 'running', step: 'read' });
      await until(async () => (await count(page, 'job-progress')) > 0, 'progress', 10_000);
      const live = await tid(page, 'job-progress').getAttribute('aria-live');
      expect(live === 'polite' || live === 'assertive' || (await tid(page, 'job-progress').getAttribute('role')) === 'status').toBe(true);
      expect(await page.evaluate(() => document.documentElement.lang)).toBe('id');
      expect(await page.evaluate(() => document.title.length)).toBeGreaterThan(0);
      expect(await page.locator('main, [role=main]').count(), 'a main landmark').toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  });

  it('E116 `prefers-reduced-motion: reduce`: no animation or transition longer than a hair anywhere, and no smooth scrolling', async () => {
    const { page, context } = await open({ reducedMotion: 'reduce' });
    try {
      await until(async () => (await count(page, 'finding')) === 1, 'finding', 30_000);
      fake.job({ status: 'running', step: 'read' });
      await until(async () => (await count(page, 'job-progress')) > 0, 'progress', 10_000);
      const worst = await page.evaluate(() => {
        const secs = (v: string): number => Math.max(0, ...v.split(',').map((x) => (x.trim().endsWith('ms') ? parseFloat(x) / 1000 : parseFloat(x) || 0)));
        let max = 0;
        let who = '';
        for (const e of document.querySelectorAll('*')) {
          const cs = getComputedStyle(e);
          const d = Math.max(secs(cs.animationDuration), secs(cs.transitionDuration));
          if (d > max) {
            max = d;
            who = `${e.tagName}.${(e as HTMLElement).className}`;
          }
        }
        return { max, who, smooth: getComputedStyle(document.documentElement).scrollBehavior };
      });
      expect(worst.max, `the slowest animation/transition is on ${worst.who}`).toBeLessThanOrEqual(0.01);
      expect(worst.smooth).not.toBe('smooth');
    } finally {
      await context.close();
    }
  });
});


it('keeps evidence and candidates as two headed lists without per-section wrappers on each card', async () => {
  fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1)]) };
  const { page, context } = await open();
  try {
    const card = tid(page, 'finding');
    await card.waitFor();
    const lists = card.locator(':scope > h3 + ul');
    expect(await lists.count()).toBe(2);
    expect(await lists.first().locator(':scope > li').count()).toBe(1);
    expect(await lists.last().getByTestId('candidate').count()).toBe(1);
  } finally {
    await context.close();
  }
});

it('uses card attributes for badge colors without duplicating styling attributes on every badge', async () => {
  const list = [
    finding(1, { source: 'rec', severity: 'high' }),
    finding(2, { source: 'code', severity: 'med' }),
    finding(3, { source: 'test', severity: 'low' }),
  ];
  fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse(list) };
  const { page, context } = await open();
  try {
    await until(async () => (await count(page, 'finding')) === 3, 'findings', 30_000);
    const colors = async (id: string) => tid(page, id).evaluateAll((els: Element[]) => els.map((e) => getComputedStyle(e).backgroundColor));
    const source = await colors('finding-source');
    const severity = await colors('finding-severity');
    expect(new Set(source).size).toBe(3);
    expect(new Set(severity).size).toBe(3);
    expect(source.slice(1)).toEqual(severity.slice(1));
    expect(new Set(await colors('finding-confidence')).size).toBe(1);
    expect(await page.locator('.badges > [class], .badges > [data-k]').count()).toBe(0);
  } finally {
    await context.close();
  }
});

it('lays out badges and actions directly on each card without extra containers', async () => {
  fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1, { source: 'rec' })]) };
  const { page, context } = await open();
  try {
    const card = tid(page, 'finding');
    await card.waitFor({ timeout: 30_000 });
    expect(await card.locator(':scope > span').count()).toBe(3);
    expect(await card.locator(':scope > button').count()).toBe(3);
    expect(await card.locator(':scope > span[class], :scope > span[data-k]').count()).toBe(0);
    await page.setViewportSize({ width: 360, height: 800 });
    expect(await card.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth)).toBe(true);
  } finally {
    await context.close();
  }
});

it('keeps long lists complete and lets keyboard focus reveal an offscreen action', async () => {
  const list = Array.from({ length: 1000 }, (_, i) => finding(i + 1));
  fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse(list) };
  const { page, context } = await open();
  try {
    const cards = tid(page, 'finding');
    const last = cards.nth(999);
    await last.waitFor({ state: 'attached', timeout: 30_000 });
    expect(await count(page, 'candidate')).toBe(1000);
    expect(await count(page, 'evidence')).toBe(1000);
    const action = last.getByTestId('finding-ignore');
    await action.focus();
    await page.waitForFunction(() => {
      const el = document.activeElement;
      if (el?.getAttribute('data-testid') !== 'finding-ignore') return false;
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
    }, null, { timeout: 5_000 });
    expect(await last.getByTestId('candidate').isVisible()).toBe(true);
    expect(await cards.first().evaluate((el: Element) => getComputedStyle(el).contentVisibility)).toBe('auto');
  } finally {
    await context.close();
  }
});

it('keeps focus on the next available action after ignore and undo in a long list', async () => {
  const list = Array.from({ length: 40 }, (_, i) => finding(i + 1, { ignored: i === 39 }));
  const moved = list.map((f, i) => i === 30 ? { ...f, ignored: true } : f);
  fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse(list) };
  fake.replies['POST /api/ignore'] = { status: 200, body: findingsResponse(moved) };
  fake.replies['DELETE /api/ignore'] = { status: 200, body: findingsResponse(list) };
  const { page, context } = await open();
  try {
    await tid(page, 'finding-ignore').nth(30).press('Enter');
    await tid(page, 'finding-undo').nth(1).waitFor({ state: 'attached' });
    const focused = (button: any) => button.evaluate((el: Element) => el === document.activeElement);
    expect(await focused(tid(page, 'finding-ignore').nth(30))).toBe(true);
    await tid(page, 'ignored-group').locator('summary').click();
    await tid(page, 'finding-undo').first().press('Enter');
    await tid(page, 'finding-undo').nth(1).waitFor({ state: 'detached' });
    expect(await focused(tid(page, 'finding-undo').first())).toBe(true);
  } finally {
    await context.close();
  }
});

it('targets the clicked row and keeps focus on its neighbor when finding IDs repeat', async () => {
  const list = [finding(1), finding(2, { id: finding(1).id }), finding(3)];
  fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse(list) };
  fake.replies['POST /api/ignore'] = {
    status: 200,
    body: findingsResponse([list[0], { ...list[1], ignored: true }, list[2]]),
  };
  const { page, context } = await open();
  try {
    await tid(page, 'finding-ignore').nth(1).press('Enter');
    await tid(page, 'finding-undo').waitFor({ state: 'attached', timeout: 10_000 });
    const request = fake.requests.find((r) => r.path === '/api/ignore')!;
    expect(JSON.parse(request.body)).toEqual({ rule: list[1].rule, file: list[1].file, line: 2 });
    expect(await tid(page, 'finding-ignore').last().evaluate((el: Element) => el === document.activeElement)).toBe(true);
  } finally {
    await context.close();
  }
});

it('keeps distinct card details and isolated text when a large list changes', async () => {
  const list = Array.from({ length: 40 }, (_, i) => finding(i + 1));
  const changed = list.map((f, i) => i === 0 ? { ...f, ignored: true } : i === 5 ? { ...f, file: 'a\u202eb --trust' } : f);
  fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse(list) };
  fake.replies['POST /api/ignore'] = { status: 200, body: findingsResponse(changed) };
  const { page, context, log } = await open();
  try {
    const card = tid(page, 'finding').filter({ has: tid(page, 'evidence').filter({ hasText: 'fn6()' }) });
    await card.waitFor();
    expect(await card.evaluate((el: Element, id: string) => Array.from(el.attributes).some((a) => a.name.startsWith('data-') && a.value.includes(id)), list[5].id)).toBe(false);
    expect(await card.getByTestId('finding-where').textContent()).toContain('fn6()');
    expect(await card.getByTestId('evidence').textContent()).toContain('fn6()');
    expect(await card.getByTestId('candidate').textContent()).toContain('fn6');
    const heading = card.getByTestId('finding-title');
    const original = await heading.textContent();
    await tid(page, 'lang-select').selectOption('en');
    await until(async () => (await heading.textContent()) !== original, 'localized card title');
    expect(await heading.getAttribute('title')).toBe(await heading.textContent());
    expect(await count(page, 'finding-title')).toBe(40);
    await tid(page, 'finding-ignore').first().press('Enter');
    const where = card.getByTestId('finding-where');
    await where.locator('.bidi-mark').waitFor();
    expect(await where.locator('bdi').getAttribute('aria-hidden')).toBe('true');
    expect(await where.locator('bdi').isVisible()).toBe(false);
    expect(await where.locator('code').textContent()).toBe('--trust');
    expect(await where.getAttribute('title')).toContain('‹U+202E›');
    expect(await count(page, 'finding-title')).toBe(40);
    expect(await count(page, 'candidate')).toBe(40);
    expect(await tid(page, 'finding-ignore').first().evaluate((el: Element) => el === document.activeElement)).toBe(true);
    quiet(log);
  } finally {
    await context.close();
  }
});
