/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3c u21 (spec 5.1, cases C1-C6, C12-C14): the work area with the full map, the Work panel (left), the Results panel (right, tabs) and
// the edge tabs, in a REAL headless Chromium against the fake API server. 1280 / 1279 / 360 px, light and dark, keyboard.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB, runningJob } from '../helpers.ts';
import { attempt, fixesResponse, recFinding } from '../fix-helpers.ts';
import { consoleProblems, contrastOf, openPanel, openResultTab } from './helpers.ts';
import { clickMapControl, openMapTools, DEL, DEL_FLOW, DEL_ROUTE, finding, findingsResponse, rig, session, tid, until } from './maphelpers.ts';

const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const D = { id: dict('id'), en: dict('en'), es: dict('es') } as const;
const R = rig();

const REC = recFinding(finding, { nodeId: DEL, routeNodeId: DEL_ROUTE, flowId: DEL_FLOW, file: 'client/src/api.js', line: 18 });
const CODE = finding(2, { source: 'code', nodeId: 'client:client/src/api.js#sendMessage', file: 'client/src/api.js', line: 6 });
function seed(o: { fixes?: any[]; running?: any; trust?: boolean } = {}): void {
  const f = R.fake();
  f.replies['GET /api/findings'] = { status: 200, body: findingsResponse([REC, CODE], { analysisRevision: 1 }) };
  f.replies['GET /api/fixes'] = { status: 200, body: fixesResponse(o.fixes ?? []) };
  f.replies['GET /api/session'] = { status: 200, body: session({ trust: { granted: o.trust ?? true }, jobs: { running: o.running ?? null } }) };
  f.replies['POST /api/fix'] = { status: 202, body: { apiVersion: 1, jobId: 'j-fix' } };
  f.replies['GET /api/jobs/j-fix'] = { status: 200, body: { apiVersion: 1, id: 'j-fix', kind: 'fix', status: 'running', step: 'copy', startedAt: 1, diagnostics: [] } };
}
/** the page counts the GET /api/fixes answers whose body it has finished reading (`window.__fixesRead`): `open()` needs to know when the page has the list that was there at load */
const COUNT_FIXES_READ = `(() => {
  window.__fixesRead = 0;
  const f = window.fetch.bind(window);
  window.fetch = async (...a) => {
    const r = await f(...a);
    if (String(a[0]).includes('/api/fixes')) r.clone().text().then(() => { window.__fixesRead++; }, () => undefined);
    return r;
  };
})();`;
async function open(o: Parameters<typeof R.open>[0] = {}): Promise<{ page: any; context: any; log: any }> {
  const streams = R.fake().count('GET', '/api/events'); // the requests are counted per test, a stream of an earlier test that closes late cannot confuse it
  const ui = await R.open({ ...o, init: `${COUNT_FIXES_READ}\n${o.init ?? ''}`, wait: true });
  await until(async () => (await tid(ui.page, 'map-node').count()) > 0, 'the map has nodes', 30_000);
  await until(async () => R.fake().count('GET', '/api/events') > streams, 'the page listens to the job events (a job event sent earlier would be lost)');
  // 5.1b (1): the basis of "seen" is the answer to the load request (GET /api/fixes asked at load); all of it counts as seen at load (r9/r10: the store picks it by the request,
  // not by the order of the answers). Here, waiting until the page has read the first answer and handled it (the same turn of the event loop after the body is read) is only
  // browser-setup synchronisation, so that a job event of the test cannot arrive before the basis exists. It is not a contract about the order of responses; that is tested in the store.
  await until(async () => (await ui.page.evaluate(() => (window as any).__fixesRead)) >= 1, 'the page has read the first list of fixes');
  await ui.page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
  return ui;
}
const quiet = (log: any): void => {
  expect(consoleProblems(log)).toEqual([]);
  expect(log.pageErrors).toEqual([]);
  expect(log.dialogs).toEqual([]);
  // no CSP violation (the page counts them)
};
const csp = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__csp);
const isOpen = async (page: any, which: 'work' | 'result'): Promise<boolean> => (await tid(page, `panel-${which}`).getAttribute('data-open')) === 'true';
const activeId = (page: any): Promise<string | null> =>
  page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    return a?.getAttribute('data-testid') ?? a?.id ?? a?.tagName ?? null;
  });


/** the WCAG ratio between a colour property of an element (outline / border) and the background that really lies under it (translucent layers composed, up to the first opaque one) */
const edgeContrast = (el: any, prop: 'outlineColor' | 'borderLeftColor' | 'backgroundColor'): Promise<number> =>
  el.evaluate((e: HTMLElement, p: string) => {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const g = c.getContext('2d', { willReadFrequently: true })!;
    const rgba = (v: string): [number, number, number, number] => {
      g.clearRect(0, 0, 1, 1);
      g.fillStyle = '#000';
      g.fillStyle = v;
      g.fillRect(0, 0, 1, 1);
      const d = g.getImageData(0, 0, 1, 1).data;
      return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
    };
    const over = (top: number[], bot: number[]): [number, number, number] => [0, 1, 2].map((i) => top[i]! * top[3]! + bot[i]! * (1 - top[3]!)) as [number, number, number];
    const layers: [number, number, number, number][] = [];
    for (let n: HTMLElement | null = p === 'backgroundColor' ? e.parentElement : e; n !== null; n = n.parentElement) { // a filled mark (the dot): what lies under it starts at its parent
      const b = rgba(getComputedStyle(n).backgroundColor);
      if (b[3] > 0) layers.push(b);
      if (b[3] >= 0.999) break;
    }
    let bg: [number, number, number] = [255, 255, 255];
    for (const l of layers.reverse()) bg = over(l, [...bg, 1]);
    const fg = rgba((getComputedStyle(e) as any)[p]);
    const mixed = over(fg, [...bg, 1]);
    const lum = (rgb: number[]): number => {
      const [r, gg, b] = rgb.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
      return 0.2126 * r + 0.7152 * gg + 0.0722 * b;
    };
    const a = lum(mixed);
    const b2 = lum(bg);
    const ratio = (Math.max(a, b2) + 0.05) / (Math.min(a, b2) + 0.05);
    if (!Number.isFinite(ratio) || ratio < 1 || ratio > 21.0001) throw new Error(`not a real ratio: ${ratio}`);
    return ratio;
  }, prop);

describe('AC1 / C3: the default at load (A-2)', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`1280 px (${scheme}): the map fills the work area, Results is open on Temuan, Work is closed, the page does not scroll`, async () => {
      seed();
      const { page, context, log } = await open({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
      try {
        expect(await isOpen(page, 'result')).toBe(true);
        expect(await isOpen(page, 'work')).toBe(false);
        expect(await tid(page, 'result-tab-findings').getAttribute('aria-selected')).toBe('true');
        expect(await tid(page, 'result-tabpanel-findings').isVisible()).toBe(true);
        expect(await tid(page, 'edge-result').getAttribute('aria-expanded')).toBe('true');
        expect(await tid(page, 'edge-work').getAttribute('aria-expanded')).toBe('false');
        const m = await page.evaluate(() => {
          const r = (id: string): DOMRect => (document.querySelector(`[data-testid=${id}]`) as HTMLElement).getBoundingClientRect();
          return { stage: r('map-stage'), panel: r('panel-result'), top: (document.querySelector('.top') as HTMLElement).getBoundingClientRect(), doc: document.documentElement.scrollHeight, inner: innerHeight, docW: document.documentElement.scrollWidth, innerW: innerWidth };
        });
        expect(m.doc, 'the page does not scroll').toBeLessThanOrEqual(m.inner);
        expect(m.docW).toBeLessThanOrEqual(m.innerW);
        expect(Math.round(m.stage.width)).toBe(1280);
        expect(m.stage.bottom).toBeGreaterThanOrEqual(m.inner - 1);
        expect(m.stage.height).toBeGreaterThan(500);
        expect(Math.round(m.panel.width)).toBe(440);
        expect(m.panel.bottom).toBeGreaterThanOrEqual(m.inner - 1);
        expect(m.panel.top).toBeGreaterThanOrEqual(m.top.bottom - 1);
        expect(Math.abs(m.panel.height - m.stage.height)).toBeLessThan(m.stage.top - m.panel.top + 80); // the panel is as tall as the work area
        // O-1: the first fit already leaves the nodes out from under the open panel
        const nodes = await page.evaluate(() => [...document.querySelectorAll('[data-testid=map-node]')].map((n) => n.getBoundingClientRect().right));
        expect(nodes.length, 'precondition: the 11 nodes of the fixture are drawn (an empty list would make Math.max() pass)').toBe(11);
        expect(Math.max(...nodes), 'no node is under the Results panel after the first fit').toBeLessThanOrEqual(m.panel.left + 1);
        quiet(log);
        expect(await csp(page)).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }
  for (const width of [1279, 360]) {
    it(`${width} px: both panels are closed, both edge tabs are there (>= 40 x 40), click and brackets open panels and the report`, async () => {
      seed();
      const { page, context, log } = await open({ viewport: { width, height: width === 360 ? 740 : 800 } });
      try {
        expect(await isOpen(page, 'result')).toBe(false);
        expect(await isOpen(page, 'work')).toBe(false);
        for (const which of ['work', 'result'] as const) {
          const tab = tid(page, `edge-${which}`);
          expect(await tab.isVisible()).toBe(true);
          const b = await tab.boundingBox();
          expect(b!.width).toBeGreaterThanOrEqual(40);
          expect(b!.height).toBeGreaterThanOrEqual(40);
          expect(await tab.getAttribute('aria-controls')).toBe(`panel-${which}`);
          expect(await tab.getAttribute('aria-expanded')).toBe('false');
        }
        // click
        await tid(page, 'edge-work').click();
        await tid(page, 'panel-work').waitFor({ state: 'visible' });
        expect(await tid(page, 'edge-work').getAttribute('aria-expanded')).toBe('true');
        await tid(page, 'panel-work-back').click();
        await until(async () => !(await isOpen(page, 'work')), 'work closed by "<- Peta"');
        // keys: [ and ] from the map
        await tid(page, 'map-stage').focus();
        await page.keyboard.press(']');
        await tid(page, 'panel-result').waitFor({ state: 'visible' });
        await tid(page, 'report-open').waitFor();
        await page.keyboard.press(']');
        await tid(page, 'report-title').waitFor();
        await page.keyboard.press('[');
        await tid(page, 'panel-result-back').click();
        await until(async () => !(await isOpen(page, 'result')), 'result closed by its back button');
        await page.keyboard.press('[');
        await tid(page, 'panel-work').waitFor({ state: 'visible' });
        await page.keyboard.press('[');
        await until(async () => !(await isOpen(page, 'work')), 'work closed by [');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        quiet(log);
        expect(await csp(page)).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }
  it('a size change after load never opens or closes a panel', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      expect(await isOpen(page, 'result')).toBe(true);
      await page.setViewportSize({ width: 900, height: 800 });
      await new Promise((r) => setTimeout(r, 300));
      expect(await isOpen(page, 'result')).toBe(true);
      await page.setViewportSize({ width: 1400, height: 800 });
      await tid(page, 'edge-result').click();
      await until(async () => !(await isOpen(page, 'result')), 'closed by the tab');
      await page.setViewportSize({ width: 1300, height: 800 });
      await new Promise((r) => setTimeout(r, 300));
      expect(await isOpen(page, 'result')).toBe(false);
    } finally {
      await context.close();
    }
  });
});

describe('C1: a closed panel cannot be reached', () => {
  it('hidden + inert, still in the DOM; Tab goes over it; its buttons are not in the accessibility tree', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1279, height: 800 } });
    try {
      for (const which of ['work', 'result'] as const) {
        const p = tid(page, `panel-${which}`);
        expect(await p.count()).toBe(1);
        expect(await p.evaluate((e: HTMLElement) => ({ hidden: e.hidden, inert: e.inert, display: getComputedStyle(e).display }))).toEqual({ hidden: true, inert: true, display: 'none' });
      }
      // the job buttons are in the DOM (old test ids stay) but not exposed
      expect(await tid(page, 'job-analyze').count()).toBe(1);
      expect(await page.getByRole('button', { name: D.id['ui.job.analyze']! }).count()).toBe(0);
      expect(await page.getByRole('tablist').count()).toBe(0);
      const seen = new Set<string>();
      for (let i = 0; i < 45; i++) {
        await page.keyboard.press('Tab');
        const where = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.closest('aside')?.id ?? '');
        seen.add(where);
      }
      expect([...seen]).toEqual(['']);
      // after opening, the same tab stop is reachable
      await openPanel(page, 'work');
      expect(await page.getByRole('button', { name: D.id['ui.job.analyze']! }).count()).toBe(1);
    } finally {
      await context.close();
    }
  });
  it('the order of the tab stops: top bar, Work tab, map, Results tab, then the open panel', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const order: string[] = [];
      for (let i = 0; i < 60; i++) {
        await page.keyboard.press('Tab');
        order.push(await page.evaluate(() => {
          const a = document.activeElement as HTMLElement | null;
          if (a === null) return '';
          if (a.closest('.top')) return 'top';
          if (a.closest('aside')) return 'panel';
          if (a.closest('[data-testid=map]')) return 'map';
          return a.getAttribute('data-testid') ?? a.tagName;
        }));
      }
      const first = (s: string): number => order.indexOf(s);
      expect(first('top')).toBeGreaterThanOrEqual(0);
      expect(first('edge-work')).toBeGreaterThan(first('top'));
      expect(first('map')).toBeGreaterThan(first('edge-work'));
      expect(first('edge-result')).toBeGreaterThan(first('map'));
      expect(first('panel')).toBeGreaterThan(first('edge-result'));
    } finally {
      await context.close();
    }
  });
});

describe('C2: [ and ] are ignored while typing and while the Apply dialog is open', () => {
  it('in an input, a textarea, a contenteditable and a select: nothing opens', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1279, height: 800 } });
    try {
      await page.evaluate(() => {
        const mk = (tag: string, id: string, attrs: Record<string, string> = {}): void => {
          const e = document.createElement(tag);
          e.id = id;
          for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
          if (tag === 'div') e.textContent = 'x';
          document.body.append(e);
        };
        mk('input', 'x-in');
        mk('textarea', 'x-ta');
        mk('div', 'x-ce', { contenteditable: 'true', tabindex: '0' });
      });
      for (const sel of ['#x-in', '#x-ta', '#x-ce', '[data-testid=lang-select]']) {
        await page.locator(sel).focus();
        await page.keyboard.press('[');
        await page.keyboard.press(']');
        expect(await isOpen(page, 'work'), sel).toBe(false);
        expect(await isOpen(page, 'result'), sel).toBe(false);
      }
      // and with a modifier: no
      await tid(page, 'map-stage').focus();
      await page.keyboard.press('Control+[');
      expect(await isOpen(page, 'work')).toBe(false);
    } finally {
      await context.close();
    }
  });
  it('with the Apply dialog open: [ ] Escape change no panel; Escape closes the dialog only', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').click();
      await tid(page, 'apply-dialog').waitFor();
      // the dialog is NOT inside the panel
      expect(await page.evaluate(() => document.querySelector('[data-testid=apply-dialog]')!.closest('aside') === null)).toBe(true);
      await page.keyboard.press('[');
      await page.keyboard.press(']');
      expect(await isOpen(page, 'work')).toBe(false);
      expect(await isOpen(page, 'result')).toBe(true);
      await page.keyboard.press('Escape');
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'the dialog closed');
      expect(await isOpen(page, 'result')).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('Escape and the focus', () => {
  it('Escape in a panel closes it and the focus goes back to its edge tab; Escape elsewhere does nothing to panels', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1279, height: 800 } });
    try {
      await tid(page, 'edge-work').click();
      await tid(page, 'panel-work').waitFor({ state: 'visible' });
      await tid(page, 'job-test').focus();
      await page.keyboard.press('Escape');
      await until(async () => !(await isOpen(page, 'work')), 'closed by Escape');
      expect(await activeId(page)).toBe('edge-work');
      await tid(page, 'map-stage').focus();
      await tid(page, 'edge-result').click();
      await tid(page, 'panel-result').waitFor({ state: 'visible' });
      await tid(page, 'map-stage').focus();
      await page.keyboard.press('Escape');
      expect(await isOpen(page, 'result')).toBe(true); // the focus was not in the panel
      await tid(page, 'result-tab-findings').focus();
      await page.keyboard.press('Escape');
      await until(async () => !(await isOpen(page, 'result')), 'closed by Escape');
      expect(await activeId(page)).toBe('edge-result');
    } finally {
      await context.close();
    }
  });
  it('[ with the focus inside the Work panel closes it and the focus goes to the tab, never to <body>', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      await openPanel(page, 'work');
      await tid(page, 'job-record').focus();
      await page.keyboard.press('[');
      await until(async () => !(await isOpen(page, 'work')), 'closed');
      expect(await activeId(page)).toBe('edge-work');
    } finally {
      await context.close();
    }
  });
});

describe('C4: 360 px, a panel covers the whole map', () => {
  it('Results covers the map edge to edge, no sideways scroll, "<- Peta" closes it and the focus is on the Results tab', async () => {
    seed();
    const { page, context, log } = await open({ viewport: { width: 360, height: 740 } });
    try {
      await tid(page, 'edge-result').click();
      const panel = tid(page, 'panel-result');
      await panel.waitFor({ state: 'visible' });
      await until(() => panel.evaluate((el: HTMLElement) => getComputedStyle(el).transform === 'none'), 'the Results panel finished sliding in');
      const g = await page.evaluate(() => {
        const r = (id: string): DOMRect => (document.querySelector(`[data-testid=${id}]`) as HTMLElement).getBoundingClientRect();
        return { panel: r('panel-result'), stage: r('map-stage'), sw: document.documentElement.scrollWidth, iw: innerWidth, body: document.body.scrollWidth };
      });
      expect(Math.round(g.panel.left)).toBe(0);
      expect(Math.round(g.panel.width)).toBe(360);
      expect(g.panel.top).toBeLessThanOrEqual(g.stage.top + 1);
      expect(g.panel.bottom).toBeGreaterThanOrEqual(g.stage.bottom - 1);
      expect(g.sw).toBeLessThanOrEqual(g.iw);
      expect(g.body).toBeLessThanOrEqual(g.iw);
      // its own edge tab is out of the way, and the focus is inside the panel (not lost)
      expect(await tid(page, 'edge-result').isVisible()).toBe(false);
      expect(await activeId(page)).toBe('panel-result-back');
      expect(await tid(page, 'edge-work').isVisible()).toBe(false); // the other edge tab does not float over the covering panel either
      await tid(page, 'panel-result-back').click();
      await until(async () => !(await isOpen(page, 'result')), 'closed');
      expect(await activeId(page)).toBe('edge-result');
      expect(await tid(page, 'edge-result').isVisible()).toBe(true);
      expect(await tid(page, 'edge-work').isVisible()).toBe(true);
      // opening Work on top closes Results (they would hide each other): by the keys, which reach both
      await page.keyboard.press(']');
      await tid(page, 'panel-result').waitFor({ state: 'visible' });
      await page.keyboard.press('[');
      await until(async () => (await isOpen(page, 'work')) && !(await isOpen(page, 'result')), 'only one panel at a time on a phone');
      quiet(log);
      expect(await csp(page)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('"lihat di peta" on a finding closes the panel so the map shows the node, and the node has the focus', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 360, height: 740 } });
    try {
      await openResultTab(page, 'findings');
      await tid(page, 'finding-on-map').first().click();
      await until(async () => !(await isOpen(page, 'result')), 'panel closed');
      expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('data-testid'))).toBe('map-node');
    } finally {
      await context.close();
    }
  });
});

describe('the Results tabs (roving tabindex, arrows)', () => {
  it('Temuan and Test exist from the start (Perubahan does not); arrows, Home and End move and select; only the selected tab is in the Tab order', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      expect(await tid(page, 'result-tabs').getAttribute('role')).toBe('tablist');
      expect(await tid(page, 'result-tab-changes').count()).toBe(0);
      const tabs = ['findings', 'tests'] as const;
      const state = async (): Promise<string[]> => Promise.all(tabs.map(async (k) => `${await tid(page, `result-tab-${k}`).getAttribute('aria-selected')}/${await tid(page, `result-tab-${k}`).getAttribute('tabindex')}`));
      expect(await state()).toEqual(['true/0', 'false/-1']);
      await tid(page, 'result-tab-findings').focus();
      await page.keyboard.press('ArrowRight');
      expect(await state()).toEqual(['false/-1', 'true/0']);
      expect(await activeId(page)).toBe('result-tab-tests');
      expect(await tid(page, 'result-tabpanel-tests').isVisible()).toBe(true);
      expect(await tid(page, 'result-tabpanel-findings').isVisible()).toBe(false);
      await page.keyboard.press('ArrowRight'); // wraps
      expect(await state()).toEqual(['true/0', 'false/-1']);
      await page.keyboard.press('ArrowLeft');
      expect(await state()).toEqual(['false/-1', 'true/0']);
      await page.keyboard.press('Home');
      expect(await state()).toEqual(['true/0', 'false/-1']);
      await page.keyboard.press('End');
      expect(await state()).toEqual(['false/-1', 'true/0']);
      // aria wiring
      const wired = await page.evaluate(() => [...document.querySelectorAll('[role=tab]')].every((t) => { const p = document.getElementById(t.getAttribute('aria-controls')!); return p?.getAttribute('role') === 'tabpanel' && p.getAttribute('aria-labelledby') === t.id; }));
      expect(wired).toBe(true);
      // the badge of Temuan counts the active findings
      expect(((await tid(page, 'result-tab-findings-count').textContent()) ?? '').trim()).toBe('2');
    } finally {
      await context.close();
    }
  });
  it('AC5: the Test tab shows a final empty state from the dictionary (not "segera") with a button that opens the Work panel', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      await openResultTab(page, 'tests');
      const box = tid(page, 'tests-empty');
      const shown = ((await box.textContent()) ?? '').replace(/\s+/g, ' ');
      expect(shown).toContain(D.id['ui.tests.empty.title']!);
      expect(shown).toContain(D.id['ui.tests.empty.body']!);
      expect(shown.toLowerCase()).not.toContain('segera');
      await tid(page, 'tests-open-work').click();
      await tid(page, 'panel-work').waitFor({ state: 'visible' });
    } finally {
      await context.close();
    }
  });
});

describe('C5: a job runs while Work is closed', () => {
  it('the Work tab shows the busy mark and the step is announced by exactly one live region, before and after the panel opens', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      expect(await tid(page, 'edge-work').getAttribute('data-busy')).toBeNull();
      R.fake().job({ status: 'running', step: 'read' });
      await until(async () => (await tid(page, 'edge-work').getAttribute('data-busy')) === 'true', 'the busy mark');
      expect((await tid(page, 'edge-work').textContent()) ?? '').toContain(D.id['ui.panel.busy']!);
      const live = (): Promise<{ n: number; ids: string[] }> =>
        page.evaluate((needle: string) => {
          const hiddenUp = (e: Element): boolean => { for (let n: Element | null = e; n; n = n.parentElement) if ((n as HTMLElement).hidden || (n as HTMLElement).inert) return true; return false; };
          const regions = [...document.querySelectorAll('[role=status],[aria-live]')].filter((e) => (e.getAttribute('aria-live') ?? 'polite') !== 'off' && !hiddenUp(e) && (e.textContent ?? '').includes(needle));
          return { n: regions.length, ids: regions.map((e) => e.getAttribute('data-testid') ?? '') };
        }, D.id['step.read']!);
      await until(async () => (await live()).n === 1, 'one live region with the step');
      expect((await live()).ids).toEqual(['job-live']);
      // the step changes: still one
      R.fake().job({ status: 'running', step: 'tests' });
      await until(async () => (await tid(page, 'job-live').textContent())?.includes(D.id['step.tests']!) === true, 'the next step is announced');
      // open Work: the panel's own line takes over, the outside one goes quiet; still exactly one
      await openPanel(page, 'work');
      const after = await page.evaluate((needle: string) => {
        const hiddenUp = (e: Element): boolean => { for (let n: Element | null = e; n; n = n.parentElement) if ((n as HTMLElement).hidden || (n as HTMLElement).inert) return true; return false; };
        return [...document.querySelectorAll('[role=status],[aria-live]')].filter((e) => (e.getAttribute('aria-live') ?? 'polite') !== 'off' && !hiddenUp(e) && (e.textContent ?? '').includes(needle)).map((e) => e.getAttribute('data-testid'));
      }, D.id['step.tests']!);
      expect(after).toEqual(['job-progress']);
      expect(await tid(page, 'job-live').getAttribute('aria-live')).toBe('off');
      expect(((await tid(page, 'job-live').textContent()) ?? '').trim()).toBe('');
      // close again: back to the outside region
      await tid(page, 'edge-work').click();
      await until(async () => (await tid(page, 'job-live').getAttribute('aria-live')) === 'polite', 'the outside region is live again');
      expect(await tid(page, 'job-progress').getAttribute('aria-live')).toBe('off');
      R.fake().job({ status: 'done', step: 'link' });
      await until(async () => (await tid(page, 'edge-work').getAttribute('data-busy')) === null, 'busy mark gone');
    } finally {
      await context.close();
    }
  });
  it('a job already running at load (adopted from the session) also marks the tab', async () => {
    seed({ running: runningJob({ id: 'j9', kind: 'record', step: 'record' }) });
    const { page, context } = await open({ viewport: { width: 1279, height: 800 } });
    try {
      await until(async () => (await tid(page, 'edge-work').getAttribute('data-busy')) === 'true', 'busy mark from the session');
    } finally {
      await context.close();
    }
  });
});

/** where things are: which panels are open, which result tab is selected, who has the focus (5.1b: a new attempt must change none of it) */
const snap = async (page: any): Promise<{ work: boolean; result: boolean; tab: string | null; focus: string | null }> => {
  const tabs = ['findings', 'tests', 'changes'];
  let tab: string | null = null;
  for (const k of tabs) if ((await tid(page, `result-tab-${k}`).count()) > 0 && (await tid(page, `result-tab-${k}`).getAttribute('aria-selected')) === 'true') tab = k;
  return { work: await isOpen(page, 'work'), result: await isOpen(page, 'result'), tab, focus: await activeId(page) };
};
/** the dots: in the Changes tab, in the Results edge tab */
const dots = async (page: any): Promise<{ tab: number; edge: number }> => ({ tab: await tid(page, 'result-tab-changes-new').count(), edge: await tid(page, 'edge-result-new').count() });
/** the one status line of 5.1b */
const said = async (page: any): Promise<string> => (((await tid(page, 'layout-status').textContent()) ?? '') as string).trim();
/** the status line shows exactly `text` (waits for it, ''= empty). The dot comes with the render of the store change, the sentence one effect later (`useNewChangesSaid` sets/clears it in an effect), so right after a dot appears or goes the line has not followed yet */
const saidIs = (page: any, text: string, what: string): Promise<boolean> => until(async () => (await said(page)) === text, what);
/** the server finishes a fix job `jobId` that leaves `attempts` (the page asks for the list at the job's end) */
const fixRound = (jobId: string, attempts: any[]): void => {
  R.fake().replies[`GET /api/jobs/${jobId}`] = { status: 200, body: { apiVersion: 1, id: jobId, kind: 'fix', status: 'running', step: 'copy', startedAt: 1, diagnostics: [] } };
  R.fake().job({ jobId, kind: 'fix', status: 'running', step: 'copy' });
  R.fake().replies['GET /api/fixes'] = { status: 200, body: fixesResponse(attempts) };
  R.fake().job({ jobId, kind: 'fix', status: 'done', step: 'compare' });
};
const escRe = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('C6 (5.1b): the Perubahan tab', () => {
  it('appears after a fix WITHOUT being picked and without opening the panel (mark + one status line), the user choice is respected, and it goes away -> Temuan', async () => {
    seed();
    const { page, context, log } = await open({ viewport: { width: 1279, height: 800 } });
    try {
      await openResultTab(page, 'findings');
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST /api/fix');
      // the user closes the Results panel while the job runs
      await tid(page, 'edge-result').click();
      await until(async () => !(await isOpen(page, 'result')), 'closed');
      expect(await tid(page, 'result-tab-changes').count()).toBe(0);
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'running', step: 'copy' });
      R.fake().replies['GET /api/fixes'] = { status: 200, body: fixesResponse([attempt(1)]) };
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'done', step: 'compare' });
      await until(async () => (await tid(page, 'result-tab-changes').count()) === 1, 'the Perubahan tab exists');
      await until(async () => (await said(page)) === D.id['ui.changes.arrived']!, 'the status line says it');
      expect(await tid(page, 'layout-status').getAttribute('role')).toBe('status');
      await new Promise((r) => setTimeout(r, 400));
      expect(await isOpen(page, 'result'), 'the panel stays closed').toBe(false);
      expect(await isOpen(page, 'work')).toBe(false);
      // opening Results shows Temuan as it was: the tab was never picked for the user
      await tid(page, 'edge-result').click();
      await until(async () => await isOpen(page, 'result'), 'opened by the user');
      expect(await tid(page, 'result-tab-findings').getAttribute('aria-selected')).toBe('true');
      // the user picks Test; a second answer for the same job does not pull the tab anywhere
      await tid(page, 'result-tab-tests').click();
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'done', step: 'compare' });
      await until(async () => R.fake().count('GET', '/api/fixes') >= 3, 'the attempts were asked again');
      await new Promise((r) => setTimeout(r, 300));
      expect(await tid(page, 'result-tab-tests').getAttribute('aria-selected')).toBe('true');
      // the attempts go away (a new answer without them) while Perubahan is picked: back to Temuan
      await tid(page, 'result-tab-changes').click();
      expect(await tid(page, 'result-tab-changes').getAttribute('aria-selected')).toBe('true');
      R.fake().replies['GET /api/fixes'] = { status: 200, body: fixesResponse([]) };
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'done', step: 'compare' });
      await until(async () => (await tid(page, 'result-tab-changes').count()) === 0, 'the tab is gone');
      expect(await tid(page, 'result-tab-findings').getAttribute('aria-selected')).toBe('true');
      // R7-2: the keyboard focus was on the Perubahan tab, so it moves to Temuan (not to body)
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName), 'focus moved to Temuan').toBe('result-tab-findings');
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('R7-2: when the Perubahan tab goes away while the focus is somewhere else, the focus stays where it is', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context, log } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      await tid(page, 'result-tab-tests').click(); // focus on the Test tab
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('result-tab-tests');
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'running', step: 'copy' });
      R.fake().replies['GET /api/fixes'] = { status: 200, body: fixesResponse([]) };
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'done', step: 'compare' });
      await until(async () => (await tid(page, 'result-tab-changes').count()) === 0, 'the tab is gone');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'focus untouched').toBe('result-tab-tests');
      expect(await tid(page, 'result-tab-tests').getAttribute('aria-selected')).toBe('true');
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('an old attempt exists at load (no mark); a fix started here adds a new one: the mark is for the new attempt only and nothing is picked', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      expect(await tid(page, 'result-tab-changes').count()).toBe(1);
      expect(await tid(page, 'result-tab-findings').getAttribute('aria-selected')).toBe('true'); // not switched at load
      expect(await dots(page)).toEqual({ tab: 0, edge: 0 });
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST');
      fixRound('j-fix', [attempt(2), attempt(1)]);
      await until(async () => (await dots(page)).tab === 1, 'the Perubahan tab has the mark');
      await new Promise((r) => setTimeout(r, 400));
      expect(await tid(page, 'result-tab-findings').getAttribute('aria-selected'), 'not switched').toBe('true');
    } finally {
      await context.close();
    }
  });
});

describe('C12: language change with panels open', () => {
  it('every new label follows the language (id -> en -> es)', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      await openPanel(page, 'work');
      for (const l of ['en', 'es', 'id'] as const) {
        await page.selectOption('[data-testid=lang-select]', l);
        const want = D[l];
        await until(async () => ((await tid(page, 'edge-work').textContent()) ?? '').includes(want['ui.panel.work.tab']!), `edge tab in ${l}`);
        expect(((await tid(page, 'edge-result').textContent()) ?? '')).toContain(want['ui.panel.result.tab']!);
        expect(await tid(page, 'edge-work').getAttribute('title')).toBe(want['ui.panel.work.hint']);
        expect(await tid(page, 'panel-work-back').getAttribute('aria-label')).toBe(want['ui.panel.backLabel']);
        expect(((await tid(page, 'panel-work-back').textContent()) ?? '').trim()).toBe(want['ui.panel.back']);
        expect(await tid(page, 'result-tabs').getAttribute('aria-label')).toBe(want['ui.result.tabs']);
        for (const k of ['findings', 'tests', 'changes']) expect(((await tid(page, `result-tab-${k}`).textContent()) ?? '')).toContain(want[`ui.result.tab.${k}`]!);
        expect(((await tid(page, 'result-summary').textContent()) ?? '')).toContain(want['ui.result.sum.some.title']!.replace('{0}', '2'));
        await openResultTab(page, 'tests');
        expect(((await tid(page, 'tests-empty').textContent()) ?? '')).toContain(want['ui.tests.empty.title']!);
        await openResultTab(page, 'findings');
      }
    } finally {
      await context.close();
    }
  });
});

describe('R4-3 / C13: the focus line and the busy icon are >= 3:1 against their own background', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`${scheme}: the focus outline of an edge tab and of a Results tab, and the spinner of the busy Work tab`, async () => {
      seed({ running: runningJob({ id: 'j-fix', kind: 'fix', step: 'copy' }) });
      const { page, context } = await open({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
      try {
        for (const id of ['edge-result', 'result-tab-findings']) {
          await tid(page, id).focus();
          await page.keyboard.press('Shift+Tab');
          await page.keyboard.press('Tab');
          expect(await activeId(page), `precondition: ${id} has the focus`).toBe(id);
          const ring = await tid(page, id).evaluate((e: HTMLElement) => { const st = getComputedStyle(e); return { w: parseFloat(st.outlineWidth), style: st.outlineStyle }; });
          expect(ring.style, `${id}: a visible outline (focus-visible)`).not.toBe('none');
          expect(ring.w).toBeGreaterThanOrEqual(2);
          expect(await edgeContrast(tid(page, id), 'outlineColor'), `${scheme} focus outline of ${id}`).toBeGreaterThanOrEqual(3);
        }
        expect(await tid(page, 'edge-work').getAttribute('data-busy'), 'precondition: the Work tab is busy').toBe('true');
        const spin = page.locator('[data-testid=edge-work] .spin');
        expect(await spin.count(), 'precondition: the busy icon is drawn').toBe(1);
        expect(await edgeContrast(spin, 'borderLeftColor'), `${scheme} busy icon`).toBeGreaterThanOrEqual(3);
      } finally {
        await context.close();
      }
    });
  }
});

describe('C13 / C14: contrast and reduced motion', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`${scheme}: the text of the edge tabs, panel header, summary, tabs and count badge is >= 4.5:1`, async () => {
      seed({ fixes: [attempt(1)] });
      const { page, context } = await open({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
      try {
        await openPanel(page, 'work');
        const targets: [string, string][] = [
          ['edge-work', 'edge-work'], ['edge-result', 'edge-result'], ['panel-work-back', 'back'],
          ['result-tab-findings', 'tab selected'], ['result-tab-tests', 'tab'], ['result-tab-changes', 'tab'], ['result-tab-findings-count', 'badge'],
        ];
        for (const [id, what] of targets) expect(await contrastOf(tid(page, id), `${scheme} ${what} ${id}`), `${scheme} ${id}`).toBeGreaterThanOrEqual(4.5);
        for (const sel of ['[data-testid=result-summary] h3', '[data-testid=result-summary] p', '#panel-work-h', '#panel-result-h']) {
          expect(await contrastOf(page.locator(sel).first(), `${scheme} ${sel}`), `${scheme} ${sel}`).toBeGreaterThanOrEqual(4.5);
        }
        // the focus ring (3:1 against the surface it sits on)
        await tid(page, 'edge-result').focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        const ring = await tid(page, 'edge-result').evaluate((e: HTMLElement) => { const s = getComputedStyle(e); return { w: parseFloat(s.outlineWidth), style: s.outlineStyle, color: s.outlineColor }; });
        expect(ring.style).not.toBe('none');
        expect(ring.w).toBeGreaterThanOrEqual(2);
      } finally {
        await context.close();
      }
    });
  }
  it('prefers-reduced-motion: no animation or transition is active on the panels, edge tabs and tabs (computed)', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    try {
      await openPanel(page, 'work');
      const bad = await page.evaluate(() => {
        const out: string[] = [];
        for (const sel of ['[data-testid=panel-work]', '[data-testid=panel-result]', '[data-testid=edge-work]', '[data-testid=edge-result]', '[role=tab]', '.pnl-b > *', '.pnav']) {
          for (const e of document.querySelectorAll(sel)) {
            const s = getComputedStyle(e);
            const anim = s.animationName !== 'none' && parseFloat(s.animationDuration) > 0.01;
            const trans = s.transitionProperty !== 'none' && s.transitionProperty !== 'all' ? s.transitionDuration.split(',').some((d) => parseFloat(d) > 0.01) : s.transitionDuration.split(',').some((d) => parseFloat(d) > 0.01);
            if (anim || trans) out.push(`${sel} ${s.animationName} ${s.animationDuration} ${s.transitionDuration}`);
          }
        }
        return out;
      });
      expect(bad).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('the floating card and the map area', () => {
  it('a selected node shows its panel as a card at the bottom left of the map (own scroll, <= 40 % high), clear of the edge tabs', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1279, height: 800 } });
    try {
      await tid(page, 'map-node').first().click();
      await tid(page, 'node-panel').waitFor();
      const g = await page.evaluate(() => {
        const r = (sel: string): DOMRect => (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
        const float = document.querySelector('[data-testid=map-float]') as HTMLElement;
        return { card: r('[data-testid=node-panel]'), map: r('[data-testid=map]'), edge: r('[data-testid=edge-work]'), overflow: getComputedStyle(float).overflowY, floatH: float.getBoundingClientRect().height };
      });
      expect(g.floatH).toBeLessThanOrEqual(g.map.height * 0.4 + 1);
      expect(g.card.left).toBeGreaterThanOrEqual(g.edge.right - 1);
      expect(g.card.bottom).toBeLessThanOrEqual(g.map.bottom);
      expect(['auto', 'scroll']).toContain(g.overflow);
    } finally {
      await context.close();
    }
  });
});

// `fit` fits the map in the part of the stage that no open panel covers: after Fit, every node lies completely inside that part (no node hides under a panel).
const nodesClear = (page: any): Promise<{ k: number; n: number; bad: string[]; free: { l: number; r: number } }> =>
  page.evaluate(() => {
    const st = document.querySelector('[data-testid=map-stage]') as HTMLElement;
    const s = st.getBoundingClientRect();
    const edge = (id: string): DOMRect | null => {
      const el = document.querySelector(`[data-testid=${id}]`) as HTMLElement | null;
      return el === null || el.hidden ? null : el.getBoundingClientRect();
    };
    const w = edge('panel-work');
    const r = edge('panel-result');
    const free = { l: w === null ? s.left : Math.max(s.left, w.right), r: r === null ? s.right : Math.min(s.right, r.left) };
    const ns = [...document.querySelectorAll('[data-testid=map-node]')] as HTMLElement[];
    const bad = ns.filter((n) => { const b = n.getBoundingClientRect(); return b.left < free.l - 1 || b.right > free.r + 1 || b.top < s.top - 1 || b.bottom > s.bottom + 1; }).map((n) => n.getAttribute('title') ?? '?');
    return { k: Number(st.getAttribute('data-k')), n: ns.length, bad, free };
  });

describe('O-1: fit around the open panels (spec 5.1 / 11)', () => {
  it('1280 x 900, Results open: after Fit every node is inside the stage and clear of the Results panel (right edge of the node <= left edge of the panel); with Work open too, also clear of it', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 900 } });
    try {
      expect(await isOpen(page, 'result'), 'precondition: Results is open').toBe(true);
      await clickMapControl(page, 'map-fit');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const a = await nodesClear(page);
      expect(a.n, 'precondition: the map has its 11 nodes').toBe(11);
      expect(a.free.r, 'precondition: the panel really covers the right of the stage').toBeLessThan(1280 - 300);
      expect(a.bad, `nodes outside the free part of the stage (k=${a.k})`).toEqual([]);
      process.stdout.write(`O-1 k with Results open at 1280x900: ${a.k}\n`);
      await openPanel(page, 'work');
      await clickMapControl(page, 'map-fit');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const b = await nodesClear(page);
      expect(b.free.l, 'precondition: the Work panel really covers the left of the stage').toBeGreaterThan(300);
      expect(b.bad, `with both panels open: nodes outside the free part (k=${b.k})`).toEqual([]);
      process.stdout.write(`O-1 k with both panels open: ${b.k}\n`);
    } finally {
      await context.close();
    }
  });
});

// ====================================================================================================================================================
// Round 3 (spec 5.1a, from the review of 4be3c0c): one room calculation, narrow screens, a card that scrolls, the "new" mark replaces the auto-switch (5.1b)
// ====================================================================================================================================================
// The picker, tools trigger and all enabled tools must be reachable between the side panels.
async function barControlsReachable(page: any): Promise<string[]> {
  await openMapTools(page);
  const inaccessible = await page.evaluate(() => {
    const bad: string[] = [];
    const controls = document.querySelectorAll('.map-bar select, [data-testid=map-tools-toggle], [data-testid=map-tools] button:not(:disabled)');
    if (controls.length !== 8) bad.push(`expected 8 controls, found ${controls.length}`);
    for (const el of controls) {
      const b = (el as HTMLElement).getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      if (hit === null || !(el === hit || el.contains(hit))) bad.push((el as HTMLElement).getAttribute('data-testid') ?? el.tagName);
    }
    return bad;
  });
  await page.keyboard.press('Escape');
  return inaccessible;
}
/** click a node that no open panel covers (the first one whose box is entirely in the free part of the stage) */
async function clickFreeNode(page: any): Promise<string> {
  const title: string | null = await page.evaluate(() => {
    const panels = ['panel-work', 'panel-result'].map((id) => document.querySelector(`[data-testid=${id}]`) as HTMLElement).filter((p) => p !== null && !p.hidden).map((p) => p.getBoundingClientRect());
    for (const n of document.querySelectorAll('[data-testid=map-node]')) {
      const b = n.getBoundingClientRect();
      if (panels.every((p) => b.right <= p.left || b.left >= p.right)) return n.getAttribute('title');
    }
    return null;
  });
  expect(title, 'precondition: a node lies in the free part of the map').not.toBeNull();
  await page.locator(`[data-testid=map-node][title="${title}"]`).click();
  await tid(page, 'node-panel').waitFor();
  return title as string;
}

describe('R3-1 / 5.1a: two panels only from 1200 px; one room calculation for bar, card, fit and reveal', () => {
  for (const width of [800, 1024, 1199]) {
    it(`${width} px: Results then Work leaves only Work open (also for [ ] and the edge tabs); the detail card and the bar controls are clear of the panel; fit leaves the nodes clear`, async () => {
      seed();
      const { page, context } = await open({ viewport: { width, height: 800 } });
      try {
        await openPanel(page, 'result');
        await openPanel(page, 'work');
        expect(await isOpen(page, 'work'), 'Work is open').toBe(true);
        expect(await isOpen(page, 'result'), 'opening Work closed Results').toBe(false);
        await page.keyboard.press(']');
        await until(async () => await isOpen(page, 'result'), 'Results opened by ]');
        expect(await isOpen(page, 'work'), ']: Work is closed again').toBe(false);
        await page.keyboard.press('[');
        await until(async () => await isOpen(page, 'work'), 'Work opened by [');
        expect(await isOpen(page, 'result'), '[: Results is closed again').toBe(false);
        // Work is open: the map bar, the fit and the detail card live in what the panel leaves
        expect(await barControlsReachable(page), 'bar controls under the panel').toEqual([]);
        await clickMapControl(page, 'map-fit');
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const a = await nodesClear(page);
        expect(a.n, 'precondition: 11 nodes').toBe(11);
        expect(a.bad, 'nodes under the panel after Fit').toEqual([]);
        await clickFreeNode(page);
        const g = await page.evaluate(() => {
          const c = (document.querySelector('[data-testid=node-panel]') as HTMLElement).getBoundingClientRect();
          const p = (document.querySelector('[data-testid=panel-work]') as HTMLElement).getBoundingClientRect();
          return { card: { l: c.left, r: c.right, w: c.width }, panelR: p.right, inner: innerWidth };
        });
        expect(g.card.w, 'precondition: the card has a width').toBeGreaterThan(100);
        expect(g.card.l, 'the detail card is not under the Work panel').toBeGreaterThanOrEqual(g.panelR - 1);
        expect(g.card.r, 'the card is inside the window').toBeLessThanOrEqual(g.inner + 1);
      } finally {
        await context.close();
      }
    });
  }
  it('1200 px: both panels can be open; the bar controls and the detail card lie between them, and fit leaves the nodes clear of both', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1200, height: 800 } });
    try {
      await openPanel(page, 'result');
      await openPanel(page, 'work');
      expect(await isOpen(page, 'work')).toBe(true);
      expect(await isOpen(page, 'result'), 'at 1200 px both may be open').toBe(true);
      expect(await barControlsReachable(page), 'bar controls under a panel').toEqual([]);
      await clickMapControl(page, 'map-fit');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const a = await nodesClear(page);
      expect(a.n, 'precondition: 11 nodes').toBe(11);
      expect(a.free.r - a.free.l, 'precondition: the free part is >= 320 px').toBeGreaterThanOrEqual(319);
      expect(a.bad).toEqual([]);
      await clickFreeNode(page);
      const g = await page.evaluate(() => {
        const rr = (id: string): DOMRect => (document.querySelector(`[data-testid=${id}]`) as HTMLElement).getBoundingClientRect();
        return { card: rr('node-panel'), work: rr('panel-work'), result: rr('panel-result') };
      });
      expect(g.card.left, 'the card is right of the Work panel').toBeGreaterThanOrEqual(g.work.right - 1);
      expect(g.card.right, 'the card is left of the Results panel').toBeLessThanOrEqual(g.result.left + 1);
    } finally {
      await context.close();
    }
  });
  it('focusFinding (a node badge) at 1024 px opens Results and closes Work; at 1280 px a Work panel stays open', async () => {
    seed();
    const a = await open({ viewport: { width: 1024, height: 800 } });
    try {
      await openPanel(a.page, 'work');
      await tid(a.page, 'map-node-badge').first().evaluate((el: HTMLElement) => el.click()); // the badge may lie under the Work panel: click it by script
      await until(async () => await isOpen(a.page, 'result'), 'Results opens for the finding');
      expect(await isOpen(a.page, 'work'), '1024: the same rule applies to the badge path').toBe(false);
    } finally {
      await a.context.close();
    }
  });
});

describe('R3-2 / 5.1a: below 720 px what lies behind an open panel cannot be reached', () => {
  it('360 px: with Work open Tab never leaves the panel (the top bar aside); a fix that finishes while Work is open changes nothing (5.1b)', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 360, height: 740 } });
    try {
      await openResultTab(page, 'findings');
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST /api/fix');
      await tid(page, 'panel-result-back').click(); // back to the map, then open Work
      await openPanel(page, 'work');
      expect(await isOpen(page, 'result')).toBe(false);
      const seen = new Set<string>();
      for (let i = 0; i < 24; i++) {
        await page.keyboard.press('Tab');
        const where = await page.evaluate(() => {
          const a = document.activeElement as HTMLElement | null;
          if (a === null || a === document.body) return 'body';
          if (a.closest('[data-testid=panel-work]')) return 'work-panel';
          if (a.closest('.top')) return 'top';
          return `OUTSIDE:${a.getAttribute('data-testid') ?? a.tagName}`;
        });
        seen.add(where);
      }
      expect([...seen].filter((s) => s.startsWith('OUTSIDE')), 'focus outside the open panel (map, map bar, edge tabs)').toEqual([]);
      expect(seen.has('work-panel'), 'precondition: the focus does go through the panel').toBe(true);
      // the fix finishes while Work covers the screen: Work stays, the focus stays, only the status line speaks (5.1b)
      await tid(page, 'panel-work-back').focus(); // the user's focus is inside the panel that covers the map
      const before = await snap(page);
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'running', step: 'copy' });
      fixRound('j-fix', [attempt(1)]);
      await until(async () => (await said(page)) === D.id['ui.changes.arrived']!, 'the status line says it');
      await new Promise((r) => setTimeout(r, 300));
      expect(await snap(page), 'no panel, tab or focus change').toEqual(before);
      expect(before.work).toBe(true);
      expect(before.result).toBe(false);
      const f = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement | null;
        return { inWork: a?.closest('[data-testid=panel-work]') != null, body: a === document.body || a === null };
      });
      expect(f.inWork, 'the focus is still inside the Work panel').toBe(true);
      expect(f.body).toBe(false);
      // "<- Peta": back on the map the Results edge tab carries the mark
      await tid(page, 'panel-work-back').click();
      await until(async () => !(await isOpen(page, 'work')), 'Work closed');
      expect((await dots(page)).edge).toBe(1);
    } finally {
      await context.close();
    }
  });
});

describe('R4-2 / 5.1a (6): two panels stored open, then a window too small for two', () => {
  const shownOnly = async (page: any, id: 'work' | 'result'): Promise<void> => {
    const other = id === 'work' ? 'result' : 'work';
    expect(await isOpen(page, id), `${id} is shown`).toBe(true);
    expect(await isOpen(page, other), `${other} is not shown`).toBe(false);
    const o = await tid(page, `panel-${other}`).evaluate((e: HTMLElement) => ({ hidden: e.hidden, inert: e.inert }));
    expect(o, `${other} is hidden and inert`).toEqual({ hidden: true, inert: true });
    expect(await tid(page, `edge-${other}`).getAttribute('aria-expanded'), `the ${other} tab says closed`).toBe('false');
  };
  for (const small of [360, 800]) {
    it(`1280 -> ${small} px: only the panel opened last is shown, Tab stays in it; the stored state survives (1280 shows both again); the one that is not shown can be taken over by its edge tab`, async () => {
      seed();
      const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
      try {
        await openPanel(page, 'work'); // Results is open from load, Work is opened last
        expect(await isOpen(page, 'result')).toBe(true);
        await page.setViewportSize({ width: small, height: 740 });
        await until(async () => !(await isOpen(page, 'result')), `${small} px: Results is no longer shown`);
        await shownOnly(page, 'work');
        const seen = new Set<string>();
        for (let i = 0; i < 24; i++) {
          await page.keyboard.press('Tab');
          seen.add(await page.evaluate((narrow: boolean) => {
            const a = document.activeElement as HTMLElement | null;
            if (a === null || a === document.body) return 'body';
            if (a.closest('[data-testid=panel-work]')) return 'work-panel';
            if (a.closest('[data-testid=panel-result]')) return 'RESULT-PANEL';
            if (a.closest('.top')) return 'top';
            return narrow ? `OUTSIDE:${a.getAttribute('data-testid') ?? a.tagName}` : 'map-side';
          }, small < 720));
        }
        expect(seen.has('RESULT-PANEL'), 'the hidden panel never takes the focus').toBe(false);
        expect([...seen].filter((x) => x.startsWith('OUTSIDE')), 'below 720 px the focus stays in the shown panel (top bar aside)').toEqual([]);
        expect(seen.has('work-panel'), 'precondition: the focus does go through the shown panel').toBe(true);
        // a size change alone never changes the stored state: wide again = both shown
        await page.setViewportSize({ width: 1280, height: 800 });
        await until(async () => (await isOpen(page, 'result')) && (await isOpen(page, 'work')), 'both shown again at 1280');
        await page.setViewportSize({ width: small, height: 740 });
        await until(async () => !(await isOpen(page, 'result')), 'and one again');
        // opening the one that is not shown is an ordinary open: it takes over
        if (small >= 720) {
          await tid(page, 'edge-result').click(); // stored open but hidden: the tab OPENS it, it does not close it
          await until(async () => await isOpen(page, 'result'), 'Results shown by its tab');
          await shownOnly(page, 'result');
          await tid(page, 'edge-work').click();
          await until(async () => await isOpen(page, 'work'), 'Work takes over again');
          await shownOnly(page, 'work');
        }
      } finally {
        await context.close();
      }
    });
  }
});

describe('R5-1 / 5.1a (6): closing the shown panel without room for two goes back to the map (the hidden stored-open panel is closed too)', () => {
  type Way = 'back' | 'edge' | 'key' | 'escape';
  for (const small of [360, 800]) {
    for (const way of ['back', 'edge', 'key', 'escape'] as Way[]) {
      if (way === 'edge' && small < 720) continue; // below 720 px the edge tab of the open panel is hidden and inert: there is no such way
      it(`${small} px, closed by ${way}: the map is back, both edge tabs say closed, and a wide window shows no panel`, async () => {
        seed();
        const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
        try {
          await openPanel(page, 'work'); // Results is open from load: both stored open, Work opened last
          await page.setViewportSize({ width: small, height: 740 });
          await until(async () => !(await isOpen(page, 'result')) && (await isOpen(page, 'work')), `${small} px: only Work is shown`);
          if (way === 'back') await tid(page, 'panel-work-back').click();
          else if (way === 'edge') await tid(page, 'edge-work').click();
          else if (way === 'key') await page.keyboard.press('[');
          else {
            await tid(page, 'panel-work-back').focus();
            await page.keyboard.press('Escape');
          }
          await until(async () => !(await isOpen(page, 'work')), 'Work is closed');
          await new Promise((r) => setTimeout(r, 300));
          expect(await isOpen(page, 'result'), 'the hidden Results panel did not pop up').toBe(false);
          for (const id of ['work', 'result'] as const) {
            expect(await tid(page, `edge-${id}`).getAttribute('aria-expanded'), `edge tab ${id} says closed`).toBe('false');
            expect(await tid(page, `panel-${id}`).evaluate((e: HTMLElement) => ({ hidden: e.hidden, inert: e.inert })), `${id} panel hidden + inert`).toEqual({ hidden: true, inert: true });
          }
          const map = await page.evaluate(() => {
            const sec = document.querySelector('[data-testid=map]') as HTMLElement;
            const r = (document.querySelector('[data-testid=map-stage]') as HTMLElement).getBoundingClientRect();
            return { inert: sec.inert, w: r.width, h: r.height };
          });
          expect(map.inert, 'the map can be reached again').toBe(false);
          expect(map.w).toBeGreaterThan(300);
          await page.setViewportSize({ width: 1280, height: 800 });
          await new Promise((r) => setTimeout(r, 300));
          expect(await isOpen(page, 'work'), 'wide again: Work stays closed').toBe(false);
          expect(await isOpen(page, 'result'), 'wide again: Results stays closed').toBe(false);
        } finally {
          await context.close();
        }
      });
    }
  }
});

describe('R3-3 / 5.1a: the floating card scrolls with the wheel', () => {
  it('a card taller than 40 % of the area: the wheel over it scrolls it and does not touch the view (x, y, k)', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1100, height: 430 } });
    try {
      await clickFreeNode(page);
      const m = await page.evaluate(() => {
        const f = document.querySelector('[data-testid=map-float]') as HTMLElement;
        const c = (document.querySelector('[data-testid=node-panel]') as HTMLElement).getBoundingClientRect();
        return { client: f.clientHeight, scroll: f.scrollHeight, x: c.left + c.width / 2, y: c.top + 20, top: f.scrollTop };
      });
      expect(m.scroll, 'precondition: the card content is taller than the card area').toBeGreaterThan(m.client + 10);
      const v0 = await page.evaluate(() => { const s = document.querySelector('[data-testid=map-stage]') as HTMLElement; return [s.getAttribute('data-x'), s.getAttribute('data-y'), s.getAttribute('data-k')]; });
      await page.mouse.move(m.x, m.y);
      await page.mouse.wheel(0, 120);
      await until(async () => (await page.evaluate(() => (document.querySelector('[data-testid=map-float]') as HTMLElement).scrollTop)) > 0, 'the card scrolled');
      const v1 = await page.evaluate(() => { const s = document.querySelector('[data-testid=map-stage]') as HTMLElement; return [s.getAttribute('data-x'), s.getAttribute('data-y'), s.getAttribute('data-k')]; });
      expect(v1, 'the map view did not move').toEqual(v0);
    } finally {
      await context.close();
    }
  });
});

describe('R3-3 / 5.1a: a selected node is not left under the card', () => {
  it('a node that lies under the floating card is moved up out from under it when it gets selected (and a node that does not is left alone)', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1100, height: 560 } });
    try {
      await clickFreeNode(page); // the card is on screen now
      const geo = (): Promise<any> =>
        page.evaluate(() => {
          const f = (document.querySelector('[data-testid=map-float]') as HTMLElement).getBoundingClientRect();
          return {
            f: { l: f.left, r: f.right, t: f.top },
            nodes: [...document.querySelectorAll('[data-testid=map-node]')].map((n) => { const b = n.getBoundingClientRect(); return { title: n.getAttribute('title'), l: b.left, r: b.right, b: b.bottom, sel: n.getAttribute('data-selected') === 'true' }; }),
          };
        });
      const g0 = await geo();
      const under = g0.nodes.find((n: any) => !n.sel && n.r > g0.f.l && n.l < g0.f.r && n.b > g0.f.t);
      expect(under, 'precondition: a node lies under the card').toBeDefined();
      await page.locator(`[data-testid=map-node][title="${under.title}"]`).evaluate((el: HTMLElement) => el.click());
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const g1 = await geo();
      const now = g1.nodes.find((n: any) => n.title === under.title);
      expect(now.sel, 'the node is selected').toBe(true);
      expect(now.b, 'the node now ends above the card').toBeLessThanOrEqual(g1.f.t + 1);
    } finally {
      await context.close();
    }
  });
});

describe('R6-2 / 5.1b: the "new" mark (no auto-switch)', () => {
  const mark = (): string => D.id['ui.changes.new']!;
  it('(1) a page loaded with an old attempt, also after a real page.reload() while a fix ran: no mark, no sentence', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      expect(await tid(page, 'result-tab-changes').count()).toBe(1);
      expect(await dots(page)).toEqual({ tab: 0, edge: 0 });
      expect(await said(page)).toBe('');
      await tid(page, 'edge-result').click(); // Results closed: the edge tab has no mark either
      expect(await dots(page)).toEqual({ tab: 0, edge: 0 });
      await tid(page, 'edge-result').click();
      expect(await page.getByRole('tab', { name: new RegExp(`${escRe(D.id['ui.result.tab.changes']!)}\\s+${mark()}`) }).count(), 'no "baru" in the name').toBe(0);
    } finally {
      await context.close();
    }
  });
  it('(2) a local fix finishes with an attempt while Results is open on Temuan: the mark is in the Perubahan tab only, one status line, the tab stays Temuan, the focus stays', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST /api/fix');
      await tid(page, 'edge-work').focus(); // the user is somewhere else: the focus must stay there
      const before = await snap(page);
      expect(before).toMatchObject({ work: false, result: true, tab: 'findings', focus: 'edge-work' });
      fixRound('j-fix', [attempt(1)]);
      await until(async () => (await dots(page)).tab === 1, 'the Perubahan tab has the mark');
      expect((await dots(page)).edge, 'Results is the shown panel: no mark on its edge tab').toBe(0);
      await saidIs(page, D.id['ui.changes.arrived']!, 'the status line has the one sentence');
      expect(await tid(page, 'layout-status').getAttribute('role')).toBe('status');
      expect(await tid(page, 'result-tab-changes-new').getAttribute('aria-hidden')).toBe('true');
      expect(await page.getByRole('tab', { name: new RegExp(`${escRe(D.id['ui.result.tab.changes']!)}\\s+${mark()}`) }).count(), 'the accessible name has "baru"').toBe(1);
      await new Promise((r) => setTimeout(r, 400));
      expect(await snap(page), 'no panel, tab or focus change').toEqual(before);
      expect(await page.locator('[role=status]', { hasText: D.id['ui.changes.arrived']! }).count(), 'one sentence, in one place').toBe(1);
      // seeing the tab clears the mark and the sentence
      await tid(page, 'result-tab-changes').click();
      await until(async () => (await dots(page)).tab === 0, 'the mark is gone');
      await saidIs(page, '', 'the sentence is gone with the mark');
      expect(await page.getByRole('tab', { name: new RegExp(`${escRe(D.id['ui.result.tab.changes']!)}\\s+${mark()}`) }).count()).toBe(0);
    } finally {
      await context.close();
    }
  });
  it('(3) Results closed (1279 px): the mark is in the Results edge tab and in the Perubahan tab; opening Results clears the edge mark only; picking Perubahan clears the rest', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1279, height: 800 } });
    try {
      await openResultTab(page, 'findings');
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST /api/fix');
      await tid(page, 'edge-result').click(); // closed while the job runs
      await until(async () => !(await isOpen(page, 'result')), 'closed');
      const before = await snap(page);
      fixRound('j-fix', [attempt(1)]);
      await until(async () => (await dots(page)).edge === 1, 'the edge tab has the mark');
      expect((await dots(page)).tab).toBe(1);
      expect(await tid(page, 'edge-result-new').getAttribute('aria-hidden')).toBe('true');
      expect(await page.getByRole('button', { name: new RegExp(`${escRe(D.id['ui.panel.result.tab']!)}\\s+${mark()}`) }).count(), 'the edge tab name has "baru"').toBe(1);
      await saidIs(page, D.id['ui.changes.arrived']!, 'the status line has the one sentence');
      expect(await snap(page), 'nothing opened, picked or focused').toEqual({ ...before });
      await tid(page, 'edge-result').click(); // the user opens Results: on Temuan
      await until(async () => await isOpen(page, 'result'), 'opened');
      expect(await dots(page), 'the edge mark goes, the Perubahan mark stays').toEqual({ tab: 1, edge: 0 });
      expect(await tid(page, 'result-tab-findings').getAttribute('aria-selected')).toBe('true');
      await tid(page, 'result-tab-changes').click();
      await until(async () => (await dots(page)).tab === 0, 'the mark is gone');
      expect(await dots(page)).toEqual({ tab: 0, edge: 0 });
      await saidIs(page, '', 'the sentence is gone with the mark');
    } finally {
      await context.close();
    }
  });
  it('(3) 800 px: Work is the shown panel (Results is closed by it): the mark is in the Results edge tab; taking Results over clears the edge mark', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 800, height: 800 } });
    try {
      await openResultTab(page, 'findings');
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST /api/fix');
      await openPanel(page, 'work'); // one panel at 800 px: Results is closed by it
      expect(await isOpen(page, 'result')).toBe(false);
      fixRound('j-fix', [attempt(1)]);
      await until(async () => (await dots(page)).edge === 1, 'the edge tab has the mark');
      expect(await isOpen(page, 'work'), 'Work stays the shown panel').toBe(true);
      expect(await isOpen(page, 'result')).toBe(false);
      await tid(page, 'edge-result').click();
      await until(async () => await isOpen(page, 'result'), 'Results taken over');
      expect(await dots(page)).toEqual({ tab: 1, edge: 0 });
      await tid(page, 'result-tab-changes').click();
      await until(async () => (await dots(page)).tab === 0, 'the mark is gone');
    } finally {
      await context.close();
    }
  });
  it('(4) the user is already on Perubahan with Results shown when the attempt arrives: no mark at all', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      await tid(page, 'result-tab-changes').click();
      const asked = R.fake().count('GET', '/api/fixes');
      fixRound('j-other', [attempt(2), attempt(1)]);
      await until(async () => (await tid(page, 'fix-attempt').count()) === 2, 'the new attempt is on the page');
      expect(R.fake().count('GET', '/api/fixes')).toBeGreaterThan(asked);
      await new Promise((r) => setTimeout(r, 300));
      expect(await dots(page)).toEqual({ tab: 0, edge: 0 });
      expect(await said(page), 'nothing to announce: the user is looking at it').toBe('');
      expect(await tid(page, 'result-tab-changes').getAttribute('aria-selected')).toBe('true');
    } finally {
      await context.close();
    }
  });
  it('(5) the fix is POSTed from a SECOND page: the first page gets the mark too and does not move', async () => {
    seed();
    const first = await open({ viewport: { width: 1280, height: 800 } });
    const second = await open({ viewport: { width: 1280, height: 800 } });
    try {
      R.fake().replies['POST /api/fix'] = { status: 202, body: { apiVersion: 1, jobId: 'j-second' } };
      await tid(second.page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST /api/fix from the second page');
      const before = await snap(first.page);
      fixRound('j-second', [attempt(7)]);
      await until(async () => (await dots(first.page)).tab === 1, 'the first page has the mark');
      await until(async () => (await dots(second.page)).tab === 1, 'the second page has it too: the origin is not told apart');
      await new Promise((r) => setTimeout(r, 400));
      expect(await snap(first.page), 'the first page did not move').toEqual(before);
      expect(await snap(second.page)).toMatchObject({ tab: 'findings', result: true });
      await saidIs(first.page, D.id['ui.changes.arrived']!, 'the first page has the one sentence');
    } finally {
      await first.context.close();
      await second.context.close();
    }
  });
  it('(5) a job that nobody in this page started (another tab, the CLI) gives the mark as well, and a job adopted at load does not need a click', async () => {
    seed({ running: runningJob({ id: 'j-adopt', kind: 'fix', step: 'tests' }) });
    R.fake().replies['GET /api/jobs/j-adopt'] = { status: 200, body: { apiVersion: 1, id: 'j-adopt', kind: 'fix', status: 'running', step: 'tests', startedAt: 1, diagnostics: [] } };
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      const before = await snap(page);
      fixRound('j-adopt', [attempt(5)]);
      await until(async () => (await dots(page)).tab === 1, 'the mark is there');
      await new Promise((r) => setTimeout(r, 300));
      expect(await snap(page)).toEqual(before);
    } finally {
      await context.close();
    }
  });
  it('(6) a late OLDER answer of GET /api/fixes does not overwrite the newer list and makes no mark for an attempt that was already seen (synthetic server)', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      const held: Array<(r: any) => void> = [];
      R.fake().handlers.set('GET /api/fixes', () => new Promise((res) => held.push(res)));
      R.fake().job({ jobId: 'j-a', kind: 'fix', status: 'done', step: 'compare' }); // asks answer A
      await until(async () => held.length === 1, 'answer A is being waited for');
      R.fake().job({ jobId: 'j-b', kind: 'fix', status: 'done', step: 'compare' }); // asks answer B, A is older from now on
      await until(async () => held.length === 2, 'answer B is being waited for');
      held[1]!({ status: 200, body: fixesResponse([attempt(2), attempt(1)]) }); // the newer one first
      await until(async () => (await dots(page)).tab === 1, 'the new attempt has the mark');
      await tid(page, 'result-tab-changes').click(); // the user sees it
      await until(async () => (await dots(page)).tab === 0, 'the mark is gone');
      expect(await tid(page, 'fix-attempt').count()).toBe(2);
      held[0]!({ status: 200, body: fixesResponse([attempt(1)]) }); // the older answer comes last
      await new Promise((r) => setTimeout(r, 500));
      expect(await tid(page, 'fix-attempt').count(), 'the newer list is kept').toBe(2);
      expect(await dots(page)).toEqual({ tab: 0, edge: 0 });
      expect(await tid(page, 'result-tab-changes').getAttribute('aria-selected')).toBe('true');
    } finally {
      await context.close();
    }
  });
  it('(7) page.reload() while the mark is there: the attempt found at load is seen, no mark and no sentence', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      fixRound('j-fix', [attempt(1)]);
      await until(async () => (await dots(page)).tab === 1, 'the mark is there');
      await page.reload();
      await until(async () => (await tid(page, 'map-node').count()) > 0, 'the map has nodes again', 30_000);
      await until(async () => (await tid(page, 'result-tab-changes').count()) === 1, 'the Perubahan tab is there');
      await new Promise((r) => setTimeout(r, 300));
      expect(await dots(page)).toEqual({ tab: 0, edge: 0 });
      expect(await said(page)).toBe('');
    } finally {
      await context.close();
    }
  });
  it('(8) the language changes while the mark is there: the accessible names and the sentence follow it (id -> en -> es -> id)', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      fixRound('j-fix', [attempt(1)]);
      await until(async () => (await dots(page)).tab === 1, 'the mark is there');
      for (const l of ['en', 'es', 'id'] as const) {
        await page.selectOption('[data-testid=lang-select]', l);
        const w = D[l];
        await until(async () => (await said(page)) === w['ui.changes.arrived']!, `the sentence in ${l}`);
        expect(await page.getByRole('tab', { name: new RegExp(`${escRe(w['ui.result.tab.changes']!)}\\s+${escRe(w['ui.changes.new']!)}$`) }).count(), `tab name in ${l}`).toBe(1);
      }
      await tid(page, 'edge-result').click(); // Results closed: the edge tab shows the mark
      await until(async () => (await dots(page)).edge === 1, 'the edge tab has the mark');
      for (const l of ['en', 'es', 'id'] as const) {
        await page.selectOption('[data-testid=lang-select]', l);
        const w = D[l];
        await until(async () => ((await tid(page, 'edge-result').textContent()) ?? '').includes(w['ui.panel.result.tab']!), `edge tab in ${l}`);
        expect(await page.getByRole('button', { name: new RegExp(`${escRe(w['ui.panel.result.tab']!)}\\s+${escRe(w['ui.changes.new']!)}$`) }).count(), `edge name in ${l}`).toBe(1);
      }
    } finally {
      await context.close();
    }
  });
  it('a second attempt that arrives while the first is still unseen is announced again (one sentence per arrival)', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 } });
    try {
      fixRound('j-one', [attempt(1)]);
      await until(async () => (await said(page)) === D.id['ui.changes.arrived']!, 'first sentence');
      const changes: string[] = [];
      await page.exposeFunction('__said', (x: string) => changes.push(x));
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid=layout-status]')!;
        new MutationObserver(() => void (window as any).__said(el.textContent ?? '')).observe(el, { childList: true, characterData: true, subtree: true });
      });
      fixRound('j-two', [attempt(2), attempt(1)]);
      await until(async () => changes.length >= 2, 'the line was cleared and said again');
      expect(changes[0]).toBe('');
      expect(changes[changes.length - 1]).toBe(D.id['ui.changes.arrived']!);
      expect(await page.locator('[role=status]', { hasText: D.id['ui.changes.arrived']! }).count()).toBe(1);
    } finally {
      await context.close();
    }
  });
});

describe('R6-2 / C13 / C14: the "new" dot', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`${scheme}: the dot in the Perubahan tab and in the Results edge tab is >= 3:1 against what lies under it`, async () => {
      seed();
      const { page, context } = await open({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
      try {
        fixRound('j-fix', [attempt(1)]);
        await until(async () => (await dots(page)).tab === 1, 'the mark is there');
        expect(await edgeContrast(tid(page, 'result-tab-changes-new'), 'backgroundColor'), `${scheme} tab dot`).toBeGreaterThanOrEqual(3);
        expect(await contrastOf(tid(page, 'result-tab-changes'), `${scheme} tab text with the mark`)).toBeGreaterThanOrEqual(4.5);
        await tid(page, 'edge-result').click();
        await until(async () => (await dots(page)).edge === 1, 'the edge tab has the mark');
        expect(await edgeContrast(tid(page, 'edge-result-new'), 'backgroundColor'), `${scheme} edge dot`).toBeGreaterThanOrEqual(3);
        expect(await contrastOf(tid(page, 'edge-result'), `${scheme} edge text with the mark`)).toBeGreaterThanOrEqual(4.5);
        const box = await tid(page, 'edge-result-new').boundingBox();
        expect(box!.width).toBeGreaterThanOrEqual(8);
      } finally {
        await context.close();
      }
    });
  }
  it('prefers-reduced-motion: the dots have no animation or transition (computed)', async () => {
    seed();
    const { page, context } = await open({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    try {
      fixRound('j-fix', [attempt(1)]);
      await until(async () => (await dots(page)).tab === 1, 'the mark is there');
      await tid(page, 'edge-result').click();
      await until(async () => (await dots(page)).edge === 1, 'the edge tab has the mark');
      const bad = await page.evaluate(() => {
        const out: string[] = [];
        for (const e of document.querySelectorAll('.newdot')) {
          const s = getComputedStyle(e);
          if ((s.animationName !== 'none' && parseFloat(s.animationDuration) > 0.01) || s.transitionDuration.split(',').some((d) => parseFloat(d) > 0.01)) out.push(`${s.animationName} ${s.animationDuration} ${s.transitionDuration}`);
        }
        return out;
      });
      expect(bad).toEqual([]);
      expect(await page.locator('.newdot').count()).toBe(2);
    } finally {
      await context.close();
    }
  });
});
