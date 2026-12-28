import type { ListResponse } from 'imapflow';
import type { Account } from '../config/types.js';
import type { ImapClient } from '../imap/client.js';
import { mailFolders } from '../imap/mailboxes.js';
import { knownNames } from './labels.js';

/** The names a filter of the account may use; null when it can have no rule about folders (D108). */
export type SeenNames = readonly string[] | null;

export function namesListed(
  client: Pick<ImapClient, 'capabilities'>,
  gmail: boolean,
  listed: readonly ListResponse[],
): SeenNames {
  // Gmail set up as another server: a mail in the inbox can carry the label that is to be hidden.
  if (!gmail && client.capabilities.has('X-GM-EXT-1')) return null;
  return knownNames(mailFolders(listed), gmail);
}

type Connection = Pick<Account, 'key' | 'connectionKey' | 'provider'>;

/**
 * The names each account had when its mail server was last asked, so that the overview can tell that
 * a filter names what is gone without waiting for a mail server (D123). In memory only, and nothing
 * decides by it what may be seen: Visibility asks the server every time.
 */
export class SeenLabels {
  readonly #seen = new Map<string, Connection & { names: SeenNames }>();

  note({ key, connectionKey, provider }: Connection, names: SeenNames): void {
    this.#seen.set(key, { key, connectionKey, provider, names });
  }

  /** Undefined if this connection of the account was not asked yet. */
  of({ key, connectionKey, provider }: Connection): SeenNames | undefined {
    const seen = this.#seen.get(key);
    const isSame = seen?.connectionKey === connectionKey && seen.provider === provider;
    return isSame ? seen.names : undefined;
  }
}
