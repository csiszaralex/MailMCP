import type { SearchObject } from 'imapflow';
import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';
import type { ThreadRef } from '../ids.js';
import type { ImapClient } from '../imap/client.js';
import type { OpenMailbox } from '../imap/mailbox-lock.js';
import { resolveMailbox } from '../imap/mailboxes.js';
import { isMessageId, referenceIds } from './message-parts.js';
import { fetchByUid, hiddenByFilter, type Checked, type Visibility } from './visibility.js';

/**
 * Where a thread's messages live and how to find them there. Gmail: the All Mail folder and
 * X-GM-THRID; others: the ref's mailbox and a Message-ID/References match on the thread root.
 * `mailbox` overrides the folder (restoring from Trash or Spam). Under a filter a Gmail account takes
 * no id of the other kind (D122).
 */
export async function threadLocation(
  client: ImapClient,
  account: Account,
  visibility: Visibility,
  ref: ThreadRef,
  mailbox?: string,
): Promise<{ path: string; criteria: SearchObject }> {
  if (ref.kind === 'gmail') {
    const path =
      mailbox ??
      (await resolveMailbox(client, { kind: 'special', use: '\\All' }, account.mailboxes));
    return { path, criteria: { threadId: ref.gmailThreadId } };
  }
  if (account.provider === 'gmail' && visibility.filter.kind !== 'none') {
    throw new MailError('invalid_id', 'This is not a thread id of a Gmail account; search again.');
  }
  if (ref.rootMessageId === '') {
    throw new MailError(
      'not_found',
      'This message has no Message-ID header, so it has no thread; use get_message.',
    );
  }
  return {
    path: mailbox ?? ref.mailbox,
    criteria: {
      or: [
        { header: { 'message-id': ref.rootMessageId } },
        { header: { references: ref.rootMessageId } },
      ],
    },
  };
}

/**
 * The messages of a thread in the opened mailbox, oldest first, by whether they can be seen. All
 * hidden is hidden_by_filter on Gmail. Elsewhere the id is a header value anyone can make up, so
 * then the caller has to answer as if nothing was found: it gets no visible one, and must not tell
 * that there are hidden ones (D98).
 */
export async function threadMessages(
  client: ImapClient,
  account: Account,
  visibility: Visibility,
  mailbox: OpenMailbox,
  ref: ThreadRef,
  criteria: SearchObject,
): Promise<Checked> {
  await visibility.assertMailbox(client, mailbox);
  const strict = ref.kind === 'references' && visibility.filter.kind !== 'none';
  // The time of the answer would tell whether hidden mail has this part of an id (D122).
  if (strict && !isMessageId(ref.rootMessageId)) return { visible: [], hidden: [] };
  const found = sortedUids(await client.search(criteria, { uid: true }), 'asc');
  const uids = strict ? await exactMembers(client, found, ref.rootMessageId) : found;
  const checked = await visibility.check(client, mailbox, uids, { ownDrafts: true });
  if (account.provider === 'gmail' && checked.visible.length === 0 && checked.hidden.length > 0) {
    throw hiddenByFilter();
  }
  return checked;
}

/** IMAP finds a header by any part of it, so a made-up id would find mail of other threads (D122). */
async function exactMembers(
  client: ImapClient,
  uids: readonly number[],
  root: string,
): Promise<number[]> {
  const fetched = await fetchByUid(client, uids, {
    uid: true,
    envelope: true,
    headers: ['references'],
  });
  return uids.filter((uid) => {
    const msg = fetched.get(uid);
    return msg?.envelope?.messageId === root || referenceIds(msg?.headers).includes(root);
  });
}

/** imapflow resolves false when the server answers NO or BAD, and undefined without a mailbox. */
export function sortedUids(found: number[] | false | undefined, order: 'asc' | 'desc'): number[] {
  if (found === undefined) {
    // We hold a mailbox lock, so no selected mailbox means the connection went away meanwhile.
    throw new MailError(
      'connection_failed',
      'The connection to the mail server was lost during the search; try again.',
    );
  }
  if (found === false) {
    throw new MailError(
      'search_failed',
      'The mail server rejected this search; try simpler terms.',
    );
  }
  return [...found].sort((a, b) => (order === 'asc' ? a - b : b - a));
}
