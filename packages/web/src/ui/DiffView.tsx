import type { FixesResponse } from '../api/schema.ts';
import { Safe } from './Safe.tsx';

type Diff = FixesResponse['fixes'][number]['diff'];
const SIGN = { ctx: ' ', add: '+', del: '-' } as const;

/**
 * The one-hunk diff of an attempt, as TEXT: every line is a text node inside its own block (no markup is ever built from it), bidi controls
 * are shown as visible marks by `Safe`, tabs and spaces are kept by the CSS (`white-space: pre`), and a long line scrolls inside the box.
 */
export function DiffView(props: { diff: Diff; testId: string; label: string }) {
  return (
    <div className="diff" data-testid={props.testId} role="group" aria-label={props.label} tabIndex={0}>
      {props.diff.map((l, i) => (
        <div key={i} className="dl" data-testid="fix-diff-line" data-kind={l.kind}>
          <Safe text={SIGN[l.kind] + l.text} />
        </div>
      ))}
    </div>
  );
}
