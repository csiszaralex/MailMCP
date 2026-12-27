import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import { createTransport, type SMTPTransportOptions } from 'nodemailer';
import type {
  Account,
  Credential,
  CredentialLookup,
  MailboxOverrides,
} from '../../src/config/types.js';
import {
  imapConnectionOptions,
  imapConnector,
  type ImapClientFactory,
} from '../../src/imap/client.js';
import type { ConnectionTesterDeps } from '../../src/mail/connection-test.js';
import { smtpSender, smtpTransportOptions, type SmtpSend } from '../../src/smtp/sender.js';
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

function plainImapOptions(acc: Account, credential: Credential): ImapFlowOptions {
  return { ...imapConnectionOptions(acc, credential, false), secure: false, doSTARTTLS: false };
}

function plainSmtpOptions(acc: Account, credential: Credential): SMTPTransportOptions {
  return { ...smtpTransportOptions(acc, credential, false), requireTLS: false, ignoreTLS: true };
}

/** tlsConnector over plaintext: only tests and measurements may connect without TLS. */
export function plainConnector(credentialFor: CredentialLookup): ImapClientFactory {
  return imapConnector(credentialFor, plainImapOptions);
}

/** Plaintext IMAP with any password. */
export function connectAs(password: string): ImapClientFactory {
  return plainConnector(() => Promise.resolve({ password }));
}

/** tlsSmtpSender over plaintext: only tests and measurements may send without TLS. */
export function plainSender(credentialFor: CredentialLookup): SmtpSend {
  return smtpSender(credentialFor, plainSmtpOptions);
}

/** Plaintext SMTP with the password every GreenMail user has. */
export const plainSmtpSend: SmtpSend = plainSender(() =>
  Promise.resolve({ password: GREENMAIL_PASSWORD }),
);

/** The two logins of ConnectionTester without TLS: only tests may use them. */
export const plainLogins: Pick<ConnectionTesterDeps, 'connectImap' | 'verifySmtp'> = {
  connectImap: async (acc, credential, signal) => {
    signal.throwIfAborted();
    const client = new ImapFlow(plainImapOptions(acc, credential));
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
  verifySmtp: async (acc, credential, signal) => {
    signal.throwIfAborted();
    const transport = createTransport({
      ...plainSmtpOptions(acc, credential),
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
