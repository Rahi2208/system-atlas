import type { FixAttempt } from '@system-atlas/schema';

/** attempts kept per session (E215); the oldest one goes first, and its text goes with it */
export const MAX_ATTEMPTS = 50;

interface Entry {
  attempt: FixAttempt;
  /** stays on the server, never in a response, an event or a log line (F3/E214) */
  newText: string;
  baseSha256: string;
  /** the rule of the finding the attempt was made for (goes into the commit message by the library) */
  ruleId: string;
  /** the branch of a successful Apply (F7) */
  appliedBranch?: string;
}

/** The attempts of this session, in memory only. Entries are stored when an attempt ends, so a cancel keeps the earlier ones. */
export class FixStore {
  private readonly entries: Entry[] = [];

  add(out: { attempt: FixAttempt; newText: string; baseSha256: string }, ruleId: string): void {
    this.entries.push({ attempt: out.attempt, newText: out.newText, baseSha256: out.baseSha256, ruleId });
    while (this.entries.length > MAX_ATTEMPTS) this.entries.shift();
  }

  /** newest first; only the public part of each attempt */
  list(): FixAttempt[] {
    return this.entries.map((e) => e.attempt).reverse();
  }

  get(id: string): Readonly<Entry> | undefined {
    return this.entries.find((e) => e.attempt.id === id);
  }

  /** F7: remember that this attempt became a branch, so the next Apply of it is `apply.done` without calling git again */
  markApplied(id: string, branch: string): void {
    const e = this.entries.find((x) => x.attempt.id === id);
    if (e) e.appliedBranch = branch;
  }
}
