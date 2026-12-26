import { ImapFlow } from 'imapflow';
import { createTransport } from 'nodemailer';
import type { Account, MailboxOverrides } from '../../src/config/types.js';
import type { ImapClientFactory } from '../../src/imap/client.js';
import type { SmtpSend } from '../../src/smtp/sender.js';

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
    description: undefined,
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
