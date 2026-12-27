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
