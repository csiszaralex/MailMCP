import { ImapFlow } from 'imapflow';
import type { Account } from '../../src/config/types.js';
import type { ImapClientFactory } from '../../src/imap/client.js';

/**
 * The client side of the GreenMail test server, without testcontainers: the attachment memory
 * measurement (scripts/attachment-memory-server.ts) imports it into the measured process.
 */

/** Every GreenMail user startGreenMail creates has this password. */
export const GREENMAIL_PASSWORD = 'secret';

function testAccount(
  id: string,
  user: string,
  host: string,
  imapPort: number,
  smtpPort: number,
): Account {
  return {
    id,
    owner: 'alex',
    address: `${user}@example.com`,
    username: user,
    provider: 'imap',
    level: 'read',
    signature: undefined,
    imap: { host, port: imapPort },
    smtp: { host, port: smtpPort },
    mailboxes: {},
  };
}

/** The two GreenMail users as accounts: alice (id "test") and bob (id "bob"). */
export function greenMailAccounts(
  host: string,
  imapPort: number,
  smtpPort: number,
): { account: Account; bob: Account } {
  return {
    account: testAccount('test', 'alice', host, imapPort, smtpPort),
    bob: testAccount('bob', 'bob', host, imapPort, smtpPort),
  };
}

/** Plaintext IMAP with any password: only tests and measurements may connect without TLS. */
export function connectAs(password: string): ImapClientFactory {
  return async (acc) => {
    const client = new ImapFlow({
      host: acc.imap.host,
      port: acc.imap.port,
      secure: false,
      doSTARTTLS: false,
      auth: { user: acc.username, pass: password },
      logger: false,
      disableAutoIdle: true,
    });
    await client.connect();
    return client;
  };
}
