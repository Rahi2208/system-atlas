import { expect, it } from 'vitest';
import { contrastOf, openPanel } from './helpers.ts';
import { G, N, graphBody, rig, tid, until, waitReady } from './maphelpers.ts';

const atlas = rig();

it('opens map tools with the keyboard and selects a node from the saved list view', async () => {
  const { page, context } = await atlas.open();
  try {
    await waitReady(page, 11);
    for (const id of ['lang-select', 'theme-toggle', 'edge-work', 'map-tools-toggle']) {
      await page.keyboard.press('Tab');
      expect(await tid(page, id).evaluate((el: Element) => el === document.activeElement)).toBe(true);
    }
    await page.keyboard.press('/');
    const tools = tid(page, 'map-tools');
    await tools.waitFor({ state: 'visible', timeout: 1500 });
    for (const id of ['map-zoom-in', 'map-zoom-out', 'map-fit', 'map-orient']) {
      expect(await tools.getByTestId(id).isVisible()).toBe(true);
    }
    await page.keyboard.press('Escape');
    expect(await tools.isVisible()).toBe(false);
    expect(await tid(page, 'map-tools-toggle').evaluate((button: Element) => button === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    for (let i = 0; i < 6; i++) await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    const list = tid(page, 'map-list');
    await list.waitFor({ state: 'visible', timeout: 1500 });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await tid(page, 'node-panel').waitFor({ state: 'visible', timeout: 1500 });
    await page.reload();
    await list.waitFor({ state: 'visible', timeout: 1500 });
  } finally {
    await context.close();
  }
});

async function expectFocusContrast(el: ReturnType<typeof tid>, page: Parameters<typeof tid>[0]): Promise<void> {
  await el.evaluate((focused: HTMLElement) => {
    if (document.activeElement !== focused || !focused.matches(':focus-visible')) throw new Error('control must have visible keyboard focus');
    const style = getComputedStyle(focused);
    if (style.outlineStyle === 'none' || Number.parseFloat(style.outlineWidth) < 2) throw new Error('expected at least 2px focus outline');
    const probe = document.createElement('span');
    probe.dataset.testid = 'ring-probe';
    probe.style.color = style.outlineColor;
    probe.textContent = 'x';
    focused.after(probe);
  });
  const probe = tid(page, 'ring-probe');
  expect(await contrastOf(probe, 'keyboard focus outline')).toBeGreaterThanOrEqual(3);
  await probe.evaluate((e: Element) => e.remove());
}

it.each(['light', 'dark'] as const)('shows the grid, tier counts and accessible map tools in %s mode', async (colorScheme) => {
  const { page, context } = await atlas.open({ colorScheme, reducedMotion: 'reduce' });
  try {
    await waitReady(page, 11);
    const stage = tid(page, 'map-stage');
    expect(await stage.evaluate((el: Element) => getComputedStyle(el).backgroundImage)).toContain('linear-gradient');
    const counts = await page.locator('.map-tier-label small').allTextContents() as string[];
    const tierCounts = await tid(page, 'map-node').evaluateAll((nodes: Element[]) => {
      const counts = new Map<number, number>();
      for (const node of nodes) {
        const tier = Number(node.getAttribute('data-tier'));
        counts.set(tier, (counts.get(tier) ?? 0) + 1);
      }
      return [...counts].sort(([a], [b]) => a - b).map(([, n]) => n);
    });
    expect(counts.map((label) => Number.parseInt(label, 10))).toEqual(tierCounts);
    const toggle = tid(page, 'map-tools-toggle');
    expect(await contrastOf(toggle, 'map tools')).toBeGreaterThanOrEqual(4.5);
    await page.keyboard.press('/');
    expect(await toggle.evaluate((el: Element) => {
      const style = getComputedStyle(el);
      return [style.animationName, style.transitionDuration, style.outlineStyle];
    })).toEqual(['none', '0s', 'solid']);
    const tools = tid(page, 'map-tools');
    const listChoice = tools.getByRole('button', { name: /^(List|Daftar|Lista)$/ });
    await expectFocusContrast(toggle, page);
    const mapChoice = tools.getByRole('button', { name: /^(Map|Peta|Mapa)$/ });
    for (const control of [...await tools.locator('.map-controls button').all(), mapChoice, listChoice]) {
      await page.keyboard.press('Tab');
      expect(await contrastOf(control, 'map tools control')).toBeGreaterThanOrEqual(4.5);
      await expectFocusContrast(control, page);
    }
    for (const text of [tid(page, 'conn-bar').locator('span').last(), page.locator('.map-tier-label small').first()]) {
      expect(await contrastOf(text, 'connection or component count')).toBeGreaterThanOrEqual(4.5);
    }
    await page.keyboard.press('Enter');
    const firstRow = tid(page, 'map-list').getByRole('button').first();
    await page.keyboard.press('Tab');
    await expectFocusContrast(firstRow, page);
    for (const text of await firstRow.locator(':scope > span').all()) {
      expect(await contrastOf(text, 'node list text')).toBeGreaterThanOrEqual(4.5);
    }
    for (const icon of await firstRow.locator('svg').all()) {
      expect(await contrastOf(icon, 'node list icon')).toBeGreaterThanOrEqual(3);
    }
    await openPanel(page, 'result');
    for (const el of [firstRow, tid(page, 'panel-result'), tid(page, 'map-list')]) {
      expect(await el.evaluate((element: Element) => {
        const style = getComputedStyle(element);
        return [style.animationName, style.transitionDuration];
      })).toEqual(['none', '0s']);
    }
    expect(await page.evaluate(() => (window as Window & { __csp?: string[] }).__csp)).toEqual([]);
  } finally {
    await context.close();
  }
});

it('keeps the connection status inside the header through disconnect and reconnect', async () => {
  const { page, context } = await atlas.open();
  const fake = atlas.fake();
  try {
    const conn = tid(page, 'conn-bar');
    await until(async () => await conn.getAttribute('data-state') === 'live', 'connected');
    expect(await page.locator('header').getByTestId('conn-bar').count()).toBe(1);
    expect(await conn.getAttribute('role')).toBe('status');
    const port = fake.port;
    await fake.stop();
    await until(async () => await conn.getAttribute('data-state') === 'down', 'disconnected');
    expect(await conn.innerText()).not.toBe('');
    expect(await conn.getAttribute('role')).toBe('status');
    await fake.start(port);
    await until(async () => await conn.getAttribute('data-state') === 'live', 'reconnected', 40_000);
  } finally {
    await context.close();
  }
}, 70_000);

it('does not open map tools while editing or while the map is covered', async () => {
  const { page, context } = await atlas.open({ viewport: { width: 360, height: 780 } });
  try {
    await waitReady(page, 11);
    const toggle = tid(page, 'map-tools-toggle');
    await tid(page, 'lang-select').focus();
    await page.keyboard.press('/');
    expect(await toggle.getAttribute('aria-expanded')).toBe('false');
    await openPanel(page, 'work');
    await page.keyboard.press('/');
    expect(await toggle.getAttribute('aria-expanded')).toBe('false');
  } finally {
    await context.close();
  }
});

it('keeps mobile list controls between the Work and Results edge tabs', async () => {
  const { page, context } = await atlas.open({
    viewport: { width: 360, height: 780 },
    init: "localStorage.setItem('atlas.mapView', 'list')",
  });
  try {
    const node = tid(page, 'map-list').getByRole('button').first();
    await node.waitFor();
    const [row, work, result] = await Promise.all([node.boundingBox(), tid(page, 'edge-work').boundingBox(), tid(page, 'edge-result').boundingBox()]);
    if (row === null || work === null || result === null) throw new Error('the list and both edge tabs must be visible');
    expect(row.x).toBeGreaterThanOrEqual(work.x + work.width);
    expect(row.x + row.width).toBeLessThanOrEqual(result.x);
  } finally {
    await context.close();
  }
});

it('retains the empty map explanation when a saved list has no nodes', async () => {
  atlas.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(G([])) };
  const { page, context } = await atlas.open({ init: "localStorage.setItem('atlas.mapView', 'list')" });
  try {
    const message = tid(page, 'map-message');
    await until(async () => await message.getAttribute('data-kind') === 'empty', 'the empty graph is shown');
    expect(await message.innerText()).not.toBe('');
    expect(await tid(page, 'map-list').count()).toBe(0);
  } finally {
    await context.close();
  }
});

it('keeps a selected node visible when opening the Work panel changes the map insets', async () => {
  const { page, context } = await atlas.open({ viewport: { width: 1024, height: 800 }, reducedMotion: 'reduce' });
  try {
    await waitReady(page, 11);
    const stage = tid(page, 'map-stage');
    const node = tid(page, 'map-node').first();
    await node.click();
    await stage.focus();
    const bounds = await node.boundingBox();
    expect(bounds).not.toBeNull();
    const moves = Math.max(0, Math.ceil(((bounds?.x ?? 0) - 220) / 40));
    for (let i = 0; i < moves; i++) await page.keyboard.press('ArrowRight');
    const before = await node.boundingBox();
    expect(before?.x).toBeLessThan(440);
    expect(before?.x).toBeGreaterThan(0);
    await openPanel(page, 'work');
    const selected = await node.boundingBox();
    const panel = await tid(page, 'panel-work').boundingBox();
    const detail = await tid(page, 'node-panel').boundingBox();
    expect(selected).not.toBeNull();
    expect(panel).not.toBeNull();
    expect(detail).not.toBeNull();
    if (selected === null || panel === null || detail === null) throw new Error('the node and both panels must be visible');
    expect(selected.x).toBeGreaterThanOrEqual(panel.x + panel.width - 1);
    expect(selected.x + selected.width > detail.x && selected.x < detail.x + detail.width && selected.y + selected.height > detail.y && selected.y < detail.y + detail.height).toBe(false);
  } finally {
    await context.close();
  }
});

it.each([
  ['an invalid saved value', "localStorage.setItem('atlas.mapView', 'something-else')"],
  ['blocked storage', "Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } })"],
])('falls back to the map with %s but allows changing the view', async (_case, init) => {
  const { page, context } = await atlas.open({ init });
  try {
    await waitReady(page, 11);
    await page.keyboard.press('/');
    await tid(page, 'map-tools').getByRole('button', { name: /^(List|Daftar|Lista)$/ }).click();
    await tid(page, 'map-list').waitFor({ state: 'visible' });
  } finally {
    await context.close();
  }
});

it.each([
  { zoom: false, height: 880 },
  { zoom: true, height: 280 },
])('repositions a selected node when height shrinks to $height px (zoomed: $zoom)', async ({ zoom, height }) => {
  const { page, context } = await atlas.open({ viewport: { width: 1024, height: 1000 }, reducedMotion: 'reduce' });
  try {
    await waitReady(page, 11);
    const stage = tid(page, 'map-stage');
    const node = tid(page, 'map-node').first();
    await node.click();
    await stage.focus();
    if (zoom) {
      for (let i = 0; i < 15; i++) await page.keyboard.press('+');
      expect(await stage.getAttribute('data-k')).toBe('2');
    }
    const card = tid(page, 'node-panel');
    const [initialNode, initialCard] = await Promise.all([node.boundingBox(), card.boundingBox()]);
    if (initialNode === null || initialCard === null) throw new Error('the node and detail card must be visible');
    const horizontal = Math.round((initialCard.x + initialCard.width / 2 - initialNode.x - initialNode.width / 2) / 40);
    const vertical = Math.floor((initialCard.y - initialNode.y - initialNode.height - 20) / 40);
    for (let i = 0; i < Math.abs(horizontal); i++) await page.keyboard.press(horizontal > 0 ? 'ArrowLeft' : 'ArrowRight');
    for (let i = 0; i < Math.abs(vertical); i++) await page.keyboard.press(vertical > 0 ? 'ArrowUp' : 'ArrowDown');
    const before = await node.boundingBox();
    if (before === null) throw new Error('the selected node must be present before resizing');
    expect(before.x).toBeLessThan(initialCard.x + initialCard.width);
    expect(before.x + before.width).toBeGreaterThan(initialCard.x);
    expect(before.y + before.height).toBeLessThanOrEqual(initialCard.y);
    expect(before.y + before.height).toBeGreaterThan(initialCard.y - 120);
    await page.setViewportSize({ width: 1024, height });
    await until(async () => {
      const [position, detail, map] = await Promise.all([node.boundingBox(), card.boundingBox(), stage.boundingBox()]);
      if (position === null || detail === null || map === null || detail.y >= initialCard.y - 100) return false;
      if (zoom && detail.y - map.y >= position.height) return false;
      const inside = position.x >= map.x - 1 && position.y >= map.y - 1 &&
        position.x + position.width <= map.x + map.width + 1 && position.y + position.height <= map.y + map.height + 1;
      const clear = position.y + position.height <= detail.y + 1 ||
        position.x >= detail.x + detail.width - 1 || position.x + position.width <= detail.x + 1;
      return inside && clear;
    }, 'the selected node stays clear of the card after changing height', 1500);
    if (zoom) expect(await stage.getAttribute('data-k')).toBe('2');
  } finally {
    await context.close();
  }
});

it('takes keyboard focus from the selected list row to its detail and back before Results', async () => {
  atlas.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(G([N('one', 0, 0)])) };
  const { page, context } = await atlas.open({
    viewport: { width: 1200, height: 800 },
    init: "localStorage.setItem('atlas.mapView', 'list')",
  });
  try {
    const row = tid(page, 'map-list').getByRole('button').first();
    await row.waitFor();
    await tid(page, 'map-tools-toggle').focus();
    await page.keyboard.press('Tab');
    expect(await row.evaluate((el: Element) => el === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    const close = tid(page, 'node-panel-close');
    expect(await close.evaluate((el: Element) => el === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    expect(await row.evaluate((el: Element) => el === document.activeElement)).toBe(true);
    await page.keyboard.press('Tab');
    expect(await tid(page, 'edge-result').evaluate((el: Element) => el === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    expect(await tid(page, 'panel-result').evaluate((el: Element) => el.contains(document.activeElement))).toBe(true);
  } finally {
    await context.close();
  }
});

it('keeps the selected node visible through the automatic orientation refit', async () => {
  const { page, context } = await atlas.open({ viewport: { width: 1024, height: 780 }, reducedMotion: 'reduce' });
  try {
    await waitReady(page, 11);
    const map = tid(page, 'map');
    const stage = tid(page, 'map-stage');
    const node = tid(page, 'map-node').last();
    expect(await map.getAttribute('data-orientation')).toBe('horizontal');
    await node.click();
    await page.setViewportSize({ width: 360, height: 780 });
    await until(async () => await map.getAttribute('data-orientation') === 'vertical', 'automatic vertical layout');
    await until(async () => {
      const [n, s, c] = await Promise.all([node.boundingBox(), stage.boundingBox(), tid(page, 'node-panel').boundingBox()]);
      if (n === null || s === null || c === null) return false;
      const inside = n.x >= s.x - 1 && n.y >= s.y - 1 && n.x + n.width <= s.x + s.width + 1 && n.y + n.height <= s.y + s.height + 1;
      const clear = n.x + n.width <= c.x + 1 || n.x >= c.x + c.width - 1 || n.y + n.height <= c.y + 1;
      return inside && clear;
    }, 'the selected node is inside the stage and clear of the card after refit', 1500);
    expect(await node.getAttribute('aria-pressed')).toBe('true');
  } finally {
    await context.close();
  }
});
