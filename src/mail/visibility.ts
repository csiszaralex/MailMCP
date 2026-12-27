import type { FetchMessageObject, FetchQueryObject, ListResponse } from 'imapflow';
import type { AccountFilter } from '../config/snapshot.js';
import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';
import {
  GMAIL_SYSTEM,
  gmailLabels,
  isGmailSystemPath,
  knownNames,
  missingNames,
  touchesRules,
} from '../filter/labels.js';
import {
  hasDate,
  labelConditions,
  needsAttachments,
  passes,
  type FilterRule,
  type MessageFacts,
} from '../filter/rule.js';
import type { ImapClient } from '../imap/client.js';
import { unknownMailbox, type OpenMailbox } from '../imap/mailbox-lock.js';
import { openedPath } from '../imap/mailboxes.js';
import { draftIdentity, type DraftOwners } from './draft-owners.js';
import { collectAttachments, toAddresses } from './message-parts.js';
import { messageGone } from './ref-checks.js';

/** UIDs of messages that exist, in the order asked; one that does not is in neither list. */
export interface Checked {
  visible: number[];
  hidden: number[];
}

/**
 * What one endpoint may see of one account (D96, D97). It decides on data fetched at the moment of
 * the question. Everything that takes a mailbox runs inside the lock the caller holds: it sends LIST
 * and FETCH on the same connection and takes no lock itself, so it cannot wait for its caller.
 */
export interface Visibility {
  readonly filter: AccountFilter;
  /** filter_broken when the rule is unreadable or names a label that is gone (D108). */
  assertUsable(client: ImapClient): Promise<void>;
  /**
   * assertUsable, and the folder may be opened: under a filter on folders not one that shows the
   * mail of others (D121), nor one opened by a name the server does not list (D120).
   */
  assertMailbox(client: ImapClient, mailbox: OpenMailbox): Promise<void>;
  /** Decides about messages of the opened mailbox, after assertMailbox. */
  check(
    client: ImapClient,
    mailbox: OpenMailbox,
    uids: number[],
    opts: { ownDrafts: boolean },
  ): Promise<Checked>;
  /** hidden_by_filter or not_found when the message cannot be seen; own drafts can. */
  assertVisible(client: ImapClient, mailbox: OpenMailbox, uid: number): Promise<void>;
  /** not_permitted when a filter of the account, on any endpoint, is about one of the names (D109). */
  assertFreeName(client: ImapClient, ...names: string[]): Promise<void>;
  /**
   * assertFreeName for those of the labels to add that do not exist yet: adding one creates it. On
   * Gmail a system label has the name X-GM-LABELS gives it.
   */
  assertAddable(client: ImapClient, names: readonly string[]): Promise<void>;
}

/** For an account without a filter on any endpoint: everything is visible, nothing is asked. */
export const unfiltered: Visibility = {
  filter: { kind: 'none' },
  assertUsable: () => Promise.resolve(),
  assertMailbox: () => Promise.resolve(),
  check: (_client, _mailbox, uids) => Promise.resolve({ visible: uids, hidden: [] }),
  assertVisible: () => Promise.resolve(),
  assertFreeName: () => Promise.resolve(),
  assertAddable: () => Promise.resolve(),
};

// The texts never say which condition decided, nor what it is about (D112).

export function hiddenByFilter(): MailError {
  return new MailError(
    'hidden_by_filter',
    "The owner's filter hides this on this endpoint; the owner can change it in the admin interface.",
  );
}

export function filterPreparing(): MailError {
  return new MailError(
    'filter_preparing',
    "The owner's filter is being prepared for searching; try again in a minute.",
  );
}

function filterBroken(): MailError {
  return new MailError(
    'filter_broken',
    'The owner has to fix the mail filter of this account in the admin interface.',
  );
}

function ruledName(): MailError {
  return new MailError(
    'not_permitted',
    "The owner's filter depends on this label or folder name, so only the owner can create, rename or delete it.",
  );
}

/** One command line holds at most this many UIDs. */
const FETCH_BATCH = 500;

/** Fetches messages of the locked mailbox, by UID. */
export async function fetchByUid(
  client: ImapClient,
  uids: readonly number[],
  query: FetchQueryObject,
): Promise<Map<number, FetchMessageObject>> {
  const found = new Map<number, FetchMessageObject>();
  for (let from = 0; from < uids.length; from += FETCH_BATCH) {
    const range = uids.slice(from, from + FETCH_BATCH).join(',');
    for (const msg of await client.fetchAll(range, query, { uid: true })) found.set(msg.uid, msg);
  }
  return found;
}

/** A folder that only groups others holds no mail, so for a filter it does not exist. */
const holdsMail = ({ flags }: ListResponse): boolean =>
  ![...flags].some((flag) => /^\\(noselect|nonexistent)$/i.test(flag));

/**
 * The folders that collect the mail of others (RFC 6154, RFC 8457). A guess from the name counts
 * for \All only: a user's own folder may well be called "Starred" or "Important".
 */
const COLLECTION = /^\\(all|flagged|important)$/i;

function isCollection({ flags, specialUse }: ListResponse): boolean {
  return specialUse === '\\All' || [...flags].some((flag) => COLLECTION.test(flag));
}

export interface VisibilityDeps {
  account: Account;
  /** What counts on the endpoint. */
  filter: AccountFilter;
  /** The filters of the account on every endpoint. */
  allFilters: AccountFilter;
  drafts: DraftOwners;
  clock: () => number;
}

/** `unfiltered` unless the account has a filter somewhere. */
export function visibilityFor(deps: VisibilityDeps): Visibility {
  return deps.filter.kind === 'none' && deps.allFilters.kind === 'none'
    ? unfiltered
    : new FilteredVisibility(deps);
}

class FilteredVisibility implements Visibility {
  readonly filter: AccountFilter;
  /** One LIST per lock: withMailbox gives a new object each time. */
  readonly #listed = new WeakMap<OpenMailbox, Promise<ListResponse[]>>();

  constructor(private readonly deps: VisibilityDeps) {
    this.filter = deps.filter;
  }

  get #gmail(): boolean {
    return this.deps.account.provider === 'gmail';
  }

  async assertUsable(client: ImapClient): Promise<void> {
    const rules = this.#rules();
    if (namesLabels(rules)) this.#assertNamesExist(rules, await client.list());
  }

  async assertMailbox(client: ImapClient, mailbox: OpenMailbox): Promise<void> {
    await this.#folderOf(client, mailbox);
  }

  async check(
    client: ImapClient,
    mailbox: OpenMailbox,
    uids: number[],
    opts: { ownDrafts: boolean },
  ): Promise<Checked> {
    const folder = await this.#folderOf(client, mailbox);
    const rules = this.#rules();
    if (rules.length === 0) return { visible: uids, hidden: [] };
    const fetched = await fetchByUid(client, uids, this.#factsQuery(rules));
    const now = this.deps.clock();
    const checked: Checked = { visible: [], hidden: [] };
    for (const uid of uids) {
      const msg = fetched.get(uid);
      if (msg === undefined) continue;
      const facts = this.#facts(rules, folder ?? mailbox, msg);
      const seen =
        (facts !== null && rules.every((rule) => passes(rule, facts, now))) ||
        (opts.ownDrafts && this.#isOwnDraft(mailbox, msg));
      (seen ? checked.visible : checked.hidden).push(uid);
    }
    return checked;
  }

  async assertVisible(client: ImapClient, mailbox: OpenMailbox, uid: number): Promise<void> {
    if (this.filter.kind === 'none') return;
    const { visible, hidden } = await this.check(client, mailbox, [uid], { ownDrafts: true });
    if (visible.length > 0) return;
    throw hidden.length > 0 ? hiddenByFilter() : messageGone();
  }

  async assertFreeName(client: ImapClient, ...names: string[]): Promise<void> {
    const rules = rulesOf(this.deps.allFilters);
    if (!namesLabels(rules)) return;
    const listed = await client.list();
    for (const name of names) assertFree(client, rules, name, listed);
  }

  async assertAddable(client: ImapClient, names: readonly string[]): Promise<void> {
    const { allFilters } = this.deps;
    // An unreadable filter of another endpoint may name anything.
    const rules = allFilters.kind === 'broken' ? null : rulesOf(allFilters);
    if (names.length === 0 || (rules !== null && !namesLabels(rules))) return;
    const listed = await client.list();
    const existing = new Set(mailFolders(listed));
    for (const name of names) {
      if (existing.has(openedPath(client, name)) || (this.#gmail && GMAIL_SYSTEM.has(name))) {
        continue;
      }
      if (rules === null) throw filterBroken();
      assertFree(client, rules, name, listed);
    }
  }

  #rules(): readonly FilterRule[] {
    return rulesOf(this.filter);
  }

  #assertNamesExist(rules: readonly FilterRule[], listed: readonly ListResponse[]): void {
    const known = knownNames(mailFolders(listed), this.#gmail);
    if (rules.some((rule) => missingNames(rule, known).length > 0)) throw filterBroken();
  }

  /** The opened folder as the full LIST shows it, after every check on it; undefined if no rule asks. */
  async #folderOf(client: ImapClient, mailbox: OpenMailbox): Promise<ListResponse | undefined> {
    const rules = this.#rules();
    if (!namesLabels(rules)) return undefined;
    const pending = this.#listed.get(mailbox) ?? client.list();
    this.#listed.set(mailbox, pending);
    const listed = await pending;
    this.#assertNamesExist(rules, listed);
    // A server may open a folder by a second name, which the rules would not know.
    const folder = listed.find((box) => box.path === mailbox.path);
    if (folder === undefined) throw unknownMailbox(mailbox.path);
    if (!this.#gmail && (isCollection(folder) || this.#isAllMail(client, folder.path))) {
      throw new MailError(
        'not_permitted',
        "A folder that shows the mail of other folders cannot be used while the owner's filter is about folders; use the folder the mail is in.",
      );
    }
    return folder;
  }

  #isAllMail(client: ImapClient, path: string): boolean {
    const { all } = this.deps.account.mailboxes;
    return all !== undefined && openedPath(client, all) === path;
  }

  #factsQuery(rules: readonly FilterRule[]): FetchQueryObject {
    return {
      uid: true,
      envelope: true,
      ...(rules.some(hasDate) ? { internalDate: true } : {}),
      ...(rules.some(needsAttachments) ? { bodyStructure: true } : {}),
      ...(this.#gmail && namesLabels(rules) ? { labels: true } : {}),
    };
  }

  /** null when the server left out something the rules need, which hides the message. */
  #facts(
    rules: readonly FilterRule[],
    folder: OpenMailbox | ListResponse,
    msg: FetchMessageObject,
  ): MessageFacts | null {
    const { envelope, bodyStructure, internalDate, labels } = msg;
    if (envelope === undefined) return null;
    if (bodyStructure === undefined && rules.some(needsAttachments)) return null;
    if (this.#gmail && labels === undefined && namesLabels(rules)) return null;
    const { path, specialUse } = folder;
    // Its label is known by its special use only, and Gmail leaves it out of the labels.
    if (this.#gmail && specialUse === undefined && isGmailSystemPath(path) && namesLabels(rules)) {
      return null;
    }
    return {
      from: toAddresses(envelope.from).map((a) => a.address),
      to: [...toAddresses(envelope.to), ...toAddresses(envelope.cc)].map((a) => a.address),
      subject: envelope.subject ?? '',
      hasAttachment: collectAttachments(bodyStructure).length > 0,
      receivedAt: internalDate === undefined ? null : new Date(internalDate).getTime(),
      labels: this.#gmail
        ? gmailLabels(labels ?? [], { path, ...(specialUse === undefined ? {} : { specialUse }) })
        : [path],
    };
  }

  #isOwnDraft(mailbox: OpenMailbox, msg: FetchMessageObject): boolean {
    const draft = draftIdentity(this.deps.account, mailbox, msg);
    return draft !== undefined && this.deps.drafts.owns(draft);
  }
}

/** The rules of a filter; filter_broken when one cannot be read (D110). */
function rulesOf(filter: AccountFilter): readonly FilterRule[] {
  if (filter.kind === 'broken') throw filterBroken();
  return filter.kind === 'rules' ? filter.rules : [];
}

const namesLabels = (rules: readonly FilterRule[]): boolean =>
  rules.some((rule) => labelConditions(rule).length > 0);

const mailFolders = (listed: readonly ListResponse[]): string[] =>
  listed.filter(holdsMail).map((box) => box.path);

function assertFree(
  client: ImapClient,
  rules: readonly FilterRule[],
  name: string,
  listed: readonly ListResponse[],
): void {
  const delimiter = listed.find((box) => box.delimiter)?.delimiter ?? '/';
  if (touchesRules(rules, openedPath(client, name), mailFolders(listed), delimiter)) {
    throw ruledName();
  }
}
