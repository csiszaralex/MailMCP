import { html } from '../../html.js';
import type { Texts } from '../texts/index.js';
import { icon, layout, type PageContext } from './layout.js';

/** Why the last attempt was refused, or why there is no way on from Google. */
export type SignInError =
  { kind: 'failed' } | { kind: 'blocked'; retryAfterSeconds: number } | { kind: 'google' };

function errorText(t: Texts, error: SignInError): string {
  switch (error.kind) {
    case 'failed':
      return t.signInFailed;
    case 'blocked':
      return t.signInBlocked(error.retryAfterSeconds);
    case 'google':
      return t.googleExpired;
  }
}

export function signInPage(ctx: PageContext, error: SignInError | null): string {
  const { t } = ctx;
  const why = error !== null && errorText(t, error);
  const body = html`<form method="post" action="/sign-in" class="signin">
    <h1>${t.signIn}</h1>
    ${why !== false && html`<p class="error" role="alert">${icon('warn')}<span>${why}</span></p>`}
    <div class="field">
      <label for="pw">${t.password}</label>
      <input
        id="pw"
        name="password"
        type="password"
        autocomplete="current-password"
        required
        autofocus
      />
    </div>
    <div class="field">
      <label for="code">${t.code}</label>
      <input
        id="code"
        name="totp"
        class="code"
        inputmode="numeric"
        autocomplete="one-time-code"
        pattern="[0-9]{6}"
        maxlength="6"
        title="${t.codeTip}"
        required
      />
    </div>
    <button class="btn primary">${t.signIn}</button>
  </form>`;
  return layout(ctx, t.signIn, body, { bare: true });
}
