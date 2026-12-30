import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/.system-atlas/**', 'fixtures/**', 'docs/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  // M4.3a rule 1: the web UI renders text nodes only. These APIs turn a string into markup, script or a URL, so none of them may appear in
  // `packages/web/src` (a test also greps the source and the built bundle). Anything from the API is untrusted data.
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      'no-eval': 'error',
      'no-new-func': 'error',
      'no-implied-eval': 'error',
      'no-restricted-syntax': [
        'error',
        { selector: 'JSXAttribute[name.name=/^(dangerouslySetInnerHTML|srcDoc)$/i]', message: 'Rule 1: no raw HTML. Render text nodes.' },
        { selector: 'MemberExpression[property.name=/^(innerHTML|outerHTML|insertAdjacentHTML|insertAdjacentElement|insertAdjacentText|setHTMLUnsafe|parseHTMLUnsafe)$/]', message: 'Rule 1: no markup from strings. Use React elements or textContent.' },
        { selector: 'MemberExpression[computed=true][property.value=/^(innerHTML|outerHTML|insertAdjacentHTML|insertAdjacentElement|insertAdjacentText|setHTMLUnsafe|parseHTMLUnsafe)$/]', message: 'Rule 1: no markup from strings.' },
        { selector: 'Property[key.name=/^(innerHTML|outerHTML|setHTMLUnsafe|parseHTMLUnsafe)$/][parent.type="ObjectPattern"]', message: 'Rule 1: no destructuring of markup APIs.' },
        { selector: 'Property[key.value=/^(innerHTML|outerHTML|setHTMLUnsafe|parseHTMLUnsafe)$/][parent.type="ObjectPattern"]', message: 'Rule 1: no destructuring of markup APIs.' },
        { selector: 'CallExpression[callee.type="MemberExpression"][callee.object.name="document"][callee.property.name=/^write(ln)?$/]', message: 'Rule 1: no document.write.' },
        { selector: 'Literal[value=/^\\s*(javascript|data|vbscript):/i]', message: 'Rule 1: no javascript:, data: or vbscript: URL.' },
        { selector: 'TemplateElement[value.raw=/^\\s*(javascript|data|vbscript):/i]', message: 'Rule 1: no javascript:, data: or vbscript: URL.' },
        { selector: 'JSXAttribute[name.name=/^(href|src|action|formAction|srcSet|xlinkHref|poster)$/][value.type="JSXExpressionContainer"]', message: 'Rule 1: an href or src is never built from data.' },
        { selector: 'NewExpression[callee.name="DOMParser"], CallExpression[callee.property.name="createContextualFragment"]', message: 'Rule 1: no HTML parsing.' },
      ],
    },
  },
);
