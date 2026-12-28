import { DISPLAY_NAME_MAX_CHARS } from '../../config/names.js';
import type { EndpointInput, FilterInput } from '../../config/registry.js';
import { BUILT_IN_ENDPOINT_KEY, type Endpoint, type Snapshot } from '../../config/snapshot.js';
import type { AccessLevel } from '../../config/types.js';
import type { IndexState } from '../../filter/index-builder.js';
import { html, type SafeHtml } from '../../html.js';
import type { Fields } from '../../http/form-body.js';
import type { AccountRow } from '../../store/config-store.js';
import type { GrantRow } from '../../store/grant-store.js';
import { filterInput, KEEP } from '../filter-form.js';
import { LEVELS, parseLevel, rankOf, signedIn } from '../level-changes.js';
import type { Texts } from '../texts/index.js';
import { filterEditor, filterParts, storedSentence } from './filter.js';
import { icon, layout, type PageContext } from './layout.js';
import {
  clientList,
  confirmDialog,
  editorHead,
  fieldError,
  formBar,
  ID_ATTRS,
  invalid,
  leaveDialog,
  reachBar,
  refusedNote,
  segments,
  textField,
} from './parts.js';

/** The form field of the endpoint's own filter for an account, and its name in `errors`. */
export const filterField = (accountKey: string): string => `filter-${accountKey}`;

/**
 * The form as it was sent. An account without a field gets no access, unless the endpoint has a
 * level for it: that one must not be lost unseen. `badLevel` says that this or an unknown value
 * came; the stored level stands in for it then. `typedFilters` has the text of every filter that was
 * sent, and `badFilters` the accounts whose one cannot be saved.
 */
export function readEndpoint(
  form: Fields,
  accounts: readonly AccountRow[],
  saved: Endpoint | undefined,
): {
  input: EndpointInput;
  badLevel: boolean;
  typedFilters: Map<string, string>;
  badFilters: string[];
} {
  const access = new Map<string, AccessLevel>();
  let badLevel = false;
  const filters = new Map<string, FilterInput>();
  const typedFilters = new Map<string, string>();
  const badFilters: string[] = [];
  // Only the accounts there are, so a field of any other key is ignored.
  for (const { key } of accounts) {
    const stored = saved?.own.get(key) ?? null;
    const text = form[`access-${key}`];
    let level = text === undefined && stored === null ? null : parseLevel(text);
    if (level === undefined) {
      badLevel = true;
      level = stored;
    }
    if (level !== null) access.set(key, level);

    // Whatever the level is: without access the filter waits for the next one (D95).
    const typed = form[filterField(key)];
    if (typed === undefined) continue;
    typedFilters.set(key, typed);
    const filter = filterInput(typed);
    if (filter === undefined) badFilters.push(key);
    else filters.set(key, filter);
  }
  const input = { name: form.name ?? '', slug: form.slug ?? '', access, filters };
  return { input, badLevel, typedFilters, badFilters };
}

export interface EndpointView {
  /** The endpoint as it is stored; undefined for a new one. */
  saved: Endpoint | undefined;
  values: EndpointInput;
  /** The filters as they were sent, by account key; a missing one stays as it is stored. */
  typedFilters?: ReadonlyMap<string, string>;
  /** How far the index of its own filters is, by account key. */
  filterStates: ReadonlyMap<string, IndexState>;
  /** The version of the endpoint the values were made from; undefined for a new one. */
  revision: string | undefined;
  /** The values are from a form that was not saved. */
  unsaved?: boolean;
  /** Texts by form field, filterField included, 'access' for the levels, or 'key' for the endpoint as a whole. */
  errors?: Readonly<Record<string, string>>;
  snapshot: Snapshot;
  /** The sign-ins of the stored endpoint. */
  grants: readonly GrantRow[];
  now: number;
}

export function endpointPage(ctx: PageContext, view: EndpointView): string {
  const { t } = ctx;
  const { saved, values, revision, unsaved = false, errors = {}, grants } = view;
  const clients = signedIn(grants);
  const path =
    saved === undefined ? '/endpoints/new' : `/endpoints/${encodeURIComponent(saved.key)}`;

  const form = html`<form
      method="post"
      class="sheet"
      id="editor"
      action="${path}"
      novalidate
      ${unsaved && html`data-unsaved`}
    >
      ${revision !== undefined && html`<input type="hidden" name="revision" value="${revision}" />`}
      <section>
        ${textField('name', t.displayName, values.name, {
          error: errors.name,
          attrs: html`maxlength="${DISPLAY_NAME_MAX_CHARS}" class="mid" autocomplete="off"`,
        })}${slugField(t, view, clients.length > 0)}
      </section>
      <section>
        <h2>${t.reach}</h2>
        ${grantRows(t, view)}
      </section>
      ${formBar(
        t,
        saved === undefined ? t.create : t.save,
        html`<span data-part="applies">${clients.length > 0 && t.appliesTo(clients)}</span>`,
      )}
    </form>
    ${filterParts(t)}${leaveDialog(t)}`;

  const title = saved === undefined ? t.newEndpoint : saved.name;
  return layout(
    ctx,
    title,
    html`${editorHead(
        t,
        saved === undefined ? title : html`${title} <small>${saved.path}</small>`,
        Object.values(errors)[0],
      )}
      <div class="editor">
        ${form}
        <aside>${saved === undefined ? whatNext(t) : details(t, saved, view, path)}</aside>
      </div>`,
  );
}

/** Read-only while a client is signed in; the browser still sends it, and saveEndpoint decides. */
function slugField(t: Texts, view: EndpointView, locked: boolean): SafeHtml {
  const { saved, values, errors = {}, snapshot } = view;
  // The URL of /mcp is what every endpoint URL starts with.
  const builtIn = snapshot.endpoints.find(({ key }) => key === BUILT_IN_ENDPOINT_KEY);
  let hint = t.slugFree;
  if (saved === undefined) hint = t.slugNewHint;
  else if (locked) hint = t.slugLocked;
  return html`<div class="field" data-part="slug">
    <label for="slug">${t.url}</label>
    <div class="prefixed ${locked && 'locked'}">
      <span class="prefix" id="slug-prefix">${builtIn?.resource}/</span
      ><input
        id="slug"
        name="slug"
        value="${values.slug}"
        ${saved !== undefined && html`data-was="${saved.slug ?? ''}"`}
        ${ID_ATTRS}
        ${locked && html`readonly`}
        aria-describedby="slug-prefix slug-hint slug-error slug-refused"
        ${invalid(errors.slug)}
      />
    </div>
    ${refusedNote(t, 'slug')}
    <p class="hint" id="slug-hint">${hint}</p>
    <p class="stale" data-moved role="status" hidden>${icon('warn')}<span>${t.slugMoved}</span></p>
    ${fieldError('slug', errors.slug)}
  </div>`;
}

/** The endpoint's own level for every account; site.js redraws the bar and the note of a row. */
function grantRows(
  t: Texts,
  { saved, values, typedFilters, filterStates, snapshot: { accounts } }: EndpointView,
): SafeHtml {
  if (accounts.length === 0) {
    return html`<p>${t.emptyText}</p>
      <p><a class="btn" href="/accounts/new">${t.addAccount}</a></p>`;
  }
  return html`<div class="grants">
    ${accounts.map((account) => {
      const own = rankOf(values.access.get(account.key) ?? null);
      const limit = rankOf(account.limit);
      const gmail = account.provider === 'gmail';
      const ofAccount = storedSentence(t, gmail, account.filter);
      return html`<div class="grant" data-limit="${limit}">
        <div class="grantname"><b>${account.name}</b><small>${account.address}</small></div>
        ${segments(`access-${account.key}`, {
          options: LEVELS.map((level, rank) => [level ?? 'none', t.levels[rank] ?? '']),
          chosen: LEVELS[own] ?? 'none',
          label: account.name,
        })}
        <div class="slot">${reachBar(own, limit)}</div>
        <p class="held" aria-live="polite" ${own <= limit && html`hidden`}>
          ${t.heldNote(account.name, t.levels[limit] ?? '')}
        </p>
        <div class="grantfilter">
          ${filterEditor(t, {
            name: filterField(account.key),
            typed: typedFilters?.get(account.key) ?? KEEP,
            stored: saved?.ownFilters.get(account.key) ?? null,
            gmail,
            account: account.key,
            state: filterStates.get(account.key),
            drafts: t.filterDrafts,
            newDrafts: t.newDrafts,
          })}${
            ofAccount !== undefined && html`<p class="hint">${t.accountFilterNote} ${ofAccount}</p>`
          }
          <p class="hint kept">${t.filterKept}</p>
        </div>
      </div>`;
    })}
  </div>`;
}

/** Beside a stored endpoint: its URL, its sign-ins and its deletion. */
function details(t: Texts, saved: Endpoint, { grants, now }: EndpointView, path: string): SafeHtml {
  const clients = signedIn(grants);
  // The data-part names are what site.js swaps after a revocation.
  return html`<section>
      <h2>${t.url}</h2>
      <p class="fullurl">${saved.resource}</p>
      <button type="button" class="btn" data-copy="${saved.resource}">
        ${icon('copy')}<span>${t.copyUrl}</span>
      </button>
    </section>
    <section data-part="clients">
      <h2>${t.clients}</h2>
      ${clientList(t, { grants, path: saved.path, back: path, now }) || html`<p>${t.noClients}</p>`}
    </section>
    <section data-part="delete">
      <h2>${t.del}</h2>
      <p>${t.delEndpointText}</p>
      <button type="button" class="btn danger" data-dialog="del">${t.delEndpoint}</button>
      ${confirmDialog(t, {
        id: 'del',
        title: t.delEndpointTitle(saved.name),
        body: html`<p>
            ${t.delEndpointStops(saved.path)}
            ${clients.length > 0 ? t.delEndpointOut(clients) : t.delEndpointNoOut}
          </p>
          <p>${t.delEndpointFinal}</p>`,
        action: `${path}/delete`,
        verb: t.delEndpoint,
      })}
    </section>`;
}

function whatNext(t: Texts): SafeHtml {
  return html`<section>
    <h2>${t.nextTitle}</h2>
    <p>${t.next1}</p>
    <p>${t.next2}</p>
  </section>`;
}
