// M4.3a tests-first: E100, E101, D-W2 (sessionStorage + strip the fragment), rule 4 (the token is never logged, never in a URL).
// Plain Vitest, Node: Location, History and Storage are small fakes (test/helpers.ts).
// Pinned readings (see 03-tests.md F10..F12): the fragment must be EXACTLY `#t=<43 chars>`; a bad fragment is ignored (the stored token, when
// there is a valid one, still works) and is stripped from the address bar too; `clearToken(store)` is the E102 helper.
import { describe, expect, it, vi } from 'vitest';
import { clearToken, takeToken } from '../src/api/token.ts';
import { FakeHistory, FakeStorage, asHistory, fakeLoc, newToken, spyConsole } from './helpers.ts';

const T = newToken();
const T2 = newToken();

function run(hash: string, store = new FakeStorage(), loc = fakeLoc(hash, '/', '')) {
  const hist = new FakeHistory();
  const out = takeToken(loc, asHistory(hist), store);
  return { out, hist, store };
}

describe('takeToken: the happy path (D-W2)', () => {
  it('happy-path: `#t=<43 chars>` is returned, stored in the storage it was given, and the fragment is removed from the address bar', () => {
    const { out, hist, store } = run(`#t=${T}`);
    expect(out).toBe(T);
    expect(store.values()).toEqual([T]); // exactly one value, the token
    expect(store.sets).toHaveLength(1);
    expect(hist.calls).toHaveLength(1);
    expect(String(hist.calls[0]?.url)).toBe('/'); // pathname + search, no `#`
    expect(String(hist.calls[0]?.url)).not.toContain('#');
    expect(String(hist.calls[0]?.url)).not.toContain(T);
    expect(hist.calls[0]?.state).toBeNull();
  });

  it('D-W2 the strip keeps the path and the query of the page (only the fragment goes)', () => {
    const hist = new FakeHistory();
    takeToken(fakeLoc(`#t=${T}`, '/some/page', '?a=1&b=2'), asHistory(hist), new FakeStorage());
    expect(String(hist.calls[0]?.url)).toBe('/some/page?a=1&b=2');
  });

  it('D-W2 reload: with no fragment the stored token comes back (and nothing is rewritten)', () => {
    const store = new FakeStorage();
    expect(run(`#t=${T}`, store).out).toBe(T);
    const again = run('', store);
    expect(again.out).toBe(T);
    expect(again.hist.calls).toHaveLength(0); // nothing to strip
    expect(store.sets).toHaveLength(1); // not stored a second time
  });

  it('D-W2 a new fragment replaces the stored token (the user restarted the server and opened the new address in the same tab)', () => {
    const store = new FakeStorage();
    run(`#t=${T}`, store);
    expect(run(`#t=${T2}`, store).out).toBe(T2);
    expect(store.values()).toEqual([T2]);
    expect(run('', store).out).toBe(T2);
  });

  it('every character of the base64url alphabet is accepted (A-Z a-z 0-9 - _)', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const tok = (alphabet + alphabet).slice(0, 43);
    expect(run(`#t=${tok}`).out).toBe(tok);
    expect(run(`#t=${'-'.repeat(43)}`).out).toBe('-'.repeat(43));
    expect(run(`#t=${'_'.repeat(43)}`).out).toBe('_'.repeat(43));
  });
});

describe('takeToken: nothing usable (E100, E101)', () => {
  it('E100 no fragment and nothing stored: null, nothing written, the address bar untouched', () => {
    const { out, hist, store } = run('');
    expect(out).toBeNull();
    expect(store.sets).toEqual([]);
    expect(hist.calls).toEqual([]);
  });

  it('E100 a fragment that is not ours (`#`, `#top`, `#/route`, `#x=1`) is null and left alone', () => {
    for (const h of ['#', '#top', '#/route', '#x=1', '#t', '#t=']) {
      const { out, hist, store } = run(h);
      expect(out, h).toBeNull();
      expect(store.sets, h).toEqual([]);
      expect(hist.calls.some((c) => String(c.url).includes(T)), h).toBe(false);
    }
  });

  it('E101 malformed fragments: wrong length, bad characters, two `#t=`, encoded characters, extra params, case of the key, padding: null, nothing stored', () => {
    const bad: string[] = [
      `#t=${T.slice(0, 42)}`, // 42
      `#t=${T}A`, // 44
      `#t=${'A'.repeat(100)}`,
      `#t=${T.slice(0, 42)}+`, // `+`
      `#t=${T.slice(0, 42)}/`,
      `#t=${T.slice(0, 42)}=`, // padding
      `#t=${T.slice(0, 42)}.`,
      `#t=${T.slice(0, 42)} `, // space
      `#t=${T.slice(0, 42)}\n`,
      `#t=${T.slice(0, 40)}%41%41`, // percent-encoded (43 chars after decoding, but we never decode)
      `#t=${T.slice(0, 42)}%`,
      `#t=${T}#t=${T}`, // two
      `#t=${T}&t=${T2}`,
      `#t=${T}&x=1`,
      `#x=1&t=${T}`,
      `# t=${T}`,
      `#T=${T}`,
      `#token=${T}`,
      `#t==${T.slice(0, 42)}`,
      `#t=${T.slice(0, 42)}é`,
      `#t=${T.slice(0, 42)}\u0000`,
      `#t=<script>alert(1)</script>`,
      `#t=${'١'.repeat(43)}`, // arabic-indic digits: \d-like but not [0-9]
    ];
    for (const h of bad) {
      const { out, store } = run(h);
      expect(out, JSON.stringify(h)).toBeNull();
      expect(store.sets, JSON.stringify(h)).toEqual([]);
      expect(store.values(), JSON.stringify(h)).toEqual([]);
    }
  });

  it('E101 the token must come from the FRAGMENT only: a query string or the path never counts', () => {
    const store = new FakeStorage();
    const hist = new FakeHistory();
    expect(takeToken(fakeLoc('', '/', `?t=${T}`), asHistory(hist), store)).toBeNull();
    expect(takeToken(fakeLoc('', `/${T}`, ''), asHistory(hist), store)).toBeNull();
    expect(takeToken(fakeLoc('', '/', `?token=${T}`), asHistory(hist), store)).toBeNull();
    expect(store.sets).toEqual([]);
  });

  it('E101 a bad fragment does not wipe a good stored token (the stored one is the fallback), and nothing bad is stored', () => {
    const store = new FakeStorage();
    run(`#t=${T}`, store);
    const r = run(`#t=${T.slice(0, 20)}`, store);
    expect(r.out).toBe(T);
    expect(store.values()).toEqual([T]);
  });

  it('E101 a bad fragment is stripped from the address bar as well (it may be a mangled token)', () => {
    const { hist } = run(`#t=${T.slice(0, 20)}`);
    expect(hist.calls).toHaveLength(1);
    expect(String(hist.calls[0]?.url)).not.toContain('#');
  });

  it('D-W2 a tampered stored value (wrong length, junk, an object string) is ignored: null', () => {
    for (const v of ['', 'x', 'A'.repeat(42), 'A'.repeat(44), `${T} `, '{"t":"x"}', '<img src=x>', `${T.slice(0, 42)}+`]) {
      const store = new FakeStorage();
      run(`#t=${T}`, store); // learn which key the code uses
      const key = store.sets[0]?.[0] ?? '';
      expect(key).not.toBe('');
      store.setItem(key, v); // ... and tamper with that value
      const r = takeToken(fakeLoc(''), asHistory(new FakeHistory()), store);
      expect(r, JSON.stringify(v)).toBeNull();
    }
  });
});

describe('takeToken: a browser that fights back (never throws)', () => {
  it('a storage that throws on read: the fragment token still works, null without one', () => {
    const store = new FakeStorage();
    store.throwOn = { get: true, set: true };
    expect(() => run(`#t=${T}`, store)).not.toThrow();
    expect(run(`#t=${T}`, store).out).toBe(T); // kept in memory by the caller
    expect(run('', store).out).toBeNull();
  });

  it('a storage that throws on write (quota, blocked): the token is still returned and the fragment is still stripped', () => {
    const store = new FakeStorage();
    store.throwOn = { set: true };
    const r = run(`#t=${T}`, store);
    expect(r.out).toBe(T);
    expect(r.hist.calls).toHaveLength(1);
  });

  it('history.replaceState throwing does not lose the token', () => {
    const hist = new FakeHistory();
    hist.throws = true;
    const store = new FakeStorage();
    expect(takeToken(fakeLoc(`#t=${T}`), asHistory(hist), store)).toBe(T);
    expect(store.values()).toEqual([T]);
  });
});

describe('rule 4: the token is never logged', () => {
  it('rule 4 no console call mentions the token, in any branch (good, bad, throwing storage)', () => {
    const c = spyConsole(vi);
    try {
      const bad = new FakeStorage();
      bad.throwOn = { get: true, set: true, remove: true };
      for (const h of [`#t=${T}`, `#t=${T.slice(0, 10)}`, '', `#t=${T}#t=${T}`]) {
        run(h);
        run(h, bad);
      }
      clearToken(bad);
      expect(c.texts().filter((t) => t.includes(T))).toEqual([]);
      expect(c.calls()).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rule 4 the token goes into exactly one place, the storage that was passed in (never into the history URL or title)', () => {
    const { hist, store } = run(`#t=${T}`);
    expect(JSON.stringify(hist.calls)).not.toContain(T);
    expect(store.values()).toEqual([T]);
    expect(store.sets.map((s) => s[0])).toHaveLength(1);
    expect(store.sets[0]?.[0]).not.toContain(T); // not even as the key
  });
});

describe('clearToken (E102: the server restarted, the token is dead)', () => {
  it('E102 after clearToken nothing is left in the storage, and a reload (no fragment) gives null', () => {
    const store = new FakeStorage();
    run(`#t=${T}`, store);
    clearToken(store);
    expect(store.values()).toEqual([]);
    expect(run('', store).out).toBeNull();
  });

  it('E102 clearToken never throws (a storage that refuses) and is fine when nothing is stored', () => {
    const store = new FakeStorage();
    expect(() => clearToken(store)).not.toThrow();
    store.throwOn = { remove: true, get: true, set: true };
    expect(() => clearToken(store)).not.toThrow();
  });
});
