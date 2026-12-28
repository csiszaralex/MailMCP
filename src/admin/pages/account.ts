import { DISPLAY_NAME_MAX_CHARS } from '../../config/names.js';
import { DESCRIPTION_MAX_CHARS } from '../../config/schema.js';
import type { Snapshot } from '../../config/snapshot.js';
import type { IndexState } from '../../filter/index-builder.js';
import { html, type SafeHtml } from '../../html.js';
import type { AccountRow, TestRecord } from '../../store/config-store.js';
import { gmailWithUser, valuesOf, type AccountValues } from '../account-form.js';
import { LEVELS, rankOf } from '../level-changes.js';
import type { Texts } from '../texts/index.js';
import { filterEditor, filterParts, isUnreadable } from './filter.js';
import { icon, layout, type PageContext } from './layout.js';
import {
  confirmDialog,
  editorHead,
  fieldError,
  formBar,
  googleRevoke,
  ID_ATTRS,
  invalid,
  leaveDialog,
  refusedNote,
  segments,
  textField,
} from './parts.js';

export interface AccountView {
  /** The account as it is stored; undefined for a new one. */
  saved: AccountRow | undefined;
  values: AccountValues;
  /** The version of the account the values were made from; undefined for a new one. */
  revision: string | undefined;
  /** The values are from a form that was not saved. */
  unsaved?: boolean;
  /** Texts by form field, or 'key' for the account as a whole. */
  errors?: Readonly<Record<string, string>>;
  /** Why the connection test failed; the account can be saved anyway then. */
  failed?: string | undefined;
  /** Why the Google sign-in failed; a new or changed connection cannot be saved without a new one. */
  refused?: string;
  /** The id of the password that is kept for this form. */
  heldId?: string | undefined;
  /** Google sign-in is set up (D76). */
  google: boolean;
  /** How far the index of the stored filter is; undefined if there is none that can be read. */
  filterState: IndexState | undefined;
  snapshot: Snapshot;
  /** The clients signed in on /mcp. */
  clients: readonly string[];
  now: number;
}

type Part = 'connection' | 'ai' | 'access';

const PARTS = {
  connection: ['kind', 'auth', 'address', 'user', 'imapHost', 'imapPort', 'smtpHost', 'smtpPort'],
  ai: ['id', 'purpose', 'signature'],
  access: ['limit', 'ask', 'filter'],
} as const satisfies Record<Part, readonly (keyof AccountValues)[]>;

/** The levels a limit can have. */
const LIMITS = [1, 2, 3] as const;

export function accountPage(ctx: PageContext, view: AccountView): string {
  const { t } = ctx;
  const { saved, values, revision, unsaved = false, errors = {}, failed, refused } = view;
  const { heldId, google, now } = view;
  const stored = saved === undefined ? undefined : valuesOf(saved);
  const path = saved === undefined ? '/accounts/new' : `/accounts/${encodeURIComponent(saved.key)}`;
  const since = (at: number): string => t.ago(Math.round((now - at) / 60_000));

  const isUnsaved = (part: Part): boolean =>
    unsaved &&
    stored !== undefined &&
    (PARTS[part].some((field) => values[field] !== stored[field]) ||
      (part === 'connection' && heldId !== undefined));
  const isOpen = (part: Part): boolean => {
    // The connection only when there is something to do about it.
    if (stored === undefined || part === 'ai') return true;
    if (PARTS[part].some((field) => errors[field] !== undefined)) return true;
    // Its button to write the filter again is the only way back to the mail.
    if (part === 'access' && isUnreadable(saved?.filter)) return true;
    return (
      part === 'connection' &&
      (failed !== undefined ||
        refused !== undefined ||
        saved?.signInNeeded === true ||
        (saved?.auth === 'google' && !google) ||
        errors.password !== undefined ||
        saved?.test?.result !== 'ok' ||
        isUnsaved(part))
    );
  };
  const section = (part: Part, title: string, state: SafeHtml, body: SafeHtml): SafeHtml =>
    html`<details
      class="section"
      id="s-${part}"
      ${isOpen(part) && html`open`}
      ${isUnsaved(part) && html`data-unsaved`}
    >
      <summary>
        ${icon('open', 'arrow')}
        <h2>${title}</h2>
        ${
          stored !== undefined &&
          html`<span class="state" data-part="state-${part}">${state}</span>`
        }<span class="mark" hidden>${t.changedHere}</span>
      </summary>
      <div class="inside">${body}</div>
    </details>`;

  const states = stateLines(t, saved, heldId !== undefined, since);
  const form = html`<form
      method="post"
      class="sheet"
      id="editor"
      action="${path}"
      novalidate
      ${unsaved && html`data-unsaved`}
      ${
        stored !== undefined &&
        html`data-kind="${stored.kind}" ${google && html`data-auth="${stored.auth}"`}`
      }
    >
      ${google && saved?.auth === 'google' && DEFAULT_BUTTON}${
        revision !== undefined && html`<input type="hidden" name="revision" value="${revision}" />`
      }${heldId !== undefined && html`<input type="hidden" name="held" value="${heldId}" />`}
      <section>
        ${textField('name', t.displayName, values.name, {
          hint: t.accountNameHint,
          error: errors.name,
          attrs: html`maxlength="${DISPLAY_NAME_MAX_CHARS}" class="mid" autocomplete="off"`,
        })}
      </section>
      ${section('ai', t.forAi, states.ai, aiFields(t, values, errors))}
      ${section(
        'connection',
        t.connection,
        states.connection,
        connectionFields(t, view, stored, errors),
      )}
      ${section('access', t.accessSection, states.access, accessFields(t, view, errors))}
      ${formBar(t, saveLabel(t, saved, google))}
    </form>
    ${filterParts(t)}${leaveDialog(t)}`;

  const title = saved?.name ?? t.addAccount;
  const anyway =
    failed !== undefined &&
    html`<p>${t.anywayText}</p>
      ${DEFAULT_BUTTON}<button form="editor" class="btn" name="anyway" value="1">
        ${t.saveAnyway}
      </button>`;
  return layout(
    ctx,
    title,
    html`${editorHead(
        t,
        saved === undefined ? title : html`${title} <small>${saved.address}</small>`,
        failed ?? refused ?? Object.values(errors)[0],
        anyway,
      )}
      <div class="editor">
        ${form}
        <aside>
          ${
            saved === undefined
              ? whatHappens(t, view.clients)
              : html`${tester(t, saved, heldId !== undefined, since)}${deletion(t, saved, view.snapshot, path)}
                  <form method="post" id="testing" action="${path}/test" data-live></form>`
          }
        </aside>
      </div>`,
  );
}

/** The first button of the form, so that Enter in a field means "save" and not what the next one does. */
const DEFAULT_BUTTON = html`<button
  form="editor"
  class="sr"
  tabindex="-1"
  aria-hidden="true"
></button>`;

/**
 * Says so when a save leads to Google. The method chosen in the form decides, which site.css follows;
 * a saved Google account needs it only for a changed connection, which only site.js can tell.
 */
function saveLabel(t: Texts, saved: AccountRow | undefined, google: boolean): SafeHtml | string {
  const save = saved === undefined ? t.testAndAdd : t.save;
  if (!google) return save;
  return saved?.auth === 'google'
    ? html`<span data-stay>${save}</span><span data-go hidden>${t.googleGo}</span>`
    : html`<span class="if-password">${save}</span><span class="if-google">${t.googleGo}</span>`;
}

/**
 * What a closed section still tells. While a typed password is `pending`, the stored test result is
 * not about it; site.js keeps this up to date from there.
 */
function stateLines(
  t: Texts,
  saved: AccountRow | undefined,
  pending: boolean,
  since: (at: number) => string,
): Record<Part, SafeHtml> {
  if (saved === undefined) return { connection: html``, ai: html``, access: html`` };
  const { test } = saved;
  const failing = saved.signInNeeded || (test !== null && test.result !== 'ok');
  const trouble = saved.signInNeeded ? t.signInNeeded : t.notConnected;
  const tested = test === null ? t.stUntested : t.stTested(since(test.at));
  const access = [t.stLimit(t.levels[rankOf(saved.limit)] ?? '')];
  if (saved.limit === 'send' && saved.askBeforeSend) access.push(t.stAsk);
  if (isUnreadable(saved.filter)) access.push(t.stBadFilter);
  else access.push(saved.filter === null ? t.stNoFilter : t.stFilter);
  return {
    connection: html`${saved.provider === 'gmail' ? t.gmail : saved.imap.host}, ${saved.address},
      <span class="tested ${failing && 'bad'}" ${pending && html`hidden`}
        >${failing ? trouble : tested}</span
      ><span class="stale" ${!pending && html`hidden`}>${t.stStale}</span>`,
    ai: html`${saved.id}, ${saved.description ?? t.stNoPurpose}`,
    access: html`${access.join(', ')}`,
  };
}

type Errors = Readonly<Record<string, string>>;

function aiFields(t: Texts, values: AccountValues, errors: Errors): SafeHtml {
  // The textarea starts with a line break, because a browser drops the first one: without it, one
  // that the signature itself starts with would get lost.
  return html`<div class="field">
      <label for="id">${t.aiId}</label
      ><input
        id="id"
        name="id"
        class="short"
        value="${values.id}"
        ${ID_ATTRS}
        ${invalid(errors.id)}
        aria-describedby="id-hint id-error id-refused"
      />${refusedNote(t, 'id')}
      <p class="hint" id="id-hint">${t.aiIdHint}</p>
      ${fieldError('id', errors.id)}
    </div>
    ${textField('purpose', t.purpose, values.purpose, {
      hint: t.purposeHint,
      error: errors.purpose,
      attrs: html`maxlength="${DESCRIPTION_MAX_CHARS}"`,
    })}
    <div class="field">
      <label for="signature">${t.signature}</label
      ><textarea
        id="signature"
        name="signature"
        rows="4"
        ${invalid(errors.signature)}
        aria-describedby="signature-error"
      >
${values.signature}</textarea
      >${fieldError('signature', errors.signature)}
    </div>`;
}

function connectionFields(
  t: Texts,
  { saved, values, heldId, google }: AccountView,
  stored: AccountValues | undefined,
  errors: Errors,
): SafeHtml {
  /** site.js compares the field with the saved value, which is also the tested one. */
  const identity = (field: keyof AccountValues): SafeHtml =>
    stored === undefined
      ? html`data-identity`
      : html`data-identity data-saved="${String(stored[field])}"`;
  const server = (protocol: 'imap' | 'smtp'): SafeHtml => {
    const host = `${protocol}Host` as const;
    const port = `${protocol}Port` as const;
    return html`<div class="pair">
      ${textField(host, t.host(protocol.toUpperCase()), values[host], {
        error: errors[host],
        attrs: html`${identity(host)} autocomplete="off" spellcheck="false"
        placeholder="${protocol}.example.com"`,
      })}${textField(port, t.port, values[port], {
        error: errors[port],
        attrs: html`${identity(port)} inputmode="numeric"`,
      })}
    </div>`;
  };
  const user = textField('user', t.user, values.user, {
    hint: t.userHint,
    error: errors.user,
    attrs: html`${identity('user')} autocomplete="off" spellcheck="false"`,
  });
  const userAlways = gmailWithUser(saved);
  const passwordHint = ((): SafeHtml => {
    if (heldId !== undefined) return html`${t.pwPending}`;
    // The secret of a Google account is no password.
    if (saved?.auth !== 'password') return html`${t.pwNew}`;
    return html`<span class="keep">${t.pwKeep}</span
      ><span class="again" hidden>${t.pwAgain}</span>`;
  })();
  return html`<div class="field">
      <span class="label">${t.kind}</span>${segments('kind', {
        options: [
          ['gmail', t.gmail],
          ['server', t.server],
        ],
        chosen: values.kind,
        label: t.kind,
      })}
      <p class="hint if-gmail">${t.gmailHint}</p>
    </div>
    ${signInMethod(t, saved, values, google)}
    ${textField('address', t.address, values.address, {
      hint: t.addressHint,
      error: errors.address,
      attrs: html`type="email" ${identity('address')} autocomplete="off"`,
    })}
    <div class="if-server">${server('imap')}${server('smtp')}${!userAlways && user}</div>
    ${userAlways && user}
    <div class="field if-password">
      <label for="password">${t.appPassword}</label
      ><input
        id="password"
        name="password"
        type="password"
        class="mid"
        autocomplete="new-password"
        ${invalid(errors.password)}
        aria-describedby="password-hint password-error"
      />
      <p class="hint" id="password-hint">${passwordHint}</p>
      ${fieldError('password', errors.password)}${
        saved?.auth === 'google' && html`<p class="hint">${googleRevoke(t)}</p>`
      }
    </div>`;
}

/** How the server signs in to a Gmail account. Nothing for a password account without the client. */
function signInMethod(
  t: Texts,
  saved: AccountRow | undefined,
  values: AccountValues,
  google: boolean,
): SafeHtml | false {
  const isSaved = saved?.auth === 'google';
  if (!google) {
    // The hidden field keeps a save without a password from counting as a switch to one.
    return (
      isSaved &&
      html`<input type="hidden" name="auth" value="google" />
        <p class="bad">${icon('warn')}<span>${t.googleNotSet}</span></p>`
    );
  }
  return html`<div class="field if-gmail">
      <span class="label">${t.authMethod}</span>${segments('auth', {
        options: [
          ['google', t.authGoogle],
          ['password', t.authPassword],
        ],
        chosen: values.auth,
        label: t.authMethod,
      })}
      <p class="hint if-google" ${isSaved && html`data-go hidden`}>${t.authGoogleHint}</p>
    </div>
    ${
      isSaved &&
      html`<div class="field if-google" data-part="google">
        ${saved.signInNeeded && html`<p class="bad">${icon('warn')}<span>${t.signInNeededText}</span></p>`}
        <button class="btn" name="signin" value="1">${t.signInAgain}</button>
      </div>`
    }`;
}

function accessFields(
  t: Texts,
  { saved, values, filterState }: AccountView,
  errors: Errors,
): SafeHtml {
  return html`<div class="field limitpick">
      <h3>${t.limit}</h3>
      <p class="hint">${t.limitLead}</p>
      ${segments('limit', {
        options: LIMITS.map((rank) => [LEVELS[rank], t.levels[rank] ?? '']),
        chosen: values.limit,
        label: t.limit,
      })}${LIMITS.map(
        (rank) => html`<p class="hint does-${LEVELS[rank]}">${t.does[rank]}</p>`,
      )}${fieldError('limit', errors.limit)}
    </div>
    <div class="if-send">
      <label class="choice"
        ><input type="checkbox" name="ask" ${values.ask && html`checked`} /><b>${t.ask}</b></label
      >
      <p class="hint">${t.askHint}</p>
    </div>
    <div class="field filterpick">
      <h3>${t.filter}</h3>
      <p class="hint">${t.filterAccountLead}</p>
      ${filterEditor(t, {
        name: 'filter',
        typed: values.filter,
        stored: saved?.filter ?? null,
        gmail: values.kind === 'gmail',
        account: saved?.key ?? '',
        state: filterState,
        drafts: t.filterDraftsAccount,
        newDrafts: t.newDraftsAccount,
      })}
    </div>`;
}

/** The stored result does not say which server it was, nor that the limit of tests was reached. */
function tester(
  t: Texts,
  { test, auth, signInNeeded }: AccountRow,
  pending: boolean,
  since: (at: number) => string,
): SafeHtml {
  const whyNot = ({ result }: TestRecord): string => {
    if (result === 'rejected') return auth === 'google' ? t.googleFailed : t.why.rejected;
    return auth === 'google' ? t.googleNoAnswer : t.why.unreachable(null);
  };
  const result = ((): SafeHtml => {
    if (signInNeeded) return html`<p class="bad">${icon('warn')}<span>${t.signInNeeded}</span></p>`;
    if (test === null) return html`<p>${t.testNever}</p>`;
    if (test.result === 'ok') {
      return html`<p class="good">${icon('check')}<span>${t.testOk(since(test.at))}</span></p>`;
    }
    return html`<p class="bad">
      ${icon('warn')}<span>${t.testBad(whyNot(test), since(test.at))}</span>
    </p>`;
  })();
  return html`<section class="tester" data-part="tester">
    <h2>${t.connection}</h2>
    <div class="states">
      <div class="tested" ${pending && html`hidden`}>${result}</div>
      <p class="stale" ${!pending && html`hidden`}>${icon('warn')}<span>${t.testStale}</span></p>
    </div>
    ${
      // Without a sign-in the server does not even try (D83).
      !signInNeeded &&
      html`<button class="btn" form="testing" data-test ${pending && html`disabled`}>
        ${t.test}
      </button>`
    }
  </section>`;
}

function deletion(t: Texts, saved: AccountRow, snapshot: Snapshot, path: string): SafeHtml {
  const reaching = snapshot.endpoints.filter(({ own }) => own.has(saved.key));
  const names = (emptied: boolean): string[] =>
    reaching.filter(({ own }) => (own.size === 1) === emptied).map(({ name }) => name);
  const [loses, empties] = [names(false), names(true)];
  return html`<section>
      <h2>${t.del}</h2>
      <p>${t.delAccountText}</p>
      <button type="button" class="btn danger" data-dialog="del">${t.delAccount}</button>
    </section>
    ${confirmDialog(t, {
      id: 'del',
      title: t.delAccountTitle(saved.name),
      body: html`${loses.length > 0 && html`<p>${t.delLoses(loses)}</p>`}${
          empties.length > 0 && html`<p>${t.delEmpty(empties)}</p>`
        }${reaching.length === 0 && html`<p>${t.delNoEndpoint}</p>`}
        ${saved.auth === 'google' && html`<p>${googleRevoke(t)}</p>`}
        <p>${t.delFinal}</p>`,
      action: `${path}/delete`,
      verb: t.delAccount,
    })}`;
}

function whatHappens(t: Texts, clients: readonly string[]): SafeHtml {
  return html`<section>
    <h2>${t.addWhat}</h2>
    <p class="if-password">${t.addTest}</p>
    <p><b>${t.addMcp}</b> ${t.addMcpTail} ${clients.length > 0 && t.addLive(clients)}</p>
    <p>${t.addOthers}</p>
  </section>`;
}
