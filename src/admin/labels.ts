import type { Account } from '../config/types.js';
import { knownNames } from '../filter/labels.js';
import { namesListed, type SeenLabels } from '../filter/seen-labels.js';
import { mailFolders } from '../imap/mailboxes.js';
import type { ImapPool } from '../imap/pool.js';

/** How long the filter editor waits for the mail server. Without the list a name can be typed. */
const LABELS_TIMEOUT_MS = 10_000;

/** The labels or folders a filter of the account can name; null if they cannot be had now. */
export type LabelLister = (account: Account) => Promise<string[] | null>;

/**
 * Lists over the connection of the pool, so with the stored credential of an object of
 * Snapshot.mailAccounts, and with no new login while the server refuses it. The names are those the
 * check of a filter knows (Visibility), and like there `seen` is told them.
 */
export function labelLister(
  pool: Pick<ImapPool, 'use'>,
  seen: Pick<SeenLabels, 'note'>,
  timeoutMs = LABELS_TIMEOUT_MS,
): LabelLister {
  return async (account) => {
    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
      }, timeoutMs);
    });
    // Handles its own error, so one that comes after the time is up is no unhandled rejection.
    const list = async (): Promise<string[] | null> => {
      try {
        const gmail = account.provider === 'gmail';
        const listed = await pool.use(account, async (client) => {
          const boxes = await client.list();
          seen.note(account, namesListed(client, gmail, boxes));
          return boxes;
        });
        // Gmail's INBOX is both a folder and a system label.
        return [...new Set(knownNames(mailFolders(listed), gmail))];
      } catch {
        return null;
      }
    };
    try {
      return await Promise.race([list(), timeUp]);
    } finally {
      clearTimeout(timer);
    }
  };
}
