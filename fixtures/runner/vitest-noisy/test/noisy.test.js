import { expect, it } from 'vitest';

// About 20 MiB on stdout, in 1 MiB pieces. The runner must cap what it keeps and still finish.
it('prints a lot', () => {
  const line = 'x'.repeat(1023) + '\n';
  const piece = line.repeat(1024); // 1 MiB
  for (let i = 0; i < 20; i++) process.stdout.write(piece);
  expect(true).toBe(true);
});
