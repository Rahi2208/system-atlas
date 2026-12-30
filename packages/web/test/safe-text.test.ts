import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { mark, safeText } from '../src/ui/Safe.tsx';

it('keeps ordinary double hyphens as text but wraps standalone flags', () => {
  for (const text of ['a--b', '---trust', '--', 'src/one-two.ts']) expect(safeText(text)).toBe(text);
  expect(renderToStaticMarkup(safeText('run --trust now'))).toBe('run <code class="nw">--trust</code> now');
});

it('isolates every bidi control even alongside a flag and marks it in the tooltip', () => {
  for (const control of '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200e\u200f\u061c') {
    const text = `left${control}right`;
    expect(typeof safeText(text)).not.toBe('string');
    expect(mark(text)).not.toContain(control);
    const html = renderToStaticMarkup(safeText(`${text} --trust`));
    expect(html).toContain(`<bdi class="bidi-raw" aria-hidden="true">${control}</bdi>`);
    expect(html).toContain(mark(control));
    expect(html).toContain('<code class="nw">--trust</code>');
  }
});
