import { html } from '../../html.js';
import { CALLBACK_PATH } from '../google-sign-in.js';
import { documentHead, type PageContext } from './layout.js';

/**
 * Sends the answer of Google on as a POST of this origin, which brings the session cookie (D80).
 * It is no layout() page: that one writes the address of the request, with the code in it, into the
 * language switch. google-callback.js sends the form at once; the button is for a browser without
 * JavaScript.
 */
export function googleCallbackPage(
  { t, language, theme }: Pick<PageContext, 't' | 'language' | 'theme'>,
  fields: readonly (readonly [string, string])[],
): string {
  const page = html`<html lang="${language}" ${theme !== null && html`data-theme="${theme}"`}>
    ${documentHead(t.authGoogle, 'google-callback.js')}
    <body>
      <main class="bare">
        <form method="post" action="${CALLBACK_PATH}" class="signin">
          <h1>${t.authGoogle}</h1>
          ${fields.map(
            ([name, value]) => html`<input type="hidden" name="${name}" value="${value}" />`,
          )}
          <button class="btn primary">${t.googleContinue}</button>
        </form>
      </main>
    </body>
  </html>`;
  return `<!doctype html>${page.text}`;
}
