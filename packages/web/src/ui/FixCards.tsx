import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { describeHeld, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { isTerminal } from '../state/jobs.ts';
import { hasChanges } from '../state/store.ts';
import type { AppState, Store } from '../state/store.ts';
import { ApplyDialog } from './ApplyDialog.tsx';
import { DiffView } from './DiffView.tsx';
import { ErrorBox } from './ErrorBox.tsx';
import { Safe } from './Safe.tsx';

/**
 * The fix attempts of this session (from the server, newest first): one card each with the result, the candidate, the file, the reasons
 * it was held back and the diff as text; a verified one has "Terapkan", which opens the confirmation. After a successful Apply the result
 * card shows the new branch and the two git commands as text to copy (they are never run).
 */
export function FixCards(props: { lang: Lang; state: AppState; store: Store }) {
  const { lang, state, store } = props;
  const slot = state.fixes;
  const list = slot?.data?.fixes ?? [];
  const [open, setOpen] = useState<string | null>(null);
  const [resultFocus, setResultFocus] = useState(0);
  /** the attempt whose dialog was just cancelled: its button gets the focus back as soon as the dialog is gone */
  const [back, setBack] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const openRef = useRef<string | null>(null);
  openRef.current = open;
  const applied = state.applyResult ?? null;
  const applyError = state.applyError ?? null;
  const busy = (state.applyBusy ?? null) !== null;
  const jobRunning = state.job !== null && !isTerminal(state.job.status);
  useEffect(() => {
    if (resultFocus > 0) result.current?.focus();
  }, [resultFocus]);

  // The target (`back`) is kept until the opener can take the focus (it is disabled while an Apply or a job runs), then the focus moves there ONCE.
  // It is dropped without moving anything when the user already put the focus elsewhere, or when the button is gone.
  useLayoutEffect(() => {
    if (back === null) return;
    const el = opener(back);
    const now = document.activeElement;
    if (el === undefined || (now !== null && now !== document.body)) {
      setBack(null);
      return;
    }
    if (el.matches(':disabled')) return; // wait: this effect runs again when `busy` / `jobRunning` change
    el.focus();
    setBack(null);
  }, [back, busy, jobRunning, list]);
  // the user moved the focus by themselves while the target was waiting: forget it
  useEffect(() => {
    if (back === null) return;
    const drop = (): void => setBack(null);
    document.addEventListener('focusin', drop);
    return () => document.removeEventListener('focusin', drop);
  }, [back]);
  const opener = (id: string): HTMLElement | undefined =>
    [...(root.current?.querySelectorAll<HTMLElement>('[data-testid=fix-apply]') ?? [])].find((b) => b.dataset['attempt'] === id);
  const close = (id: string): void => {
    setOpen(null);
    if (applied === null) store.clearApply(); // keep the result card; otherwise the error of this dialog goes away with it
    setBack(id); // the focus goes back to the button that opened the dialog, right after the dialog is gone
  };
  const confirm = (id: string): void => {
    void store.apply(id).then(() => {
      const s = store.getState();
      if (openRef.current !== id || (s.applyError ?? null) !== null || s.applyResult?.attemptId !== id) return;
      setOpen(null);
      setResultFocus((n) => n + 1);
    });
  };

  if (!hasChanges(state)) return null; // the same rule that decides whether the Perubahan tab exists

  const openAttempt = open === null ? undefined : list.find((a) => a.id === open);
  return (
    <section ref={root} className="panel stack" data-testid={list.length > 0 ? 'fixes' : 'fixes-error'} aria-label={t(lang, 'ui.fix.title')}>
      {slot?.status === 'error' && slot.error !== null && <ErrorBox lang={lang} code={slot.error.code} args={slot.error.args} />}
      {list.length > 0 && (
        <>
          <h2>{t(lang, 'ui.fix.title')}</h2>
          {applied !== null && (
            <div ref={result} tabIndex={-1} className="applied" role="region" aria-label={t(lang, 'ui.apply.resultTitle')} data-testid="apply-result">
              <h3>{t(lang, 'ui.apply.resultTitle')}</h3>
              <p className="kv">
                <span className="mu">{t(lang, 'ui.apply.branch')}</span> <code data-testid="apply-result-branch">{applied.branch}</code>
              </p>
              <p className="kv">
                <span className="mu">{t(lang, 'ui.apply.commit')}</span> <code className="wrap" data-testid="apply-result-commit">{applied.commit}</code>
              </p>
              <p className="small">{t(lang, 'ui.apply.cmdHint')}</p>
              <code className="cmd" data-testid="apply-result-merge">
                {t(lang, 'ui.apply.merge', [applied.branch])}
              </code>
              <code className="cmd" data-testid="apply-result-switch">
                {t(lang, 'ui.apply.switch', [applied.branch])}
              </code>
              {applied.identity === 'fallback' && (
                <p className="reason small" data-testid="apply-fallback-note">
                  {t(lang, 'ui.apply.fallbackNote')}
                </p>
              )}
            </div>
          )}
          <ul className="fixlist">
            {list.map((a) => (
              <li key={a.id} className="fixcard" data-testid="fix-attempt" data-result={a.result} data-attempt={a.id} data-candidate={a.candidateId}>
                <div className="fixhead">
                  <span className="badge" data-k={a.result} data-testid="fix-result">
                    {t(lang, `ui.fix.result.${a.result}`)}
                  </span>
                  <span className="fixcand" data-testid="fix-candidate">
                    <Safe text={t(lang, `ui.fix.candidate.${a.candidateId}`)} />
                  </span>
                </div>
                <p className="fwhere wrap" data-testid="fix-file">
                  <Safe text={a.file} />
                </p>
                {a.heldBecause.length > 0 && (
                  <div className="fsec">
                    <h3>{t(lang, 'ui.fix.heldTitle')}</h3>
                    <ul>
                      {a.heldBecause.map((h, i) => (
                        <li key={i} className="heldreason" data-testid="fix-held-reason" data-code={h.split(':', 1)[0]}>
                          <Safe text={describeHeld(lang, h)} />
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {a.diff.length > 0 && <DiffView diff={a.diff} testId="fix-diff" label={t(lang, 'ui.fix.diff')} />}
                {a.result === 'verified' && (
                  <div className="factions">
                    <button
                      type="button"
                      className="btn pri sm"
                      data-testid="fix-apply"
                      data-attempt={a.id}
                      disabled={busy || jobRunning}
                      onClick={() => {
                        if (applied === null) store.clearApply();
                        setOpen(a.id);
                      }}
                    >
                      {t(lang, 'ui.fix.apply')}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {/* the confirmation lives outside the panel (a panel that closes or slides must never take it along): a portal to <body> */}
      {openAttempt !== undefined &&
        createPortal(
          <ApplyDialog
            lang={lang}
            attempt={openAttempt}
            busy={busy}
            error={applyError !== null && applyError.attemptId === openAttempt.id ? { code: applyError.code, args: applyError.args } : null}
            onConfirm={() => confirm(openAttempt.id)}
            onCancel={() => close(openAttempt.id)}
          />,
          document.body,
        )}
    </section>
  );
}
