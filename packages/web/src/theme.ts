// light / dark: the system setting first, then the user's choice (a non-secret convenience, kept in localStorage; never anything else)
export type Theme = 'light' | 'dark';
const KEY = 'atlas.theme';

export function loadTheme(storage: Storage, prefersDark: boolean): Theme {
  try {
    const v = storage.getItem(KEY);
    if (v === 'light' || v === 'dark') return v;
  } catch {
    /* blocked storage: follow the system */
  }
  return prefersDark ? 'dark' : 'light';
}
/** did the user pick a theme (kept in storage)? Until then the page follows the system setting, also while it is open */
export function hasChosenTheme(storage: Storage): boolean {
  try {
    const v = storage.getItem(KEY);
    return v === 'light' || v === 'dark';
  } catch {
    return false;
  }
}
export function saveTheme(storage: Storage, theme: Theme): void {
  try {
    storage.setItem(KEY, theme);
  } catch {
    /* the choice only lasts for this page */
  }
}
export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme);
}
