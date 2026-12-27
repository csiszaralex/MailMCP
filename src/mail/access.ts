import type { AccountFilter, Endpoint, Snapshot } from '../config/snapshot.js';
import { MailError } from '../errors.js';
import type { SearchIndex } from '../filter/index-builder.js';
import type { ImapPool } from '../imap/pool.js';
import type { Logger } from '../log.js';
import type { ToolDeps } from '../server.js';
import type { SmtpSend } from '../smtp/sender.js';
import type { OwnDrafts } from '../store/own-drafts.js';
import { draftOwners } from './draft-owners.js';
import { ImapMailProvider } from './imap-provider.js';
import { ImapMailWriter } from './imap-writer.js';
import { visibilityFor } from './visibility.js';

/** Every account has an entry (Endpoint.filters); one without is a bug and must not count as none. */
const filterOf = (filters: ReadonlyMap<string, AccountFilter>, key: string): AccountFilter =>
  filters.get(key) ?? { kind: 'broken' };

/**
 * The mail access of an endpoint of a snapshot, with its filters (D96), built on its first use. A
 * request keeps the one of its own snapshot, so it never gets the servers or the password of a newer
 * one (D65). The providers and writers get the objects of Snapshot.mailAccounts: only those work for
 * a password.
 */
export function mailAccess(
  pool: ImapPool,
  smtp: SmtpSend,
  log: Logger,
  ownDrafts: OwnDrafts,
  clock: () => number,
  index: SearchIndex,
): (snapshot: Snapshot, endpoint: Endpoint) => ToolDeps {
  // Weak, so an old snapshot goes away with the last request that holds it. The endpoints of a
  // snapshot are objects of its own, too.
  const built = new WeakMap<Endpoint, ToolDeps>();
  return (snapshot, endpoint) => {
    const known = built.get(endpoint);
    if (known !== undefined) return known;
    const access = new Map(
      [...snapshot.mailAccounts].map(([key, account]) => {
        const drafts = draftOwners(ownDrafts, key, endpoint.key);
        const visibility = visibilityFor({
          account,
          filter: filterOf(endpoint.filters, key),
          allFilters: filterOf(snapshot.allFilters, key),
          drafts,
          clock,
        });
        const provider = new ImapMailProvider(account, pool, visibility, index);
        const writer = new ImapMailWriter(account, pool, provider, smtp, visibility, drafts);
        return [key, { provider, writer }];
      }),
    );
    const lookup = (key: string) => {
      const found = access.get(key);
      if (found === undefined) throw new MailError('unknown_account', 'Unknown account.');
      return found;
    };
    const deps: ToolDeps = {
      providerFor: (key) => lookup(key).provider,
      writerFor: (key) => lookup(key).writer,
      log,
    };
    built.set(endpoint, deps);
    return deps;
  };
}
