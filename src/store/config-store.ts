import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { parseJsonText } from '../boundary.js';
import { ACCESS_LEVELS, mailboxOverridesSchema } from '../config/schema.js';
import type { AccessLevel, Account, MailboxOverrides } from '../config/types.js';
import { parseRule, type FilterRule } from '../filter/rule.js';
import { blob, changedOne, int, oneOf, text, textOrNull, type Row } from './rows.js';

/** The last connection test of an account; `at` is in milliseconds. */
export interface TestRecord {
  result: 'ok' | 'rejected' | 'unreachable';
  at: number;
}

/** A mail filter as it is stored. */
export interface StoredFilter {
  json: string;
  /** null: the text cannot be read, which is never "no filter" (D110). */
  rule: FilterRule | null;
}

export interface AccountRow extends Omit<Account, 'connectionKey' | 'level'> {
  /** The highest level any endpoint can give (D60). */
  limit: AccessLevel;
  /** The app password or the Google refresh token, as `auth` says, sealed by SecretBox. */
  sealedSecret: Uint8Array;
  /** Google refused the refresh token, so the owner has to sign in again (D83). */
  signInNeeded: boolean;
  /** Counts on every endpoint (D91); null if there is none. */
  filter: StoredFilter | null;
  test: TestRecord | null;
}

export interface EndpointRow {
  key: string;
  slug: string;
  /** Display name. */
  name: string;
  /** The endpoint's own level by account key. An account that is not in it has no access (D60). */
  access: ReadonlyMap<string, AccessLevel>;
  /** The endpoint's own filters by account key, also of accounts it has no level for (D95). */
  filters: ReadonlyMap<string, StoredFilter>;
}

/** `key_check` is SecretBox.sealCheck (D55), `import_done` marks the finished import (D57). */
export type SettingName = 'key_check' | 'import_done';

/** The error leaves the value out: folder names are the owner's data. */
function mailboxes(row: Row): MailboxOverrides {
  const json = text(row, 'mailboxes');
  let parsed;
  try {
    parsed = mailboxOverridesSchema.safeParse(parseJsonText(json));
  } catch {
    parsed = undefined;
  }
  if (parsed?.success !== true) throw new Error('Store column mailboxes is not valid.');
  return parsed.data;
}

function testRecord(row: Row): TestRecord | null {
  if (textOrNull(row, 'test_result') === null) return null;
  return {
    result: oneOf(row, 'test_result', ['ok', 'rejected', 'unreachable']),
    at: int(row, 'tested_at'),
  };
}

const toFilter = (json: string): StoredFilter => ({ json, rule: parseRule(json) });

function toAccount(row: Row): AccountRow {
  const filter = textOrNull(row, 'filter');
  return {
    key: text(row, 'key'),
    id: text(row, 'id'),
    name: text(row, 'name'),
    address: text(row, 'address'),
    username: text(row, 'username'),
    provider: oneOf(row, 'provider', ['gmail', 'imap']),
    auth: oneOf(row, 'auth', ['password', 'google']),
    imap: { host: text(row, 'imap_host'), port: int(row, 'imap_port') },
    smtp: { host: text(row, 'smtp_host'), port: int(row, 'smtp_port') },
    // The column kept its name when it began to hold tokens too.
    sealedSecret: blob(row, 'password'),
    signInNeeded: int(row, 'sign_in_needed') === 1,
    description: textOrNull(row, 'description') ?? undefined,
    signature: textOrNull(row, 'signature') ?? undefined,
    mailboxes: mailboxes(row),
    limit: oneOf(row, 'limit_level', ACCESS_LEVELS),
    askBeforeSend: int(row, 'ask_before_send') === 1,
    filter: filter === null ? null : toFilter(filter),
    test: testRecord(row),
  };
}

/** The named parameters of the update of an account, and most of those of the insert. */
function accountValues(row: Omit<AccountRow, 'filter'>): Record<string, SQLInputValue> {
  return {
    key: row.key,
    id: row.id,
    name: row.name,
    address: row.address,
    username: row.username,
    provider: row.provider,
    imap_host: row.imap.host,
    imap_port: row.imap.port,
    smtp_host: row.smtp.host,
    smtp_port: row.smtp.port,
    password: row.sealedSecret,
    auth: row.auth,
    sign_in_needed: row.signInNeeded ? 1 : 0,
    description: row.description ?? null,
    signature: row.signature ?? null,
    mailboxes: JSON.stringify(row.mailboxes),
    limit_level: row.limit,
    ask_before_send: row.askBeforeSend ? 1 : 0,
    test_result: row.test?.result ?? null,
    tested_at: row.test?.at ?? null,
  };
}

/** Works from schema version 2 on, so a start can read a setting before it raises the version. */
export function readSetting(db: DatabaseSync, name: SettingName): Uint8Array | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE name = ?').get(name);
  return row === undefined ? undefined : blob(row, 'value');
}

/**
 * The accounts, the endpoints and the settings of a database of the newest schema version. It opens
 * no transaction: endpoints(), insertEndpoint() and updateEndpoint() run several statements, so call
 * them inside one (inTransaction). Lists are in the order the rows were added.
 */
export class ConfigStore {
  private readonly db: DatabaseSync;
  private readonly accountsStmt: StatementSync;
  private readonly insertAccountStmt: StatementSync;
  private readonly updateAccountStmt: StatementSync;
  private readonly setAccountFilterStmt: StatementSync;
  private readonly deleteAccountStmt: StatementSync;
  private readonly endpointsStmt: StatementSync;
  private readonly insertEndpointStmt: StatementSync;
  private readonly updateEndpointStmt: StatementSync;
  private readonly deleteEndpointStmt: StatementSync;
  private readonly accessStmt: StatementSync;
  private readonly setAccessStmt: StatementSync;
  private readonly deleteAccessStmt: StatementSync;
  private readonly clearAccessStmt: StatementSync;
  private readonly filtersStmt: StatementSync;
  private readonly setEndpointFilterStmt: StatementSync;
  private readonly deleteEndpointFilterStmt: StatementSync;
  private readonly setSettingStmt: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.accountsStmt = db.prepare('SELECT * FROM accounts ORDER BY position');
    // One more than the highest position, not the row count: after a deletion that may be in use.
    this.insertAccountStmt = db.prepare(
      `INSERT INTO accounts (key, position, id, name, address, username, provider,
         imap_host, imap_port, smtp_host, smtp_port, password, description, signature,
         mailboxes, limit_level, ask_before_send, test_result, tested_at,
         auth, sign_in_needed, filter)
       VALUES (:key, (SELECT COALESCE(MAX(position), 0) + 1 FROM accounts), :id, :name, :address,
         :username, :provider, :imap_host, :imap_port, :smtp_host, :smtp_port, :password,
         :description, :signature, :mailboxes, :limit_level, :ask_before_send, :test_result,
         :tested_at, :auth, :sign_in_needed, :filter)`,
    );
    this.updateAccountStmt = db.prepare(
      `UPDATE accounts SET id = :id, name = :name, address = :address, username = :username,
         provider = :provider, imap_host = :imap_host, imap_port = :imap_port,
         smtp_host = :smtp_host, smtp_port = :smtp_port, password = :password,
         description = :description, signature = :signature, mailboxes = :mailboxes,
         limit_level = :limit_level, ask_before_send = :ask_before_send,
         test_result = :test_result, tested_at = :tested_at, auth = :auth,
         sign_in_needed = :sign_in_needed
       WHERE key = :key`,
    );
    this.setAccountFilterStmt = db.prepare('UPDATE accounts SET filter = ? WHERE key = ?');
    this.deleteAccountStmt = db.prepare('DELETE FROM accounts WHERE key = ?');
    this.endpointsStmt = db.prepare('SELECT * FROM endpoints ORDER BY position');
    this.insertEndpointStmt = db.prepare(
      `INSERT INTO endpoints (key, position, slug, name)
       VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM endpoints), ?, ?)`,
    );
    this.updateEndpointStmt = db.prepare('UPDATE endpoints SET slug = ?, name = ? WHERE key = ?');
    this.deleteEndpointStmt = db.prepare('DELETE FROM endpoints WHERE key = ?');
    this.accessStmt = db.prepare(
      'SELECT account_key, level FROM endpoint_access WHERE endpoint_key = ?',
    );
    this.setAccessStmt = db.prepare(
      `INSERT INTO endpoint_access (endpoint_key, account_key, level) VALUES (?, ?, ?)
       ON CONFLICT (endpoint_key, account_key) DO UPDATE SET level = excluded.level`,
    );
    this.deleteAccessStmt = db.prepare(
      'DELETE FROM endpoint_access WHERE endpoint_key = ? AND account_key = ?',
    );
    this.clearAccessStmt = db.prepare('DELETE FROM endpoint_access WHERE endpoint_key = ?');
    this.filtersStmt = db.prepare(
      'SELECT account_key, rule FROM endpoint_filters WHERE endpoint_key = ?',
    );
    this.setEndpointFilterStmt = db.prepare(
      `INSERT INTO endpoint_filters (endpoint_key, account_key, rule) VALUES (?, ?, ?)
       ON CONFLICT (endpoint_key, account_key) DO UPDATE SET rule = excluded.rule`,
    );
    this.deleteEndpointFilterStmt = db.prepare(
      'DELETE FROM endpoint_filters WHERE endpoint_key = ? AND account_key = ?',
    );
    this.setSettingStmt = db.prepare(
      `INSERT INTO settings (name, value) VALUES (?, ?)
       ON CONFLICT (name) DO UPDATE SET value = excluded.value`,
    );
  }

  accounts(): AccountRow[] {
    return this.accountsStmt.all().map(toAccount);
  }

  endpoints(): EndpointRow[] {
    return this.endpointsStmt.all().map((row) => {
      const key = text(row, 'key');
      return {
        key,
        slug: text(row, 'slug'),
        name: text(row, 'name'),
        access: this.accessOf(key),
        filters: this.filtersOf(key),
      };
    });
  }

  /** Puts the account last. */
  insertAccount(row: AccountRow): void {
    this.insertAccountStmt.run({ ...accountValues(row), filter: row.filter?.json ?? null });
  }

  /**
   * Replaces everything but the key, the position and the filter, which only setAccountFilter writes:
   * no other save can then change a filter, or repair or lose one that cannot be read. Throws if the
   * account is not there.
   */
  updateAccount(row: Omit<AccountRow, 'filter'>): void {
    if (!changedOne(this.updateAccountStmt.run(accountValues(row)))) {
      throw new Error('No stored account has this key.');
    }
  }

  /** null removes the filter. */
  setAccountFilter(key: string, json: string | null): void {
    this.setAccountFilterStmt.run(json, key);
  }

  /**
   * Also removes every endpoint's access to it, its filters and the owners of its drafts. False if
   * there is no such account.
   */
  deleteAccount(key: string): boolean {
    return changedOne(this.deleteAccountStmt.run(key));
  }

  /** Puts the endpoint last. */
  insertEndpoint(row: EndpointRow): void {
    this.insertEndpointStmt.run(row.key, row.slug, row.name);
    this.writeAccess(row);
    for (const [accountKey, { json }] of row.filters) {
      this.setEndpointFilter(row.key, accountKey, json);
    }
  }

  /**
   * Replaces everything but the key, the position and the filters, as updateAccount does. Throws if
   * the endpoint is not there.
   */
  updateEndpoint(row: Omit<EndpointRow, 'filters'>): void {
    if (!changedOne(this.updateEndpointStmt.run(row.slug, row.name, row.key))) {
      throw new Error('No stored endpoint has this key.');
    }
    this.clearAccessStmt.run(row.key);
    this.writeAccess(row);
  }

  /** False if there is no such endpoint. */
  deleteEndpoint(key: string): boolean {
    return changedOne(this.deleteEndpointStmt.run(key));
  }

  /** The endpoint's own level for one account; null takes the access away, its filter stays (D95). */
  setAccess(endpointKey: string, accountKey: string, level: AccessLevel | null): void {
    if (level === null) this.deleteAccessStmt.run(endpointKey, accountKey);
    else this.setAccessStmt.run(endpointKey, accountKey, level);
  }

  /** The endpoint's own filter for one account, with or without a level; null removes it. */
  setEndpointFilter(endpointKey: string, accountKey: string, json: string | null): void {
    if (json === null) this.deleteEndpointFilterStmt.run(endpointKey, accountKey);
    else this.setEndpointFilterStmt.run(endpointKey, accountKey, json);
  }

  setting(name: SettingName): Uint8Array | undefined {
    return readSetting(this.db, name);
  }

  setSetting(name: SettingName, value: Uint8Array): void {
    this.setSettingStmt.run(name, value);
  }

  private accessOf(endpointKey: string): Map<string, AccessLevel> {
    return new Map(
      this.accessStmt
        .all(endpointKey)
        .map((row) => [text(row, 'account_key'), oneOf(row, 'level', ACCESS_LEVELS)]),
    );
  }

  private filtersOf(endpointKey: string): Map<string, StoredFilter> {
    return new Map(
      this.filtersStmt
        .all(endpointKey)
        .map((row) => [text(row, 'account_key'), toFilter(text(row, 'rule'))]),
    );
  }

  private writeAccess(row: Omit<EndpointRow, 'filters'>): void {
    for (const [accountKey, level] of row.access) this.setAccess(row.key, accountKey, level);
  }
}
