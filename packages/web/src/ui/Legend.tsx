import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { HealthIcon } from './MapNode.tsx';
import type { HealthState } from './MapNode.tsx';

const STATES: readonly HealthState[] = ['ok', 'slow', 'error', 'unseen', 'grey'];

/** the legend in words: every health word with its icon, the two kinds of finding badge, and what "dimmed" means */
export function Legend(props: { lang: Lang; /** no title of its own (the caller has a summary) */ bare?: boolean }) {
  const { lang } = props;
  return (
    <div className="map-legend" data-testid="map-legend">
      {props.bare !== true && <h3>{t(lang, 'map.legend.title')}</h3>}
      <ul>
        {STATES.map((s) => (
          <li key={s} className="lg-health" data-h={s}>
            <HealthIcon health={s} />
            {t(lang, `map.health.${s}`)}
          </li>
        ))}
        <li>
          <span className="lg-badge" data-source="rec" aria-hidden="true">
            1
          </span>
          {t(lang, 'map.legend.findingRec')}
        </li>
        <li>
          <span className="lg-badge" data-source="code" aria-hidden="true">
            1
          </span>
          {t(lang, 'map.legend.findingCode')}
        </li>
        <li>{t(lang, 'map.legend.dim')}</li>
      </ul>
    </div>
  );
}
