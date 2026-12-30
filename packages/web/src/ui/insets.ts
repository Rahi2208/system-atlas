import type { Panels } from '../state/store.ts';

/** the width of a side panel: 440 px, and never wider than the area minus a 48 px strip (the same number as `--pw` in panels.css) */
export const PANEL_WIDTH = 440;
export const NARROW = 720;
/** the area is wide enough for two panels at once (5.1a): at least 320 px of map stay free */
export const TWO_PANELS_AT = 1200;

/**
 * How much of the map's left / right edge the open panels cover. THE one room calculation (5.1a): the bar above the map, the floating card,
 * `fit` and `reveal` all take their room from here. Below 720 px a panel covers everything and the map behind it is inert, so there is no room to fit around (0, 0).
 */
export function insetsOf(panels: Panels, areaWidth: number): { left: number; right: number } {
  if (areaWidth < NARROW) return { left: 0, right: 0 };
  const w = Math.min(PANEL_WIDTH, areaWidth - 48);
  return { left: panels.work ? w : 0, right: panels.result ? w : 0 };
}
