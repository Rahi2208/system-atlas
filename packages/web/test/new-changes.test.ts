import { afterEach, expect, it, vi } from 'vitest';
import type { AppState } from '../src/state/store.ts';
import { useNewChangesSaid } from '../src/ui/newChanges.ts';
import { attempt, fixesResponse } from './fix-helpers.ts';

// Model the hook's render and passive-effect cleanup without a browser.
const lifecycle = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  nextRef: 0,
  said: false,
  dependency: undefined as unknown,
  pending: undefined as (() => void) | undefined,
  cleanup: undefined as (() => void) | undefined,
}));

vi.mock('react', () => ({
  useRef(initial: unknown) {
    const index = lifecycle.nextRef++;
    return (lifecycle.refs[index] ??= { current: initial });
  },
  useState() {
    return [lifecycle.said, (said: boolean) => { lifecycle.said = said; }];
  },
  useEffect(effect: () => (() => void) | undefined, [dependency]: readonly unknown[]) {
    if (Object.is(lifecycle.dependency, dependency)) return;
    lifecycle.dependency = dependency;
    lifecycle.pending = () => {
      lifecycle.cleanup?.();
      lifecycle.cleanup = effect();
    };
  },
}));

function render(attempts: number[]): string {
  const state: Pick<AppState, 'fixes' | 'seenFixes'> = {
    fixes: { status: 'ready', data: fixesResponse(attempts.map((n) => attempt(n))), error: null },
    seenFixes: new Set(),
  };
  const commit = (): string => {
    lifecycle.nextRef = 0;
    return useNewChangesSaid(state, 'id');
  };
  commit();
  const effect = lifecycle.pending;
  lifecycle.pending = undefined;
  effect?.();
  return commit();
}

afterEach(() => {
  lifecycle.cleanup?.();
  lifecycle.refs.length = 0;
  lifecycle.nextRef = 0;
  lifecycle.said = false;
  lifecycle.dependency = undefined;
  lifecycle.pending = undefined;
  lifecycle.cleanup = undefined;
  vi.useRealTimers();
});

it('U21-04: announces the new attempt even when a refresh removes the previous attempt during the announcement delay', () => {
  vi.useFakeTimers();
  const sentence = 'Hasil perbaikan baru ada di tab Perubahan.';
  expect(render([])).toBe('');
  expect(render([1])).toBe(sentence);
  expect(render([2, 1])).toBe('');
  vi.advanceTimersByTime(20);
  render([2]);
  vi.advanceTimersByTime(200);
  expect(render([2])).toBe(sentence);
});

it('U21-05: does not announce an already announced attempt again when a pending attempt disappears', () => {
  vi.useFakeTimers();
  const sentence = 'Hasil perbaikan baru ada di tab Perubahan.';
  expect(render([])).toBe('');
  const firstAnnouncement = render([1]);
  const whilePending = render([2, 1]);
  vi.advanceTimersByTime(20);
  const afterRemoval = render([1]);
  vi.advanceTimersByTime(200);
  const liveRegion = [firstAnnouncement, whilePending, afterRemoval, render([1])];
  const announcements = liveRegion.filter((text, index) => text !== '' && text !== liveRegion[index - 1]);
  expect(announcements).toEqual([sentence]);
});
