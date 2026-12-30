#!/usr/bin/env node
import { run } from './cli.ts';

// the reader of stdout went away (`| head -1`): not a crash
process.stdout.on('error', () => undefined);

const code = await run(process.argv.slice(2), { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
// let the last lines reach the terminal, then leave even when a handle (stdin, a browser child) is still open
process.exitCode = code;
await new Promise<void>((ok) => process.stdout.write('', () => ok()));
process.exit(code);
