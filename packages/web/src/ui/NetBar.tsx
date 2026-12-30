import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { ConnState } from '../api/sse.ts';

/** the connection bar: live / connecting / down, in words as well as colour; a 429 (`sse.full`) reason is shown once, here */
export function NetBar(props: { lang: Lang; conn: ConnState; problem: string | null }) {
  const { lang } = props;
  return (
    <div className="net" data-testid="conn-bar" data-state={props.conn} role="status" aria-label={t(lang, 'ui.conn.label')}>
      <span className="dot" aria-hidden="true" />
      <span>{t(lang, `ui.conn.${props.conn}`)}</span>
      {props.problem !== null && <span className="why">{describe(lang, 'code', props.problem)}</span>}
    </div>
  );
}
