import type { Ref } from 'react';
import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { PanelId } from '../state/store.ts';

/**
 * The tab on the left or right edge of the map that opens / closes one panel. A real button: `aria-expanded` and `aria-controls` tell the
 * state, the label is visible text (vertical). The Work tab shows a busy mark (icon + hidden text) while a job runs. 5.1b: `fresh` adds the "new" dot (aria-hidden) and the hidden word "baru" to the accessible name.
 */
export function EdgeTab(props: { lang: Lang; side: PanelId; open: boolean; busy?: boolean; fresh?: boolean; inert?: boolean; onToggle(): void; ref?: Ref<HTMLButtonElement> }) {
  const { lang, side } = props;
  const hint = t(lang, `ui.panel.${side}.hint`);
  return (
    <button
      ref={props.ref}
      type="button"
      className={side === 'work' ? 'edge edge-l' : 'edge edge-r'}
      data-testid={`edge-${side}`}
      data-busy={props.busy === true ? 'true' : undefined}
      aria-expanded={props.open}
      aria-controls={`panel-${side}`}
      inert={props.inert === true}
      title={hint}
      onClick={props.onToggle}
    >
      {props.busy === true && <span className="spin" aria-hidden="true" />}
      <span className="edge-t">{t(lang, `ui.panel.${side}.tab`)}</span>
      {props.fresh === true && <span className="newdot" data-testid={`edge-${side}-new`} aria-hidden="true" />}
      {props.fresh === true && <span className="sr"> {t(lang, 'ui.changes.new')}</span>}
      {props.busy === true && <span className="sr">{t(lang, 'ui.panel.busy')}</span>}
    </button>
  );
}
