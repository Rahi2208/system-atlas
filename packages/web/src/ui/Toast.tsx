import { useEffect, useRef } from 'react';
import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { CodeArgs } from '../state/store.ts';
import { Safe } from './Safe.tsx';

// a calm message is not an error: the job was busy, or it had already finished
const CALM = new Set(['job.busy', 'job.finished']);
const CALM_MS = 6000;

/** one message at a time (the store's `notice`): translated code + args. A calm one goes away by itself after 6 s; an error stays until dismissed or the next action */
export function Toast(props: { lang: Lang; notice: CodeArgs | null; onDismiss(): void }) {
  const n = props.notice;
  const calm = n !== null && CALM.has(n.code);
  // R4-5: the timer belongs to the NOTICE (its identity), not to the store: other store updates and a new `onDismiss` function never restart it
  const dismiss = useRef(props.onDismiss);
  dismiss.current = props.onDismiss;
  useEffect(() => {
    if (!calm) return undefined;
    const id = setTimeout(() => dismiss.current(), CALM_MS);
    return () => clearTimeout(id);
  }, [n, calm]);
  if (n === null) return null;
  const level = calm ? 'info' : 'error';
  return (
    <div className="toast" data-testid="toast" data-level={level} role={level === 'error' ? 'alert' : 'status'}>
      <span className="msg">
        <Safe text={describe(props.lang, 'code', n.code, n.args)} />
      </span>
      <button type="button" onClick={props.onDismiss} aria-label={t(props.lang, 'ui.notice.dismiss')} title={t(props.lang, 'ui.notice.dismiss')}>
        ×
      </button>
    </div>
  );
}
