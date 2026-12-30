// u18 (reviewer round 5): the E95 timeout message says what Chromium did through fixed fields only. No byte of its stderr or of a spawn
// error message is quoted: a POSIX name can hold a space, a quote and even a newline, so no line-based scrub can be trusted.
import { describe, expect, it } from 'vitest';
import { CHROME_WORDS, chromeWatch } from './chrome-note.ts';

const SECRET = 's3cr3t';
const NASTY = [
  `[1205/1:ERROR] cannot open /home/${SECRET} dir/a\n${SECRET} b/c.log: no such file\n`,
  `"exe":"C:\\\\Users\\\\${SECRET}\\\\chrome.exe"\r\n`,
  `'/tmp/it' ${SECRET}/x' sandbox`,
  `\\\\host name\\${SECRET}\\x\n`,
  'ü ç 日本\n',
];
const ALL = NASTY.join('');
const PIECES = [SECRET, 'home', 'Users', 'tmp', 'host', 'chrome.exe', 'c.log', 'ü', '日本'];
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORD = `(?:${CHROME_WORDS.map(escape).join('|')})`;
const SHAPE = new RegExp(
  `^chrome exit (?:null|-?\\d+), signal (?:null|SIG[A-Z0-9]+|other), spawn error (?:none|other|[A-Z0-9_]+), stderr \\d+ bytes / \\d+ lines, ` +
    `mentions \\[(?:${WORD}(?:, ${WORD})*)?\\] \\(stderr text is not quoted: it can hold machine paths\\)$`,
);

describe('u18 chromeWatch (E95 timeout note)', () => {
  it('quotes nothing from stderr, however the text is cut into chunks, and counts bytes and lines', () => {
    for (const size of [1, 2, 3, 7, 64, ALL.length]) {
      const w = chromeWatch();
      for (let i = 0; i < ALL.length; i += size) w.stderr(ALL.slice(i, i + size));
      const note = w.note(1, null);
      for (const piece of PIECES) expect(note, `size ${size}: ${note}`).not.toContain(piece);
      expect(note).toContain(`stderr ${Buffer.byteLength(ALL)} bytes / ${ALL.split('\n').length - 1} lines`);
      expect(note).toMatch(SHAPE);
    }
  });

  it('a spawn error gives its code only, never its message or path (both hold the exe path)', () => {
    const w = chromeWatch();
    w.spawnError(Object.assign(new Error(`spawn /home/${SECRET}/chrome ENOENT`), { code: 'ENOENT', path: `/home/${SECRET}/chrome` }));
    const note = w.note(null, null);
    expect(note).toContain('spawn error ENOENT');
    expect(note).not.toContain(SECRET);
    expect(note).toMatch(SHAPE);
    const odd = chromeWatch();
    odd.spawnError(Object.assign(new Error('x'), { code: `/home/${SECRET}` }));
    expect(odd.note(null, null)).toContain('spawn error other');
  });

  it('words from the fixed list are reported in list order, also when a chunk boundary splits one', () => {
    const w = chromeWatch();
    for (const c of ['... Permission den', 'ied ... No usable sand', 'box! ', 'SANDBOX again']) w.stderr(c);
    expect(w.note(null, null)).toContain('mentions [sandbox, permission denied]');
    const none = chromeWatch();
    none.stderr('all quiet\n');
    expect(none.note(0, null)).toContain('mentions []');
  });

  it('exit code and signal print only in their known shapes', () => {
    const w = chromeWatch();
    expect(w.note(-1, 'SIGKILL')).toMatch(/^chrome exit -1, signal SIGKILL, /);
    expect(w.note(Number.NaN, `SIG/home/${SECRET}` as NodeJS.Signals)).toMatch(/^chrome exit null, signal other, /);
    expect(w.note(Number.NaN, `SIG/home/${SECRET}` as NodeJS.Signals)).toMatch(SHAPE);
  });
});
