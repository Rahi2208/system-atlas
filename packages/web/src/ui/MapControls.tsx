import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { OrientationChoice } from '../state/store.ts';

/** zoom, fit and the orientation toggle. Every control is a real button of at least 40 x 40 px. */
export function MapControls(props: { lang: Lang; used: 'horizontal' | 'vertical'; choice: OrientationChoice; onZoom(f: number): void; onFit(): void; onOrient(): void; disabled: boolean }) {
  const { lang } = props;
  const label = `${t(lang, 'map.orientation.label')}: ${t(lang, `map.orientation.${props.used}`)}`; // the layout IN USE, like a state
  return (
    <div className="map-controls" role="group" aria-label={t(lang, 'map.title')}>
      <button type="button" className="map-btn" disabled={props.disabled} data-testid="map-zoom-in" aria-label={t(lang, 'map.zoomIn')} title={t(lang, 'map.zoomIn')} onClick={() => props.onZoom(1.25)}>
        +
      </button>
      <button type="button" className="map-btn" disabled={props.disabled} data-testid="map-zoom-out" aria-label={t(lang, 'map.zoomOut')} title={t(lang, 'map.zoomOut')} onClick={() => props.onZoom(0.8)}>
        −
      </button>
      <button type="button" className="map-btn" disabled={props.disabled} data-testid="map-fit" aria-label={t(lang, 'map.fit')} title={t(lang, 'map.fit')} onClick={props.onFit}>
        ⤢
      </button>
      <button
        type="button"
        className="map-btn wide"
        disabled={props.disabled}
        data-testid="map-orient"
        aria-label={label}
        title={`${t(lang, 'map.orientation.label')}: ${t(lang, `map.orientation.${props.choice}`)}`}
        onClick={props.onOrient}
      >
        {label}
      </button>
    </div>
  );
}
