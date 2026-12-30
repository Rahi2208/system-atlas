import type { Ref } from 'react';
import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { AppState, Store } from '../state/store.ts';
import { ArrowLeft } from './Icons.tsx';
import { Jobs } from './Jobs.tsx';

/** the left panel: the job buttons and their progress (`Jobs`, unchanged inside). Closed = `hidden` + `inert`, but it stays in the DOM. */
export function WorkPanel(props: { lang: Lang; state: AppState; store: Store; open: boolean; onClose(): void; ref?: Ref<HTMLElement>; backRef?: Ref<HTMLButtonElement> }) {
  const { lang, open } = props;
  return (
    <aside ref={props.ref} id="panel-work" className="pnl pl" data-testid="panel-work" data-open={open ? 'true' : 'false'} hidden={!open} inert={!open} aria-labelledby="panel-work-h">
      <div className="pnl-h">
        <button ref={props.backRef} type="button" className="pnav" data-testid="panel-work-back" aria-label={t(lang, 'ui.panel.backLabel')} onClick={props.onClose}>
          <ArrowLeft />
          {t(lang, 'ui.panel.back')}
        </button>
        <h2 id="panel-work-h">{t(lang, 'ui.panel.work.title')}</h2>
        <span className="pnav-sp" aria-hidden="true" />
      </div>
      <div className="pnl-b">
        <Jobs lang={lang} state={props.state} store={props.store} live={open} />
      </div>
    </aside>
  );
}
