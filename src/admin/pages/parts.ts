import { NAME_MAX_CHARS } from '../../config/names.js';
import type { FieldError } from '../../config/registry.js';
import { html, type SafeHtml } from '../../html.js';
import type { GrantRow } from '../../store/grant-store.js';
import { clientName } from '../client-names.js';
import type { Texts } from '../texts/index.js';
import { icon } from './layout.js';

/** Markup for more than one page of the admin interface. */

/** The three slots for read, draft and send; site.css draws them from the data attributes. */
export function reachBar(own: number, limit = 3): SafeHtml {
  return html`<span
    class="reach"
    aria-hidden="true"
    data-own="${own}"
    data-limit="${limit}"
    data-eff="${Math.min(own, limit)}"
    ><i>${icon('eye')}</i><i>${icon('pen')}</i><i>${icon('mail')}</i></span
  >`;
}

/** Copies a public URL; works with site.js only. */
export function copyButton(t: Texts, url: string): SafeHtml {
  return html`<button
    type="button"
    class="btn small icononly"
    data-copy="${url}"
    aria-label="${t.copyAria(url)}"
    title="${t.copyTip}"
  >
    ${icon('copy')}
  </button>`;
}

/** Where the owner can take the access back; the server never does (D86). */
export function googleRevoke(t: Texts): SafeHtml {
  return html`${t.googleRevoke}
    <a href="https://myaccount.google.com/connections" target="_blank" rel="noreferrer"
      >myaccount.google.com/connections</a
    >`;
}

export interface Confirm {
  /** Unique on the page; a button with data-dialog="<id>" opens it. */
  id: string;
  title: string;
  body: SafeHtml;
  /** Where the confirmation posts to. */
  action: string;
  verb: string;
  /** Posted as `back`. */
  back?: string;
  /** Sent in the background, without leaving the page. */
  live?: boolean;
}

export function confirmDialog(t: Texts, confirm: Confirm): SafeHtml {
  const { id, title, body, action, verb, back = '/', live = false } = confirm;
  return html`<dialog id="${id}" aria-labelledby="${id}-t">
    <h2 id="${id}-t">${title}</h2>
    ${body}
    <form method="post" action="${action}" ${live && html`data-live`}>
      <input type="hidden" name="back" value="${back}" />
      <button type="button" class="btn" data-close autofocus>${t.cancel}</button>
      <button class="btn danger solid">${verb}</button>
    </form>
  </dialog>`;
}

export interface Clients {
  grants: readonly GrantRow[];
  /** The path of their endpoint. */
  path: string;
  /** The page a revocation returns to. */
  back: string;
  now: number;
}

/** The signed-in clients of one endpoint, each with its revocation; nothing if there is none. */
export function clientList(t: Texts, { grants, path, back, now }: Clients): SafeHtml | false {
  if (grants.length === 0) return false;
  return html`<ul class="clients">
    ${grants.map((grant) => {
      const name = clientName(grant.clientId);
      const id = `revoke-${grant.id}`;
      return html`<li>
        <span
          ><b>${name}</b
          ><small>${t.lastUsed(Math.round((now - grant.lastUsedAt) / 60_000))}</small></span
        >
        <button
          type="button"
          class="btn small danger"
          data-dialog="${id}"
          aria-label="${t.revokeAria(name, path)}"
        >
          ${t.revoke}
        </button>
        ${confirmDialog(t, {
          id,
          title: t.revokeTitle(name),
          body: html`<p>${t.revokeText(path)}</p>`,
          action: `/clients/${encodeURIComponent(grant.id)}/revoke`,
          verb: t.revoke,
          back,
          live: true,
        })}
      </li>`;
    })}
  </ul>`;
}

/** The texts of what Registry refused, by the same field names. `clients` are those that lock a slug. */
export function errorTexts(
  t: Texts,
  errors: Readonly<Record<string, FieldError>>,
  clients: readonly string[] = [],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(errors).map(([field, error]) => {
      const byField: Readonly<
        Record<string, string | ((clients: readonly string[]) => string) | undefined>
      > = t.errors[error];
      const text = byField[field];
      return [field, typeof text === 'function' ? text(clients) : (text ?? t.nothingSaved)];
    }),
  );
}

export interface SegmentsOptions {
  /** The value and the text of each. */
  options: readonly (readonly [string, string])[];
  chosen: string;
  label: string;
}

/** A segmented switch of radio inputs. With two segments site.js flips it wherever it is clicked. */
export function segments(name: string, { options, chosen, label }: SegmentsOptions): SafeHtml {
  return html`<div
    class="seg ${options.length === 2 && 'two'}"
    role="radiogroup"
    aria-label="${label}"
  >
    ${options.map(
      ([value, text]) =>
        html`<label data-text="${text}"
          ><input
            type="radio"
            name="${name}"
            value="${value}"
            ${value === chosen && html`checked`}
          /><span>${text}</span></label
        >`,
    )}
  </div>`;
}

/** The message under a field; its input names it in aria-describedby as `<name>-error`. */
export function fieldError(name: string, error: string | undefined): SafeHtml | false {
  return (
    error !== undefined &&
    html`<p class="error" id="${name}-error">${icon('warn')}<span>${error}</span></p>`
  );
}

export const invalid = (error: string | undefined): SafeHtml | false =>
  error !== undefined && html`aria-invalid="true"`;

export interface TextFieldOptions {
  hint?: string;
  error?: string | undefined;
  /** More attributes of the input. */
  attrs?: SafeHtml;
}

export function textField(
  name: string,
  label: string,
  value: string,
  { hint, error, attrs }: TextFieldOptions = {},
): SafeHtml {
  return html`<div class="field">
    <label for="${name}">${label}</label
    ><input
      id="${name}"
      name="${name}"
      value="${value}"
      ${attrs}
      ${invalid(error)}
      aria-describedby="${name}-hint ${name}-error"
    />${hint !== undefined && html`<p class="hint" id="${name}-hint">${hint}</p>`}${fieldError(
      name,
      error,
    )}
  </div>`;
}

/** For an account id or a slug: site.js rewrites what is typed there, and shows refusedNote. */
export const ID_ATTRS = html`maxlength="${NAME_MAX_CHARS}" autocomplete="off" autocapitalize="none"
spellcheck="false" data-id`;

/** Shown by site.js when something typed could not be kept. */
export function refusedNote(t: Texts, name: string): SafeHtml {
  return html`<p class="error" id="${name}-refused" data-refused role="status" hidden>
    ${icon('warn')}<span>${t.allowed}</span>
  </p>`;
}

/** The top of an editor: its title and, after a refused save, the reason. */
export function editorHead(
  t: Texts,
  title: SafeHtml | string,
  reason: string | undefined,
  /** What else can be done about it. */
  more?: SafeHtml | false,
): SafeHtml {
  return html`<div class="title">
      <a class="btn small" href="/">${icon('left')}${t.access}</a>
      <h1>${title}</h1>
    </div>
    ${
      reason !== undefined &&
      html`<div class="problem" role="alert" tabindex="-1">
        ${icon('warn')}
        <div>
          <p><b>${t.nothingSaved}</b> ${reason}</p>
          ${more}
        </div>
      </div>`
    }`;
}

/** The buttons under a form. `applies` says who the change reaches. */
export function formBar(t: Texts, verb: SafeHtml | string, applies?: SafeHtml): SafeHtml {
  return html`<div class="bar">
    <button class="btn primary">${verb}</button><a class="btn" href="/" data-discard>${t.cancel}</a>
    <p class="live"><span class="dirty" hidden>${t.unsaved} </span>${applies}</p>
  </div>`;
}

/** Opened by site.js when a link would lose edits. */
export function leaveDialog(t: Texts): SafeHtml {
  return html`<dialog id="leave" aria-labelledby="leave-t">
    <h2 id="leave-t">${t.leaveTitle}</h2>
    <p>${t.leaveText}</p>
    <div class="answers">
      <button type="button" class="btn" data-close autofocus>${t.stay}</button
      ><button type="button" class="btn danger solid" data-leave>${t.leave}</button>
    </div>
  </dialog>`;
}
