import { useEffect, useRef, useState } from 'react';
import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { newFixIds } from '../state/store.ts';
import type { AppState } from '../state/store.ts';

/**
 * 5.1b (3): the one `role=status` sentence for a fix attempt that arrived and was not seen. It only SAYS it: it opens no panel, picks no tab, moves no focus.
 * One arrival = one announcement. Two small states keep that apart:
 *  - `announced`: ids whose sentence was really shown (an id is added when it shows, not when it is scheduled). It is never shown again for these ids.
 *  - pending (`arrivals`, worked out on each change): unseen ids not in `announced`. They wait for the 80 ms timer; a refresh that cancels the timer just schedules them again.
 * A branch with NO pending id never shows the sentence again: when a pending attempt goes away before it was said, the line stays as it is (u21 r9, U21-05).
 * A second arrival while the first sentence is still there clears the line for a moment first, so the screen reader reads it again.
 * The text goes away once everything was seen. Returns the sentence (empty otherwise); it follows the language.
 */
export function useNewChangesSaid(state: Pick<AppState, 'fixes' | 'seenFixes'>, lang: Lang): string {
  const [said, setSaid] = useState(false); // a flag, not the text: the sentence follows the language
  const announced = useRef<Set<string>>(new Set());
  const saidNow = useRef(false);
  const fresh = newFixIds(state);
  const key = fresh.join('\u0000');
  useEffect(() => {
    if (fresh.length === 0) {
      saidNow.current = false;
      setSaid(false);
      return;
    }
    const arrivals = fresh.filter((id) => !announced.current.has(id)); // pending: not announced yet
    if (arrivals.length === 0) return; // nothing arrived: never say an old arrival again
    if (!saidNow.current) {
      for (const id of arrivals) announced.current.add(id);
      saidNow.current = true;
      setSaid(true);
      return;
    }
    setSaid(false);
    const timer = setTimeout(() => {
      for (const id of arrivals) announced.current.add(id);
      setSaid(true);
    }, 80);
    return () => clearTimeout(timer);
  }, [key]);
  return said ? t(lang, 'ui.changes.arrived') : '';
}
