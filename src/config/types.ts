import type { AccessLevel, MailboxOverrides } from './schema.js';

export type { AccessLevel, MailboxOverrides };

export type Provider = 'gmail' | 'imap';

/** How the server signs in to an account; 'google' only for provider 'gmail' (D77). */
export type AuthMethod = 'password' | 'google';

/** Where a mail server listens. */
export interface ServerAddress {
  host: string;
  port: number;
}

export interface Account {
  /** Internal key: never changes, never shown. Message, thread and cursor ids carry it (D54). */
  key: string;
  /**
   * Meant to change whenever the connection or the secret changes. ImapPool keys connections and
   * login back-offs by it, so an old and a new version of an account never share either (D66).
   */
  connectionKey: string;
  /** The id the AI uses; the owner can change it. */
  id: string;
  /** Display name. */
  name: string;
  address: string;
  /** IMAP/SMTP login name; defaults to the address. */
  username: string;
  provider: Provider;
  auth: AuthMethod;
  /** The level in force where this object is used: the limit, or the endpoint's effective level. */
  level: AccessLevel;
  /** The owner wants to be asked before every send (D64); askMeta in tools/scope.ts tells the client. */
  askBeforeSend: boolean;
  signature: string | undefined;
  /** What the account is for, in the owner's words (D52). */
  description: string | undefined;
  imap: ServerAddress;
  smtp: ServerAddress;
  mailboxes: MailboxOverrides;
}

/** What the server logs in with: an app password, or a Google refresh token. */
export interface Secret {
  auth: AuthMethod;
  value: string;
}

/**
 * An account's IMAP/SMTP password. Kept out of Account, so code that gets accounts never holds it.
 * It takes the account object, not a key, so a lookup can tell an old version from the new one.
 */
export type PasswordLookup = (account: Account) => string;

export interface Config {
  accounts: Account[];
  /** Only for the connection factory; never hand it to the tool layer. */
  passwordFor: PasswordLookup;
}
