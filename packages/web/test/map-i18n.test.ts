// M4.3b tests-first: spec behaviour 12 / E114 extended: the new map keys exist in id, en and es, with the same placeholders, and the Indonesian words the spec quotes.
// Key names are pinned here (03-tests.md F-I1): the planner's spec lists the GROUPS of keys (tier names, 11 node kinds, health words, legend, controls, panel, flow picker,
// empty/error/too-big states, status announcements), not the names, so the names are the tester's, in the `map.*` namespace (+ two `ui.finding.*` keys).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NODE_KINDS } from '@system-atlas/schema';
import { describe as describeCode, format, translate } from '../src/i18n/index.ts';
import { WEB } from './helpers.ts';

const read = (lang: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${lang}.json`), 'utf8'));
const dict = { id: read('id'), en: read('en'), es: read('es') } as const;
const LANGS = ['id', 'en', 'es'] as const;
const placeholders = (s: string): string[] => [...new Set([...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]!))].sort();

const HEALTH = ['ok', 'slow', 'error', 'unseen', 'grey'];
/** key -> how many placeholders ({0}..{n-1}) every language must have */
const KEYS: Record<string, number> = {
  'map.title': 0,
  'map.region': 0, // aria-label of the map region
  'map.loading': 0,
  'map.empty': 0, // zero nodes / graph.empty wording
  'map.noFlows': 0, // "tidak ada alur terbaca"
  'map.tooBig': 1, // {0} = node count
  'map.skipped': 2, // {0} = skipped edges, {1} = duplicate nodes (the one line in "Catatan")
  'map.tier.other': 1, // "Tingkat {0}"
  ...Object.fromEntries([0, 1, 2, 3, 4, 5].map((n) => [`map.tier.${n}`, 0])),
  ...Object.fromEntries(NODE_KINDS.map((k) => [`map.kind.${k}`, 0])),
  ...Object.fromEntries(HEALTH.map((h) => [`map.health.${h}`, 0])),
  'map.node.aria': 4, // {0} title, {1} kind word, {2} health word, {3} number of findings
  'map.node.findings': 1,
  'map.badge.rec': 1, // the finding badge on a node, seen at runtime ({0} = count)
  'map.badge.code': 1, // ... a guess from the code
  'map.legend.title': 0,
  'map.legend.findingRec': 0,
  'map.legend.findingCode': 0,
  'map.legend.dim': 0,
  'map.zoomIn': 0,
  'map.zoomOut': 0,
  'map.fit': 0,
  'map.orientation.label': 0,
  'map.orientation.auto': 0,
  'map.orientation.horizontal': 0,
  'map.orientation.vertical': 0,
  'map.panel.title': 0,
  'map.panel.none': 0,
  'map.panel.kind': 0,
  'map.panel.file': 0,
  'map.panel.health': 0,
  'map.panel.hits': 1,
  'map.panel.p95': 1,
  'map.panel.flows': 0,
  'map.panel.findings': 0,
  'map.panel.close': 0,
  'map.flow.label': 0,
  'map.flow.all': 0,
  'map.flow.steps': 0,
  'map.flow.step': 4, // {0} number, {1} from title, {2} to title, {3} label
  'map.status.node': 1,
  'map.status.cleared': 0,
  'map.status.flow': 1,
  'map.status.flowAll': 0,
  'map.status.nodeGone': 1,
  'map.status.flowGone': 1,
  'ui.finding.showOnMap': 0, // "lihat di peta"
  'ui.finding.showOnMapDisabled': 0, // the reason the button is disabled (finding whose node is not in the graph)
};

describe('M4.3b i18n completeness', () => {
  it('E114 every new map key exists in id, en and es, is a non-empty trimmed string, and has the same placeholders in all three languages', () => {
    const missing: string[] = [];
    for (const [k, n] of Object.entries(KEYS)) {
      for (const l of LANGS) {
        const v = dict[l][k];
        if (typeof v !== 'string' || v.trim() === '') {
          missing.push(`${l}:${k}`);
          continue;
        }
        expect(v, `${l}:${k} stray spaces`).toBe(v.trim());
        expect(placeholders(v), `${l}:${k} placeholders`).toEqual(Array.from({ length: n }, (_, i) => String(i)));
      }
    }
    expect(missing, 'keys missing or empty').toEqual([]);
  });

  it('E114 the three files still have exactly the same keys (a key added to one language only fails)', () => {
    expect(Object.keys(dict.en).sort()).toEqual(Object.keys(dict.id).sort());
    expect(Object.keys(dict.es).sort()).toEqual(Object.keys(dict.id).sort());
  });

  it('spec words in Indonesian: "dibaca dari kode saja" (grey), "tidak ada alur terbaca", "lihat di peta", "Tingkat n", "semua alur"; the too-big message names the count and points to the findings list', () => {
    expect(dict.id['map.health.grey']).toBe('dibaca dari kode saja');
    expect(dict.id['map.noFlows']).toBe('tidak ada alur terbaca');
    expect(dict.id['ui.finding.showOnMap']).toBe('lihat di peta');
    expect(dict.id['map.flow.all']).toBe('semua alur');
    expect(format(dict.id['map.tier.other']!, [7])).toBe('Tingkat 7');
    expect(format(dict.id['map.tooBig']!, [401])).toContain('401');
    expect(dict.id['map.tooBig']).toContain('peta terlalu besar');
  });

  it('the node kinds are named for all 11 kinds of the schema, and every health word differs from the others inside a language (no information by one word that two states share)', () => {
    expect(NODE_KINDS).toHaveLength(11);
    for (const l of LANGS) {
      const words = ['ok', 'slow', 'error', 'unseen'].map((h) => dict[l][`map.health.${h}`]);
      expect(new Set(words).size, `${l} health words`).toBe(4);
      const kinds = NODE_KINDS.map((k) => dict[l][`map.kind.${k}`]);
      expect(new Set(kinds).size, `${l} kind names`).toBe(11);
    }
  });

  it('through the real lookup: translate() finds the new keys, and describe() of an unknown tier falls back to the code (never markup from args)', () => {
    for (const l of LANGS) {
      expect(translate(l, 'map.fit')).toBe(dict[l]['map.fit']);
      expect(translate(l, 'map.tier.other', ['<img src=x>'])).toContain('<img src=x>'); // it is text; React escapes it
    }
    expect(describeCode('en', 'code', 'map.nonexistent', ['<b>'])).toBe('map.nonexistent');
  });
});
