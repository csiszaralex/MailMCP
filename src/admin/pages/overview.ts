import type { Endpoint, Snapshot } from '../../config/snapshot.js';
import type { SeenNames } from '../../filter/seen-labels.js';
import { html, type SafeHtml } from '../../html.js';
import type { AccountRow, StoredFilter } from '../../store/config-store.js';
import type { GrantRow } from '../../store/grant-store.js';
import { LEVELS, movedByLimit, rankOf, signedIn } from '../level-changes.js';
import { filterField } from './endpoint.js';
import { filterFault, filterMark, storedSentence } from './filter.js';
import { accountsClass, icon, layout, type PageContext } from './layout.js';
import { clientList, copyButton, reachBar } from './parts.js';

export interface OverviewView {
  snapshot: Snapshot;
  /** The signed-in clients by endpoint key, /mcp included. */
  clients: ReadonlyMap<string, GrantRow[]>;
  now: number;
  /** Google sign-in is set up (D76). */
  google: boolean;
  /** By account key; undefined while its mail server was not asked. */
  seenNames: ReadonlyMap<string, SeenNames | undefined>;
}

/** A key inside an element id or a URL. It leaves no ':', which separates the parts of an id. */
const enc = encodeURIComponent;

interface Menu {
  id: string;
  title: string;
  lead?: string;
  body: SafeHtml;
  note?: string;
}

function menu({ id, title, lead, body, note }: Menu): SafeHtml {
  return html`<div popover id="${id}" class="pop" role="dialog" aria-label="${title}">
    <h3>${title}</h3>
    ${lead !== undefined && html`<p class="lead">${lead}</p>`}${body}${
      note !== undefined && html`<p class="note">${note}</p>`
    }
  </div>`;
}

/** One level in a menu, a submit button of its form. */
function option(
  ctx: PageContext,
  rank: number,
  current: number,
  limit: number,
  lines: readonly string[],
): SafeHtml {
  const chosen = rank === current;
  return html`<button
    class="option"
    name="level"
    value="${LEVELS[rank] ?? 'none'}"
    ${chosen && html`aria-current="true" autofocus`}
  >
    <span class="slot">${reachBar(rank, limit)}</span
    ><span><b>${ctx.t.levels[rank]}</b>${lines.map((line) => html`<small>${line}</small>`)}</span
    >${chosen && icon('check', 'tick')}
  </button>`;
}

export function overviewPage(ctx: PageContext, view: OverviewView): string {
  const { t } = ctx;
  const { snapshot, clients, now } = view;
  const { accounts } = snapshot;
  if (accounts.length === 0) {
    return layout(
      ctx,
      t.access,
      html`<div class="empty">
        <h1>${t.emptyTitle}</h1>
        <p>${t.emptyText}</p>
        <a class="btn primary" href="/accounts/new">${t.addAccount}</a>
      </div>`,
    );
  }

  const changed = new Set(ctx.flash?.changed);
  const cellClass = (mark: string): string => (changed.has(mark) ? 'cell changed' : 'cell');
  const word = (rank: number): string => t.levels[rank] ?? '';
  const does = (rank: number): string => t.does[rank] ?? '';

  /** Not a live form: it leads to Google. site.js finds it by data-google. */
  const signInForm = ({ key, name }: AccountRow): SafeHtml =>
    html`<form method="post" action="/accounts/${enc(key)}/sign-in" data-google>
      <button class="btn small" aria-label="${t.signInAgain}: ${name}">${t.signInAgain}</button>
    </form>`;

  const ownFilterPage = (endpoint: Endpoint, { key }: AccountRow): string =>
    `/endpoints/${enc(endpoint.key)}#${filterField(key)}`;
  const accountFilterPage = ({ key }: AccountRow): string => `/accounts/${enc(key)}#filter`;
  const faultOf = (account: AccountRow, stored: StoredFilter | null | undefined) =>
    filterFault(t, account.provider === 'gmail', stored, view.seenNames.get(account.key));

  /** Where to mend a filter that closes the account; undefined if none does where it is reached. */
  const brokenFilterPage = (account: AccountRow): string | undefined => {
    if (faultOf(account, account.filter) !== undefined) return accountFilterPage(account);
    const endpoint = snapshot.endpoints.find(
      ({ own, ownFilters }) =>
        own.has(account.key) && faultOf(account, ownFilters.get(account.key)) !== undefined,
    );
    return endpoint && ownFilterPage(endpoint, account);
  };

  const head = (account: AccountRow): SafeHtml => {
    const brokenFilter = brokenFilterPage(account);
    const isFailing = account.test !== null && account.test.result !== 'ok';
    const trouble = account.signInNeeded ? t.signInNeeded : isFailing ? t.notConnected : undefined;
    const canSignIn = view.google && account.signInNeeded;
    return html`<th role="columnheader" scope="col" data-part="head-${enc(account.key)}">
      <b>${account.name}</b><small title="${account.address}">${account.address}</small>${
        trouble !== undefined && html`<small class="bad">${icon('warn')}${trouble}</small>`
      }${
        brokenFilter !== undefined &&
        html`<small class="bad"
          >${icon('warn')}<a href="${brokenFilter}">${t.filterBroken}</a></small
        >`
      }
      <div class="tools">
        <a
          class="btn small"
          href="/accounts/${enc(account.key)}"
          aria-label="${t.editAccount(account.name)}"
          >${t.edit}</a
        >${canSignIn && signInForm(account)}
      </div>
    </th>`;
  };

  const limitCell = (account: AccountRow): SafeHtml => {
    const id = `limit-${enc(account.key)}`;
    const current = rankOf(account.limit);
    const options = [1, 2, 3].map((rank) => {
      const to = LEVELS[rank] ?? account.limit;
      const moved = movedByLimit(snapshot, account.key, account.limit, to);
      const lines = [does(rank)];
      if (rank !== current) lines.push(t.changesWith(['/mcp', ...moved.map(({ name }) => name)]));
      return option(ctx, rank, current, 3, lines);
    });
    return html`<td role="cell" data-part="${id}">
      <span class="who">${account.name}</span
      ><button
        type="button"
        class="${cellClass(`:${account.key}`)}"
        popovertarget="${id}"
        aria-label="${t.limitAria(account.name, word(current))}"
      >
        ${reachBar(current)}
      </button>
      <small class="under">${account.limit === 'send' && account.askBeforeSend && t.asks}</small>
      ${menu({
        id,
        title: t.limitMenu(account.name),
        lead: t.limitMenuLead,
        body: html`<form method="post" action="/accounts/${enc(account.key)}/limit" data-live>
          ${options}
        </form>`,
        note: t.limitMenuNote,
      })}
    </td>`;
  };

  /** What is filtered of an account on an endpoint, and where: its own filters lead to its page. */
  const mark = (endpoint: Endpoint, account: AccountRow): SafeHtml | false => {
    const { key, name, filter } = account;
    const gmail = account.provider === 'gmail';
    const own = storedSentence(t, gmail, endpoint.ownFilters.get(key));
    const ofAccount = storedSentence(t, gmail, filter);
    const ownFault = faultOf(account, endpoint.ownFilters.get(key));
    const accountFault = faultOf(account, filter);
    // The sentence of an unreadable filter is its fault already.
    const withFault = (sentence: string, fault: string | undefined): string =>
      fault === undefined || fault === sentence ? sentence : `${sentence} ${fault}`;
    const says: string[] = [];
    if (own !== undefined) {
      says.push(`${t.filterOf(endpoint.name, name)}: ${withFault(own, ownFault)}`);
    }
    if (ofAccount !== undefined) {
      says.push(`${t.filterOfAccount(name)}: ${withFault(ofAccount, accountFault)}`);
    }
    const isOwnToMend = ownFault !== undefined || accountFault === undefined;
    return filterMark({
      isBroken: ownFault !== undefined || accountFault !== undefined,
      href:
        own !== undefined && isOwnToMend
          ? ownFilterPage(endpoint, account)
          : accountFilterPage(account),
      says,
    });
  };

  const accessCell = (endpoint: Endpoint, account: AccountRow, first: boolean): SafeHtml => {
    const own = rankOf(endpoint.own.get(account.key) ?? null);
    const limit = rankOf(account.limit);
    const effective = Math.min(own, limit);
    const id = `cell-${enc(endpoint.key)}:${enc(account.key)}`;
    let state = word(effective);
    if (own === 0) state = t.noAccess;
    else if (own > effective) state = t.heldState(word(effective), word(own));
    const options = [0, 1, 2, 3].map((rank) =>
      option(ctx, rank, own, limit, [rank > limit ? t.heldOption(word(limit)) : does(rank)]),
    );
    const names = signedIn(clients.get(endpoint.key) ?? []);
    return html`<td role="cell" data-part="${id}" ${own === 0 && html`class="off"`}>
      <span class="who">${account.name}</span
      ><button
        type="button"
        class="${cellClass(`${endpoint.key}:${account.key}`)}"
        popovertarget="${id}"
        aria-label="${t.cellAria(endpoint.name, account.name, state)}"
      >
        ${reachBar(own, limit)}
      </button>
      ${menu({
        id,
        title: t.menuTitle(endpoint.name, account.name),
        body: html`<form
          method="post"
          action="/endpoints/${enc(endpoint.key)}/access/${enc(account.key)}"
          data-live
        >
          ${options}
        </form>`,
        ...(names.length > 0 && { note: t.live(names) }),
      })}
      <div class="under">
        ${own > 0 && mark(endpoint, account)}${
          first &&
          endpoint.accounts.length === 0 &&
          html`<span class="nothing ${accounts.length > 1 && 'wide'}">${t.reachesNothing}</span>`
        }
      </div>
    </td>`;
  };

  const row = (
    endpoint: Endpoint,
    name: string,
    cells: SafeHtml[],
    extra: { hint?: SafeHtml; edit?: SafeHtml },
  ): SafeHtml => {
    const key = enc(endpoint.key);
    return html`<tr role="row" ${endpoint.slug === null && html`class="builtin"`}>
      <th role="rowheader" scope="row" data-part="row-${key}">
        <div class="rowhead">
          <div class="rowname">
            <b>${name}</b
            ><span class="url">${endpoint.path}${copyButton(t, endpoint.resource)}</span>
          </div>
          ${extra.edit}
        </div>
        ${extra.hint}
      </th>
      ${cells}
      <td role="cell" class="signed" data-part="signed-${key}">
        ${clientList(t, {
          grants: clients.get(endpoint.key) ?? [],
          path: endpoint.path,
          back: '/',
          now,
        })}
      </td>
    </tr>`;
  };

  const rows = snapshot.endpoints.map((endpoint) => {
    if (endpoint.slug === null) {
      const cells = accounts.map((account) => {
        const limit = rankOf(account.limit);
        return html`<td role="cell" data-part="all-${enc(account.key)}">
          <span class="who">${account.name}</span
          ><span class="fixed"
            >${reachBar(limit)}<span class="sr"
              >${t.everythingAria(account.name, word(limit))}</span
            ></span
          >
          <div class="under">${mark(endpoint, account)}</div>
        </td>`;
      });
      return row(endpoint, t.everything, cells, {
        hint: html`<p class="hint">${t.everythingHint}</p>`,
      });
    }
    const cells = accounts.map((account, i) => accessCell(endpoint, account, i === 0));
    return row(endpoint, endpoint.name, cells, {
      edit: html`<a
        class="btn small"
        href="/endpoints/${enc(endpoint.key)}"
        aria-label="${t.editEndpoint(endpoint.name)}"
        >${t.edit}</a
      >`,
    });
  });

  return layout(
    ctx,
    t.access,
    html`<div class="board">
        <table role="table" class="${accountsClass(accounts.length)}">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader" class="corner">
                <h1>${t.access}</h1>
                <span class="across">${t.accounts} ${icon('right')}</span
                ><span class="down">${t.endpoints} ${icon('down')}</span>
              </th>
              ${accounts.map(head)}
              <th role="columnheader" scope="col" class="signed">${t.clients}</th>
            </tr>
            <tr role="row" class="limits">
              <th role="rowheader" scope="row">
                <b>${t.limit}</b>
                <p class="hint">${t.limitRow}</p>
              </th>
              ${accounts.map(limitCell)}
              <td role="cell" class="signed"></td>
            </tr>
          </thead>
          <tbody role="rowgroup">
            ${rows}
          </tbody>
        </table>
      </div>
      <section class="legend">
        <h2>${t.legend}</h2>
        <ul>
          ${[1, 2, 3].map((rank) => html`<li>${reachBar(rank)}${word(rank)}</li>`)}
          <li>${reachBar(3, 2)}<span>${t.legendHeld}</span></li>
        </ul>
      </section>`,
  );
}
