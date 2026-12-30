// M4.3c u23 (C12): every `ui.flows.*` key "Alur yang direkam" can ask for exists in id, en and es, with the same placeholders; the dynamic ones are listed here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB } from './helpers.ts';

const read = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const dict = { id: read('id'), en: read('en'), es: read('es') } as const;
const src = readFileSync(join(WEB, 'src', 'ui', 'RecordedFlows.tsx'), 'utf8');
const literal = [...src.matchAll(/'(ui\.flows\.[A-Za-z.]+)'/g)].map((m) => m[1]!);
const dynamic = [
  ...['isolation', 'network', 'guard', 'guard.some', 'sandbox', 'truncated'].map((k) => `ui.flows.honest.${k}`),
  ...['click', 'submit', 'navigate', 'load'].map((k) => `ui.flows.kind.${k}`),
  ...['ok', 'bad', 'neutral'].map((k) => `ui.flows.status.${k}`),
  ...['ok', 'error'].map((k) => `ui.flows.step.${k}`),
  ...['trace', 'time'].map((k) => `ui.flows.link.${k}`),
  ...['noFlow', 'notInGraph'].map((k) => `ui.flows.nomap.${k}`),
];
const keys = [...new Set([...literal, ...dynamic])];
const holes = (s: string): string[] => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort();

describe('the "Alur yang direkam" dictionary', () => {
  it('the source asks for keys (the scan found them)', () => {
    expect(literal.length).toBeGreaterThan(10);
  });
  for (const l of ['id', 'en', 'es'] as const) {
    it(`${l}: every key exists and is not empty`, () => {
      for (const k of keys) expect(dict[l][k], `${l} ${k}`).toBeTypeOf('string');
      for (const k of keys) expect(dict[l][k]!.length, `${l} ${k}`).toBeGreaterThan(0);
    });
    it(`${l}: no ui.flows key is left unused`, () => {
      const all = Object.keys(dict[l]).filter((k) => k.startsWith('ui.flows.'));
      expect(all.filter((k) => !keys.includes(k))).toEqual([]);
    });
  }
  it('the same placeholders in the three languages', () => {
    for (const k of keys) {
      expect(holes(dict.en[k]!), k).toEqual(holes(dict.id[k]!));
      expect(holes(dict.en[k]!), k).toEqual(holes(dict.es[k]!));
    }
  });
});
