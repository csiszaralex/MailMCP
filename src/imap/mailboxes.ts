import type { ListResponse } from 'imapflow';
import type { MailboxOverrides } from '../config/types.js';
import { MailError } from '../errors.js';
import type { MailboxSelector, SpecialUse } from '../search/query.js';
import type { ImapClient } from './client.js';
import type { OpenMailbox } from './mailbox-lock.js';

const OVERRIDE_KEY: Record<SpecialUse, keyof MailboxOverrides> = {
  '\\All': 'all',
  '\\Drafts': 'drafts',
  '\\Sent': 'sent',
  '\\Trash': 'trash',
  '\\Junk': 'junk',
  '\\Archive': 'archive',
};

/**
 * The path imapflow opens for `path` (its normalizePath): INBOX in any case is INBOX, and the
 * namespace prefix is added where it is missing. Paths are compared in this form (D120).
 */
export function openedPath(client: ImapClient, path: string): string {
  if (path.toUpperCase() === 'INBOX') return 'INBOX';
  const prefix = client.namespace?.prefix ?? '';
  return path.startsWith(prefix) ? path : prefix + path;
}

const listings = new WeakMap<OpenMailbox, Promise<ListResponse[]>>();

/**
 * The folders of the account, listed once for this object. withMailbox gives a new one with each
 * lock; a copy of it asks the server again.
 */
export function listedFolders(client: ImapClient, mailbox: OpenMailbox): Promise<ListResponse[]> {
  const listing = listings.get(mailbox) ?? client.list();
  listings.set(mailbox, listing);
  return listing;
}

/** Without the folders that only group others: they hold no mail, so for a filter they do not exist. */
export const mailFolders = (listed: readonly ListResponse[]): string[] =>
  listed
    .filter(({ flags }) => ![...flags].some((flag) => /^\\(noselect|nonexistent)$/i.test(flag)))
    .map((box) => box.path);

export async function resolveMailbox(
  client: ImapClient,
  selector: MailboxSelector,
  overrides: MailboxOverrides,
): Promise<string> {
  switch (selector.kind) {
    case 'inbox':
      return 'INBOX';
    case 'path':
      return selector.path;
    case 'special': {
      const override = overrides[OVERRIDE_KEY[selector.use]];
      if (override !== undefined) return openedPath(client, override);
      const match = (await client.list()).find((box) => box.specialUse === selector.use);
      if (match !== undefined) return match.path;
      throw new MailError(
        'mailbox_not_found',
        `No ${selector.use} folder found: the mail server marks no folder of this account as ${selector.use}.`,
      );
    }
  }
}
