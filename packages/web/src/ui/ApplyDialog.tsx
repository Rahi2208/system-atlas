import { useEffect, useId, useRef } from 'react';
import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { FixesResponse } from '../api/schema.ts';
import type { CodeArgs } from '../state/store.ts';
import { DiffView } from './DiffView.tsx';
import { Safe } from './Safe.tsx';

type Attempt = FixesResponse['fixes'][number];
const FOCUSABLE = 'button:not([disabled]), [tabindex="0"]';

/**
 * The Apply confirmation (E217): a modal dialog that names the branch rule, says the working files are not changed, shows the diff and the
 * two git commands as text, and sends NOTHING until "confirm". Focus starts on Cancel, Tab stays inside, Escape cancels. The parent returns
 * focus to the button that opened it. An Apply error is shown here, inside the open dialog.
 */
export function ApplyDialog(props: { lang: Lang; attempt: Attempt; busy: boolean; error: CodeArgs | null; onConfirm(): void; onCancel(): void }) {
  const { lang, attempt } = props;
  const root = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useEffect(() => {
    cancel.current?.focus();
  }, []);
  // a focus that lands outside (a click on the page behind, a script) is pulled back in
  useEffect(() => {
    const pull = (e: FocusEvent): void => {
      const el = root.current;
      if (el !== null && e.target instanceof Node && !el.contains(e.target)) cancel.current?.focus();
    };
    document.addEventListener('focusin', pull);
    return () => document.removeEventListener('focusin', pull);
  }, []);
  // Escape and Tab are heard on the document (capture phase) while the dialog is mounted, so they work even when the focus is on <body>
  // (a click on the git command text or the backdrop, or the Confirm button went disabled and the focus fell). The listener is removed on unmount.
  const cancelNow = useRef(props.onCancel);
  cancelNow.current = props.onCancel; // always the latest callback, no stale closure
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation(); // the page behind (the map's Escape) never sees it
        cancelNow.current();
        return;
      }
      if (e.key !== 'Tab' || root.current === null) return;
      const items = [...root.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) return;
      const now = document.activeElement;
      const inside = now !== null && root.current.contains(now);
      if (e.shiftKey && (now === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (now === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);
  const merge = t(lang, 'ui.apply.merge', ['atlas/fix-N']);
  const sw = t(lang, 'ui.apply.switch', ['atlas/fix-N']);
  return (
    <div className="overlay">
      <div ref={root} className="dlg" role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="apply-dialog">
        <div className="dlg-body">
          <h2 id={titleId}>{t(lang, 'ui.apply.title')}</h2>
          <p className="dlg-p" data-testid="apply-branch-rule">
            {t(lang, 'ui.apply.branchRule')}
          </p>
          <p className="dlg-p" data-testid="apply-safe-note">
            {t(lang, 'ui.apply.safeNote')}
          </p>
          <p className="dlg-p mono wrap small">
            <Safe text={attempt.file} />
          </p>
          <DiffView diff={attempt.diff} testId="apply-diff" label={t(lang, 'ui.fix.diff')} />
          <p className="dlg-p small">{t(lang, 'ui.apply.cmdHint')}</p>
          <code className="cmd" data-testid="apply-cmd-merge">
            {merge}
          </code>
          <code className="cmd" data-testid="apply-cmd-switch">
            {sw}
          </code>
          {props.error !== null && (
            <div className="alert" role="alert" data-testid="apply-error" data-code={props.error.code}>
              <div className="wrap">
                <Safe text={describe(lang, 'code', props.error.code, props.error.args)} />
              </div>
            </div>
          )}
        </div>
        <div className="dlg-foot">
          <button ref={cancel} type="button" className="btn" data-testid="apply-cancel" onClick={props.onCancel}>
            {t(lang, 'ui.apply.cancel')}
          </button>
          <button type="button" className="btn pri" data-testid="apply-confirm" disabled={props.busy} onClick={props.onConfirm}>
            {t(lang, 'ui.apply.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
