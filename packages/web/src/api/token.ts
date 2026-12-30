// D-W2: the run token lives in the tab's sessionStorage and nowhere else. It is read from the address fragment once, the fragment is
// removed from the address bar, and nothing here ever logs, throws or puts the token into a URL.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const KEY = 'atlas.run';

function readStored(store: Storage): string | null {
  try {
    const v = store.getItem(KEY);
    return v !== null && TOKEN_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Reads `#t=<43 chars of [A-Za-z0-9_-]>` (exact, nothing else in the fragment), stores it (`store` = the tab's sessionStorage, D-W2), strips the
 * fragment with `hist.replaceState`, returns it. No usable fragment: the stored value (when it is valid), else null. Never throws, never logs.
 */
export function takeToken(loc: Location, hist: History, store: Storage): string | null {
  const hash = loc.hash;
  if (hash.startsWith('#t=')) {
    const candidate = hash.slice(3);
    const good = TOKEN_RE.test(candidate) ? candidate : null;
    try {
      hist.replaceState(null, '', `${loc.pathname}${loc.search}`);
    } catch {
      /* the address bar keeps the fragment: the token still works */
    }
    if (good !== null) {
      try {
        store.setItem(KEY, good);
      } catch {
        /* a blocked storage: the caller keeps the token in memory */
      }
      return good;
    }
  }
  return readStored(store);
}

/** E102: forget the stored token (the server restarted, the token is dead). Never throws. */
export function clearToken(store: Storage): void {
  try {
    store.removeItem(KEY);
  } catch {
    /* nothing to do */
  }
}
