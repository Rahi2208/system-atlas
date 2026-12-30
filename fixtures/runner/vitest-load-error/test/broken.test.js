import { expect, it } from 'vitest';
import { nothing } from './does-not-exist.js';

it('never runs', () => {
  expect(nothing).toBe(1);
});
