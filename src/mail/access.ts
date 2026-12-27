import type { Snapshot } from '../config/snapshot.js';
import { MailError } from '../errors.js';
import type { ImapPool } from '../imap/pool.js';
import type { Logger } from '../log.js';
import type { ToolDeps } from '../server.js';
import type { SmtpSend } from '../smtp/sender.js';
import { ImapMailProvider } from './imap-provider.js';
import { ImapMailWriter } from './imap-writer.js';

/**
 * The mail access of a snapshot, built on its first use. A request keeps the one of its own
 * snapshot, so it never gets the servers or the password of a newer one (D65). The providers and
 * writers get the objects of Snapshot.mailAccounts: only those work for a password.
 */
export function mailAccess(
  pool: ImapPool,
  smtp: SmtpSend,
  log: Logger,
): (snapshot: Snapshot) => ToolDeps {
  // Weak, so an old snapshot goes away with the last request that holds it.
  const built = new WeakMap<Snapshot, ToolDeps>();
  return (snapshot) => {
    const known = built.get(snapshot);
    if (known !== undefined) return known;
    const access = new Map(
      [...snapshot.mailAccounts].map(([key, account]) => {
        const provider = new ImapMailProvider(account, pool);
        return [key, { provider, writer: new ImapMailWriter(account, pool, provider, smtp) }];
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
    built.set(snapshot, deps);
    return deps;
  };
}
