import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { Safe } from './Safe.tsx';

/** an error as code + args, turned into text by the dictionary (an unknown code shows as the code itself); plain text nodes only */
export function ErrorBox(props: { lang: Lang; code: string; args: readonly (string | number)[] }) {
  return (
    <div className="alert" role="alert" data-testid="error-box" data-code={props.code}>
      <div className="wrap">
        <span className="t">{t(props.lang, 'ui.error.title')}</span>
        <Safe text={describe(props.lang, 'code', props.code, props.args)} />
      </div>
    </div>
  );
}
