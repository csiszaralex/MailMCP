import type { AccessLevel, MailboxOverrides } from './schema.js';

export type { AccessLevel, MailboxOverrides };

export type Provider = 'gmail' | 'imap';

/** Where a mail server listens. */
export interface ServerAddress {
  host: string;
  port: number;
}

export interface Account {
  /** Internal key: never changes, never shown. Message, thread and cursor ids carry it (D54). */
  key: string;
  /** Meant to change whenever the connection or the password changes; nothing uses it yet. */
  connectionKey: string;
  /** The id the AI uses; the owner can change it. */
  id: string;
  /** Display name. */
  name: string;
  address: string;
  /** IMAP/SMTP login name; defaults to the address. */
  username: string;
  provider: Provider;
  /** The level in force where this object is used: the limit, or the endpoint's effective level. */
  level: AccessLevel;
  /** The owner wants to be asked before every send (D64); nothing reads it yet. */
  askBeforeSend: boolean;
  signature: string | undefined;
  /** What the account is for, in the owner's words (D52). */
  description: string | undefined;
  imap: ServerAddress;
  smtp: ServerAddress;
  mailboxes: MailboxOverrides;
}

/** An account's IMAP/SMTP password. Kept out of Account, so code that gets accounts never holds it. */
export type PasswordLookup = (accountKey: string) => string;

export interface Config {
  accounts: Account[];
  /** Only for the connection factory; never hand it to the tool layer. */
  passwordFor: PasswordLookup;
}
