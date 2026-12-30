import type { ReactNode } from 'react';
import { LANGS, t as tr } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { Theme } from '../theme.ts';
import { Mark, Moon, Sun } from './Icons.tsx';
import { Safe, mark } from './Safe.tsx';

// language names are shown in their own language (never translated)
const NAMES: Record<Lang, string> = { id: 'Bahasa Indonesia', en: 'English', es: 'Español' };

export function TopBar(props: { lang: Lang; onLang(l: Lang): void; theme: Theme; onTheme(): void; project: string | null; connection?: ReactNode }) {
  const { lang, theme } = props;
  const t = (key: string): string => tr(lang, key);
  const themeLabel = theme === 'dark' ? t('ui.theme.toLight') : t('ui.theme.toDark');
  return (
    <header className="top">
      <div className="top-l">
        <span className="word">
          <Mark />
          {t('ui.brand')}
        </span>
        {props.project !== null && (
          <span className="proj ell" title={mark(props.project)} aria-label={`${t('ui.project')}: ${mark(props.project)}`}>
            <Safe text={props.project} />
          </span>
        )}
        {props.connection}
      </div>
      <div className="top-r">
        <label className="sr" htmlFor="lang-select">
          {t('ui.lang')}
        </label>
        <select
          id="lang-select"
          className="sel"
          data-testid="lang-select"
          value={lang}
          onChange={(e) => {
            const v = e.target.value;
            const next = LANGS.find((l) => l === v);
            if (next !== undefined) props.onLang(next);
          }}
        >
          {LANGS.map((l) => (
            <option key={l} value={l}>
              {NAMES[l]}
            </option>
          ))}
        </select>
        <button type="button" className="iconbtn" data-testid="theme-toggle" aria-label={themeLabel} title={themeLabel} onClick={props.onTheme}>
          {theme === 'dark' ? <Sun /> : <Moon />}
        </button>
      </div>
    </header>
  );
}
