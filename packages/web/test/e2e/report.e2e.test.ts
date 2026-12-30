import { expect, it } from 'vitest';
import { deferred, goldenGraphResponse } from '../helpers.ts';
import type { Reply } from './helpers.ts';
import { consoleProblems } from './helpers.ts';
import { DEL, DEL_FLOW, DEL_ROUTE, finding, findingsResponse, layouts, rig, tid, until, view, waitReady } from './maphelpers.ts';

const R = rig();

for (const matchingRevision of [true, false]) {
  it(`uses graph labels only when the compact findings revision matches: ${matchingRevision}`, async () => {
    const graph = { ...goldenGraphResponse(), analysisRevision: 2 };
    const node = graph.graph.nodes.find((item) => item.id === DEL)!;
    const full = { ...findingsResponse([finding(1, { nodeId: DEL, routeNodeId: DEL_ROUTE, flowId: DEL_FLOW })]), analysisRevision: 2 };
    const { apiVersion, findings, diagnostics } = full;
    R.fake().replies['GET /api/graph'] = { status: 200, body: graph };
    let calls = 0;
    R.fake().handlers.set('GET /api/findings', () => ({
      status: 200,
      body: ++calls === 1 ? { apiVersion, findings, diagnostics, graphLabels: true, analysisRevision: matchingRevision ? 2 : 1 } : full,
    }));

    const { page, context } = await R.open();
    try {
      await tid(page, 'report-open').waitFor();
      expect(await tid(page, 'finding-where').first().textContent()).toContain(matchingRevision ? node.title : full.nodes[DEL]!.title);
      expect(calls).toBe(matchingRevision ? 1 : 2);
    } finally {
      await context.close();
    }
  });
}

for (const width of [1280, 360]) {
  it(`opens and returns by keyboard at ${width}px and keeps the preview fixed across reanalysis`, async () => {
    const { page, context, log } = await R.open({ viewport: { width, height: 800 }, locale: 'en' });
    try {
      if (width === 360) await page.keyboard.press(']');
      await tid(page, 'report-open').waitFor({ timeout: 4000 });
      await tid(page, 'result-tab-findings').focus();
      await page.keyboard.press('ArrowRight');
      expect(await tid(page, 'result-tab-tests').getAttribute('aria-selected')).toBe('true');
      await page.keyboard.press(']');
      await tid(page, 'report-title').waitFor();
      expect(
        await tid(page, 'report-title').evaluate(
          (el: HTMLElement) => document.activeElement === el,
        ),
      ).toBe(true);
      expect(await tid(page, 'report-toc-cause').isVisible()).toBe(true);
      const short = tid(page, 'report-mode-short');
      await short.focus();
      await page.keyboard.press('Enter');
      expect(await short.getAttribute('aria-pressed')).toBe('true');
      expect(await tid(page, 'report-toc-cause').count()).toBe(0);
      expect(await tid(page, 'report-section-cause').count()).toBe(0);
      const location = tid(page, 'report-toc-location');
      await location.focus();
      await page.keyboard.press('Enter');
      expect(
        await tid(page, 'report-section-location').evaluate(
          (el: HTMLElement) => document.activeElement === el,
        ),
      ).toBe(true);
      await tid(page, 'report-preview-open').focus();
      await page.keyboard.press('Enter');
      const preview = tid(page, 'report-preview');
      await preview.waitFor();
      const content = await preview.innerText();
      await until(
        async () => R.fake().count('GET', '/api/events') > 0,
        'the workspace listens to job events',
      );
      R.fake().replies['GET /api/graph'] = { status: 200, body: { ...goldenGraphResponse(), analysisRevision: 2 } };
      R.fake().replies['GET /api/findings'] = {
        status: 200,
        body: { ...findingsResponse([finding(1), finding(2)]), analysisRevision: 2 },
      };
      const requests = R.fake().count('GET', '/api/findings');
      R.fake().push('job', { jobId: 'reanalyze', kind: 'analyze', status: 'done', step: null });
      await until(
        async () => R.fake().count('GET', '/api/findings') > requests,
        'reanalyzed findings fetched',
      );
      await until(
        async () => (await tid(page, 'result-tab-findings-count').textContent()) === '2',
        'workspace has applied the new findings',
      );
      expect(await preview.innerText()).toBe(content);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await tid(page, 'report-preview-back').focus();
      await page.keyboard.press('Enter');
      expect(
        await tid(page, 'report-preview-open').evaluate(
          (el: HTMLElement) => document.activeElement === el,
        ),
      ).toBe(true);
      await until(
        async () => (await tid(page, 'report-finding').count()) === 2,
        'local report reflects the refreshed findings',
      );
      await page.keyboard.press('[');
      expect(
        await tid(page, 'result-tab-tests').evaluate(
          (el: HTMLElement) => document.activeElement === el,
        ),
      ).toBe(true);
      expect(await tid(page, 'result-tab-tests').getAttribute('aria-selected')).toBe('true');
      await tid(page, 'report-open').focus();
      await page.keyboard.press('Enter');
      await tid(page, 'report-back').focus();
      await page.keyboard.press('Enter');
      expect(
        await tid(page, 'report-open').evaluate((el: HTMLElement) => document.activeElement === el),
      ).toBe(true);
      expect(consoleProblems(log)).toEqual([]);
      expect(log.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

it('announces an unavailable report and keeps focus in Results on ]', async () => {
  R.fake().replies['GET /api/findings'] = { status: 409, body: { code: 'not.ready', args: [] } };
  const { page, context } = await R.open({ viewport: { width: 1280, height: 800 }, locale: 'en' });
  try {
    const back = tid(page, 'panel-result-back');
    await back.focus();
    await page.keyboard.press(']');
    await until(
      async () => (await tid(page, 'report-status').textContent())?.includes('analysis') ?? false,
      'report requirement announced',
    );
    expect(await back.evaluate((el: HTMLElement) => document.activeElement === el)).toBe(true);
  } finally {
    await context.close();
  }
});

for (const first of ['graph', 'findings'] as const) {
  it(`opens a consistent preview when reanalysis returns ${first} first`, async () => {
    const delayed = deferred<Reply>();
    const second = first === 'graph' ? 'findings' : 'graph';
    const graph = goldenGraphResponse();
    const oldNodes = graph.graph.nodes.length;
    const newNodeId = 'new-node';
    graph.graph.nodes.push({ ...graph.graph.nodes[0]!, id: newNodeId, title: 'New node' });
    const previousFinding = finding(1, { nodeId: DEL, routeNodeId: DEL_ROUTE, flowId: DEL_FLOW });
    const nextFinding = finding(2, { nodeId: newNodeId, routeNodeId: DEL_ROUTE, flowId: DEL_FLOW });
    const replies = {
      graph: { status: 200, body: { ...graph, analysisRevision: 2 } },
      findings: { status: 200, body: { ...findingsResponse([previousFinding, nextFinding]), analysisRevision: 2 } },
    };
    R.fake().replies['GET /api/findings'] = { status: 200, body: { ...findingsResponse([previousFinding]), analysisRevision: 1 } };
    const { page, context } = await R.open({ viewport: { width: 1280, height: 800 }, locale: 'en' });
    const countInPreview = (label: string) =>
      tid(page, 'report-preview').locator('dl > div').filter({
        has: page.getByText(label, { exact: true }),
      }).locator('dd').textContent();
    try {
      await tid(page, 'report-open').waitFor();
      await until(async () => R.fake().count('GET', '/api/events') > 0, 'job events connected');
      R.fake().replies[`GET /api/${first}`] = replies[first];
      R.fake().handlers.set(`GET /api/${second}`, () => delayed.promise);
      R.fake().push('job', { jobId: 'reanalyze', kind: 'analyze', status: 'done', step: null });
      await until(
        async () => first === 'graph'
          ? (await tid(page, 'map-node').count()) === oldNodes + 1
          : (await tid(page, 'result-tab-findings-count').textContent()) === '2',
        `the workspace has applied the new ${first}`,
      );

      await tid(page, 'report-open').click();
      await tid(page, 'report-preview-open').click();
      expect([await countInPreview('Components'), await countInPreview('Findings')]).toEqual([
        String(oldNodes), '1',
      ]);

      delayed.resolve(replies[second]);
      await tid(page, 'report-preview-back').click();
      await until(
        async () => (await tid(page, 'report-finding').count()) === 2,
        'the local report uses the new pair',
      );
      await tid(page, 'report-preview-open').click();
      expect([await countInPreview('Components'), await countInPreview('Findings')]).toEqual([
        String(oldNodes + 1), '2',
      ]);
      expect(await tid(page, 'report-finding').last().textContent()).toContain(`Web client ${oldNodes + 1}`);
    } finally {
      delayed.resolve(replies[second]);
      await context.close();
    }
  });
}

it('preserves map zoom and pan when returning from the report', async () => {
  const { page, context } = await R.open({ viewport: { width: 1280, height: 800 }, locale: 'en' });
  try {
    await waitReady(page);
    await layouts(page);
    const original = await view(page);
    await tid(page, 'map-stage').focus();
    await page.keyboard.press('+');
    const zoomed = await view(page);
    expect(zoomed.k).toBeGreaterThan(original.k);
    await page.keyboard.press('ArrowRight');
    const adjusted = await view(page);
    expect(adjusted.x).not.toBe(zoomed.x);

    await tid(page, 'report-open').click();
    await tid(page, 'report-title').waitFor();
    await layouts(page);
    await tid(page, 'report-back').click();
    await layouts(page);
    expect(await view(page)).toEqual(adjusted);
  } finally {
    await context.close();
  }
});
