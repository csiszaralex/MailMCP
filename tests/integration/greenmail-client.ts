import { ImapFlow } from 'imapflow';
import { createTransport } from 'nodemailer';
import type { Account, MailboxOverrides, PasswordLookup } from '../../src/config/types.js';
import type { ImapClientFactory } from '../../src/imap/client.js';
import type { ConnectionTesterDeps } from '../../src/mail/connection-test.js';
import type { SmtpSend } from '../../src/smtp/sender.js';
import { accountNamed } from '../unit/account-fixture.js';

/**
 * The client side of the GreenMail test server, without testcontainers: the attachment memory
 * measurement (scripts/attachment-memory-server.ts) imports it into the measured process.
 */

/** Every GreenMail user startGreenMail creates has this password. */
export const GREENMAIL_PASSWORD = 'secret';

/**
 * Mailbox overrides for writer tests. GreenMail sends no SPECIAL-USE flags, so the overrides keep
 * the tests independent of imapflow guessing special use from folder names. seed() and the memory
 * measurement (seedMails in scripts/measure-attachment-memory.ts) create them.
 */
export const WRITE_MAILBOXES = {
  drafts: 'Drafts',
  sent: 'Sent',
  trash: 'Trash',
  junk: 'Junk',
  archive: 'Archive',
} satisfies MailboxOverrides;

function userAccount(
  id: string,
  user: string,
  host: string,
  imapPort: number,
  smtpPort: number,
): Account {
  return accountNamed(id, {
    address: `${user}@example.com`,
    username: user,
    imap: { host, port: imapPort },
    smtp: { host, port: smtpPort },
  });
}

/** The two GreenMail users as accounts: alice (id "test") and bob (id "bob"). */
export function greenMailAccounts(
  host: string,
  imapPort: number,
  smtpPort: number,
): { account: Account; bob: Account } {
  return {
    account: userAccount('test', 'alice', host, imapPort, smtpPort),
    bob: userAccount('bob', 'bob', host, imapPort, smtpPort),
  };
}

function plainImapFlow(acc: Account, password: string): ImapFlow {
  return new ImapFlow({
    host: acc.imap.host,
    port: acc.imap.port,
    secure: false,
    doSTARTTLS: false,
    auth: { user: acc.username, pass: password },
    logger: false,
    disableAutoIdle: true,
  });
}

/** Plaintext IMAP: only tests and measurements may connect without TLS. */
export function plainConnector(passwordFor: PasswordLookup): ImapClientFactory {
  return async (acc) => {
    const client = plainImapFlow(acc, passwordFor(acc));
    await client.connect();
    return client;
  };
}

/** Plaintext IMAP with any password. */
export function connectAs(password: string): ImapClientFactory {
  return plainConnector(() => password);
}

/** The two logins of ConnectionTester without TLS: only tests may use them. */
export const plainLogins: Pick<ConnectionTesterDeps, 'connectImap' | 'verifySmtp'> = {
  connectImap: async (acc, password, signal) => {
    signal.throwIfAborted();
    const client = plainImapFlow(acc, password);
    client.on('error', () => undefined);
    signal.addEventListener(
      'abort',
      () => {
        client.close();
      },
      { once: true },
    );
    await client.connect();
    return client;
  },
  verifySmtp: async (acc, password, signal) => {
    signal.throwIfAborted();
    const transport = createTransport({
      host: acc.smtp.host,
      port: acc.smtp.port,
      secure: false,
      ignoreTLS: true,
      auth: { user: acc.username, pass: password },
      // Without this, verify() succeeds without a login on a server that does not offer AUTH.
      forceAuth: true,
      // Unlike verifySmtp, nothing here closes on abort: these limits end a stalled attempt.
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 5_000,
    });
    try {
      await transport.verify();
    } finally {
      transport.close();
    }
  },
};

/** Plaintext SMTP with the sending account's password: only tests may send without TLS. */
export const plainSmtpSend: SmtpSend = async (acc, raw, envelope) => {
  const transport = createTransport({
    host: acc.smtp.host,
    port: acc.smtp.port,
    secure: false,
    ignoreTLS: true,
    auth: { user: acc.username, pass: GREENMAIL_PASSWORD },
  });
  try {
    const info = await transport.sendMail({
      envelope: { from: envelope.from, to: envelope.to },
      raw,
    });
    return { rejected: info.rejected };
  } finally {
    transport.close();
  }
};
