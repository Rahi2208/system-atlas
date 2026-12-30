// Dev script (not the real CLI): pnpm analyze <dir>
// Prints { graph, diagnostics, stats } as JSON. Exit code 0 unless AtlasError.
import { analyze, AtlasError } from './index.ts';

const dir = process.argv[2];
if (!dir) {
  process.stderr.write('usage: pnpm analyze <dir>\n');
  process.exit(2);
}

try {
  const result = await analyze({ rootDir: dir });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (err) {
  if (err instanceof AtlasError) {
    process.stderr.write(`${err.code}: ${err.message}\n`);
    process.exit(1);
  }
  throw err;
}
