import type { ListResponse } from 'imapflow';
import type { ImapClient } from '../imap/client.js';
import { unknownMailbox, type OpenMailbox } from '../imap/mailbox-lock.js';
import { listedFolders, mailFolders } from '../imap/mailboxes.js';
import { messageLabels } from '../mail/message-facts.js';
import { sortedUids } from '../mail/thread-locate.js';
import { FETCH_BATCH, fetchByUid } from '../mail/visibility.js';
import { GMAIL_SYSTEM, isGmailSystemPath, knownNames } from './labels.js';
import { conditionFits, labelConditions, type Condition, type FilterRule } from './rule.js';

// Which messages of the opened folder fit the label conditions of a filter, always asked anew: a
// label can change at any time (D102). What is asked depends on the rules, the folders and the
// index only, never on what the search is for.

export interface LabelHits {
  /** False for a message whose labels cannot be known: no rule about labels may show it. */
  isKnown(uid: number): boolean;
  /** The truth of the condition, negation included. */
  hit(condition: Condition, uid: number): boolean;
}

/** One X-GM-RAW search asks for at most this many labels. */
const LABELS_PER_SEARCH = 20;

const NO_LABELS: LabelHits = { isKnown: () => true, hit: () => false };

const isNegated = ({ rel }: Condition): boolean => rel === 'hasnot' || rel === 'isnot';

/**
 * How X-GM-RAW finds the system labels. TRASH and SPAM have no entry: All Mail, the only folder
 * these searches are for, holds neither.
 */
const SYSTEM_SEARCH = new Map([
  ['INBOX', 'in:inbox'],
  ['SENT', 'in:sent'],
  ['DRAFT', 'in:draft'],
  ['STARRED', 'is:starred'],
  ['IMPORTANT', 'is:important'],
  ['MUTED', 'is:muted'],
]);
const SYSTEM_NAMES = new Set(GMAIL_SYSTEM.values());

/**
 * The characters of the names for which a label search was measured to find exactly the mails that
 * carry the label. Only these are trusted: where the search misses a mail, the count of a search
 * would tell the AI word by word what that hidden mail holds. Extend it by measured characters only.
 */
const SEARCHABLE = /^[\p{Script=Latin}\d/-]+$/u;

/**
 * Names with the same key count as ones that a Gmail search may not tell apart. Which it does tell
 * apart was not measured, so the key is coarse: a doubt costs time and not exactness.
 */
const searchKey = (name: string): string =>
  name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '');

/**
 * The labels a condition is about, negation left out; null when a search cannot find exactly
 * these.
 */
function searchableNames(condition: Condition, known: readonly string[]): string[] | null {
  const isMeant = (name: string): boolean =>
    conditionFits(condition, [name]) !== isNegated(condition);
  const meant = known.filter(isMeant);
  const keys = new Set(known.filter((name) => !isMeant(name)).map(searchKey));
  const exact = meant.every(
    (name) =>
      SYSTEM_NAMES.has(name) ||
      (SEARCHABLE.test(name) && searchKey(name) !== '' && !keys.has(searchKey(name))),
  );
  return exact ? meant : null;
}

async function searchLabels(client: ImapClient, names: readonly string[]): Promise<Set<number>> {
  const terms = names.flatMap((name) => {
    if (SYSTEM_NAMES.has(name)) return SYSTEM_SEARCH.get(name) ?? [];
    return `label:"${name}"`;
  });
  const uids = new Set<number>();
  for (let from = 0; from < terms.length; from += LABELS_PER_SEARCH) {
    const gmraw = terms.slice(from, from + LABELS_PER_SEARCH).join(' OR ');
    for (const uid of sortedUids(await client.search({ gmraw }, { uid: true }), 'asc')) {
      uids.add(uid);
    }
  }
  return uids;
}

/** The hits in Gmail's All Mail by label searches, or null when a name does not allow it. */
async function searchedHits(
  client: ImapClient,
  conditions: readonly Condition[],
  listed: readonly ListResponse[],
): Promise<LabelHits | null> {
  const known = [...new Set(knownNames(mailFolders(listed), true))];
  const wanted: { condition: Condition; names: string[] }[] = [];
  for (const condition of conditions) {
    const names = searchableNames(condition, known);
    if (names === null) return null;
    wanted.push({ condition, names });
  }
  const byNames = new Map<string, Set<number>>();
  const uidsOf = new Map<Condition, Set<number>>();
  for (const { condition, names } of wanted) {
    const key = JSON.stringify(names);
    const uids = byNames.get(key) ?? (await searchLabels(client, names));
    byNames.set(key, uids);
    uidsOf.set(condition, uids);
  }
  return {
    isKnown: () => true,
    hit: (condition, uid) => (uidsOf.get(condition)?.has(uid) ?? false) !== isNegated(condition),
  };
}

/** The hits by the labels of each message. */
async function fetchedHits(
  client: ImapClient,
  conditions: readonly Condition[],
  folder: ListResponse,
  uids: readonly number[],
): Promise<LabelHits> {
  const known = new Set<number>();
  const hits = new Map(conditions.map((condition) => [condition, new Set<number>()]));
  // A batch at a time, so that the answers for a whole mailbox are never in memory together.
  for (let from = 0; from < uids.length; from += FETCH_BATCH) {
    const batch = uids.slice(from, from + FETCH_BATCH);
    for (const [uid, msg] of await fetchByUid(client, batch, { uid: true, labels: true })) {
      const labels = messageLabels(true, folder, msg);
      if (labels === null) continue;
      known.add(uid);
      for (const [condition, fitting] of hits) {
        if (conditionFits(condition, labels)) fitting.add(uid);
      }
    }
  }
  return {
    isKnown: (uid) => known.has(uid),
    hit: (condition, uid) => hits.get(condition)?.has(uid) ?? false,
  };
}

/** `uids` are all the messages the index knows, not those a search found. */
export async function labelHits(
  client: ImapClient,
  gmail: boolean,
  mailbox: OpenMailbox,
  rules: readonly FilterRule[],
  uids: readonly number[],
): Promise<LabelHits> {
  const conditions = rules.flatMap(labelConditions);
  if (conditions.length === 0) return NO_LABELS;
  const listed = await listedFolders(client, mailbox);
  const folder = listed.find(({ path }) => path === mailbox.path);
  if (folder === undefined) throw unknownMailbox(mailbox.path);
  if (!gmail) {
    return { isKnown: () => true, hit: (condition) => conditionFits(condition, [folder.path]) };
  }
  if (folder.specialUse === '\\All' && isGmailSystemPath(folder.path)) {
    const hits = await searchedHits(client, conditions, listed);
    if (hits !== null) return hits;
  }
  return fetchedHits(client, conditions, folder, uids);
}
