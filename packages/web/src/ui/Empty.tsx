import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';

/** no findings: says what was checked (only rule 204) and what was not (without a recording a finding is only a guess) */
export function Empty(props: { lang: Lang }) {
  return (
    <p className="empty" data-testid="empty-findings">
      {t(props.lang, 'ui.findings.empty')}
    </p>
  );
}

export function Loading(props: { lang: Lang }) {
  return (
    <p className="loading" data-testid="findings-loading" role="status">
      <span className="spin" aria-hidden="true" />
      {t(props.lang, 'ui.findings.loading')}
    </p>
  );
}
