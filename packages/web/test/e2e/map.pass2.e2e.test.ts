/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tester pass 2 (browser): A-M4.3b-5 the flow step list lists EVERY step (replies, missing nodes) and says so, in 3 languages, hostile text through Safe;
// plus the attacks of the hostile pass that need a real page (see 03-tests.md "M4.3b tester pass 2").
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB } from '../helpers.ts';
import { closePanel } from './helpers.ts';
import { F, G, N, S, graphBody, nodeByTitle, rig, tid, until, waitReady } from './maphelpers.ts';

const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const R = rig();
const setGraph = (g: any): void => {
  R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(g) };
};
const stepTexts = async (page: any): Promise<string[]> => (await tid(page, 'flow-step').allTextContents()).map((s: string) => s.replace(/\s+/g, ' ').trim());
const pick = async (page: any, name: string): Promise<void> => {
  await tid(page, 'flow-picker').selectOption({ label: name });
  await until(async () => (await tid(page, 'flow-step').count()) > 0, 'steps listed', 10_000);
};

const MIXED = (): any =>
  G(
    [N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' })],
    [F('f', 'mixed', [S('a', 'b', 'ask'), S('b', 'c', 'query'), S('c', 'b', 'rows', true), S('b', 'a', 'answer', true), S('a', 'ghost', 'lost'), S('ghost2', 'c', 'also lost'), S('a', 'a', 'self')])],
  );

describe('A-M4.3b-5: the step list is the non-visual twin of the edges, so it lists every step', () => {
  it('happy-path + A-M4.3b-5: all 7 steps in order in a real <ol>; each reply step says "balasan"; each missing-node step says "tidak ada di peta" and shows the raw text; clean steps carry neither word', async () => {
    const ID = dict('id');
    setGraph(MIXED());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await pick(page, 'mixed');
      expect(await tid(page, 'flow-steps').evaluate((e: Element) => e.tagName)).toBe('OL');
      expect(await tid(page, 'flow-steps').evaluate((e: Element) => Array.from(e.children).every((c) => c.tagName === 'LI'))).toBe(true);
      const s = await stepTexts(page);
      expect(s).toHaveLength(7);
      expect(s[0]).toBe('1. Alpha → Beta: ask');
      expect(s[1]).toBe('2. Beta → Gamma: query');
      expect(s[2]).toContain('3. Gamma → Beta: rows');
      expect(s[2]).toContain(ID['map.flow.reply']);
      expect(s[2]).not.toContain(ID['map.flow.missing']);
      expect(s[3]).toContain('4. Beta → Alpha: answer');
      expect(s[3]).toContain(ID['map.flow.reply']);
      expect(s[4]).toContain('5. Alpha → ghost: lost');
      expect(s[4]).toContain(ID['map.flow.missing']);
      expect(s[4]).not.toContain(ID['map.flow.reply']);
      expect(s[5]).toContain('6. ghost2 → Gamma: also lost');
      expect(s[5]).toContain(ID['map.flow.missing']);
      expect(s[6]).toContain('7. Alpha → Alpha: self');
      expect(s[6]).not.toContain(ID['map.flow.missing']);
      expect(s[0]).not.toContain(ID['map.flow.reply']);
      expect(s[0]).not.toContain(ID['map.flow.missing']);
      // edges: only the 2 clean ones; chips only for drawable steps
      expect(await tid(page, 'map-edge').count()).toBe(2);
    } finally {
      await context.close();
    }
  });

  it('A-M4.3b-5 in en and es: the words come from the dictionary of the chosen language (reply/respuesta, not on the map/no está en el mapa)', async () => {
    setGraph(MIXED());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await pick(page, 'mixed');
      for (const lang of ['en', 'es'] as const) {
        const D = dict(lang);
        await tid(page, 'lang-select').selectOption(lang);
        await until(async () => ((await stepTexts(page))[2] ?? '').includes(D['map.flow.reply']!), `${lang}: reply word`, 5000);
        const s = await stepTexts(page);
        expect(s).toHaveLength(7);
        expect(s[2]).toContain(D['map.flow.reply']);
        expect(s[4]).toContain(D['map.flow.missing']);
        expect(s[5]).toContain(D['map.flow.missing']);
        expect(s[0]).not.toContain(D['map.flow.missing']);
        expect(s[0]).not.toContain(D['map.flow.reply']);
      }
    } finally {
      await context.close();
    }
  });

  it('A-M4.3b-5 hostile text in a missing-node step goes through Safe: ids like <img onerror>, __proto__, bidi marks are TEXT, no element is injected, marks are visible, still marked "tidak ada di peta"', async () => {
    const evil = '<img src=x onerror="window.__pwned=1">';
    const rlo = 'a‮b';
    setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'hostile', [S('a', evil, `go ${rlo}`), S('__proto__', 'b', '</script><b>x</b>'), S('a', 'b', 'ok')])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      await pick(page, 'hostile');
      const s = await stepTexts(page);
      expect(s).toHaveLength(3);
      expect(s[0]).toContain(evil);
      expect(s[0]).toContain(dict('id')['map.flow.missing']);
      expect(s[0]).toContain('‹U+202E›');
      expect(s[1]).toContain('__proto__');
      expect(s[1]).toContain('</script><b>x</b>');
      expect(await page.locator('[data-testid=flow-steps] img, [data-testid=flow-steps] b, [data-testid=flow-steps] script').count()).toBe(0);
      expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
      expect(await page.evaluate(() => (window as any).__csp)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('A-M4.3b-5 a flow with ZERO steps and a flow with only replies: the picker works, the list is an empty/short <ol>, nothing crashes; a 5000-char label does not widen the page at 360 px', async () => {
    setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('empty', 'nothing', []), F('r', 'replies', [S('b', 'a', 'x'.repeat(5000), true)])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      await page.setViewportSize({ width: 360, height: 740 });
      await closePanel(page, 'result'); // a size change after load keeps the open panel, and below 720 px it covers (and inerts) the map
      await tid(page, 'flow-picker').selectOption({ label: 'nothing' });
      await until(async () => ((await tid(page, 'map-status').textContent()) ?? '').includes('nothing'), 'status', 5000);
      expect(await tid(page, 'flow-step').count()).toBe(0);
      await tid(page, 'flow-picker').selectOption({ label: 'replies' });
      await until(async () => (await tid(page, 'flow-step').count()) === 1, 'one reply step', 5000);
      expect((await stepTexts(page))[0]).toContain(dict('id')['map.flow.reply']);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('UX (step list numbered twice, fix not re-screenshotted): the <ol> shows NO list marker (the text already starts with "1."), so the browser does not number twice', async () => {
    setGraph(MIXED());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await pick(page, 'mixed');
      const marks = await page.evaluate(() => {
        const ol = document.querySelector('[data-testid=flow-steps]') as HTMLElement;
        return [getComputedStyle(ol).listStyleType, ...Array.from(ol.children).map((li) => getComputedStyle(li as HTMLElement).listStyleType + '|' + getComputedStyle(li as HTMLElement).display)];
      });
      for (const m of marks) expect(m.split('|')[0], `marker ${m}`).toBe('none');
      expect(await nodeByTitle(page, 'Alpha').count()).toBe(1);
    } finally {
      await context.close();
    }
  });
});
