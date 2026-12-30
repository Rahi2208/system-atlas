import './no-eval.ts'; // first: see the file
import { createRoot } from 'react-dom/client';
import { App } from './app.tsx';
import './fonts.ts';
import { loadLang } from './i18n/index.ts';
import { bootstrap, defaultPanels, loadOrientation } from './state/store.ts';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/map.css';
import './styles/panels.css';
import './styles/report.css';
import { applyTheme, loadTheme } from './theme.ts';

/** a Storage that lives in memory: used when the browser refuses `sessionStorage` / `localStorage` (blocked, private mode) */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}
function pick(get: () => Storage): Storage {
  try {
    return get();
  } catch {
    return memoryStorage();
  }
}

const session = pick(() => window.sessionStorage);
const local = pick(() => window.localStorage);
const lang = loadLang(local, navigator.languages ?? [navigator.language]);
const theme = loadTheme(local, window.matchMedia('(prefers-color-scheme: dark)').matches);
document.documentElement.lang = lang;
applyTheme(theme);

// start-up decides: unsupported browser, no token, or ready (no request is made before `start()`)
const boot = bootstrap({ loc: window.location, hist: window.history, session, panels: defaultPanels((q) => window.matchMedia(q).matches) });
if (boot.kind === 'ready') {
  boot.store.setOrientation(loadOrientation(local)); // the remembered orientation is known before the first draw (no extra layout)
  boot.store.start();
}

const root = document.getElementById('root');
if (root !== null) createRoot(root).render(<App boot={boot} local={local} initialLang={lang} initialTheme={theme} />);
