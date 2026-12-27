import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { int } from './rows.js';

/** The newest schema this code can read and write. */
export const SCHEMA_VERSION = 4;

/** The CLI opens the same file while the server runs, so a writer waits for the lock. */
const BUSY_TIMEOUT_MS = 5000;

/** Live databases were created with this text: change the schema only in a new migration. */
const VERSION_1 = `
CREATE TABLE grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE tokens (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES grants (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX tokens_grant_id ON tokens (grant_id);
CREATE TABLE login_failures (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX login_failures_at ON login_failures (at);
CREATE INDEX login_failures_ip ON login_failures (ip, at);
CREATE TABLE totp_steps (
  step INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);
`;

/** ADD COLUMN puts the new column last. */
const VERSION_1_TO_2 = `
ALTER TABLE login_failures ADD COLUMN surface TEXT NOT NULL DEFAULT 'public';
CREATE TABLE accounts (
  key TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL,
  username TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('gmail', 'imap')),
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL,
  password BLOB NOT NULL,
  description TEXT,
  signature TEXT,
  mailboxes TEXT NOT NULL,
  limit_level TEXT NOT NULL CHECK (limit_level IN ('read', 'draft', 'send')),
  ask_before_send INTEGER NOT NULL CHECK (ask_before_send IN (0, 1)),
  test_result TEXT CHECK (test_result IN ('ok', 'rejected', 'unreachable')),
  tested_at INTEGER
);
CREATE TABLE endpoints (
  key TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);
CREATE TABLE endpoint_access (
  endpoint_key TEXT NOT NULL REFERENCES endpoints (key) ON DELETE CASCADE,
  account_key TEXT NOT NULL REFERENCES accounts (key) ON DELETE CASCADE,
  level TEXT NOT NULL CHECK (level IN ('read', 'draft', 'send')),
  PRIMARY KEY (endpoint_key, account_key)
);
CREATE TABLE settings (
  name TEXT PRIMARY KEY,
  value BLOB NOT NULL
);
`;

/** How an account signs in (D77), and whether Google ended that sign-in (D83). */
const VERSION_2_TO_3 = `
ALTER TABLE accounts ADD COLUMN auth TEXT NOT NULL DEFAULT 'password'
  CHECK (auth IN ('password', 'google'));
ALTER TABLE accounts ADD COLUMN sign_in_needed INTEGER NOT NULL DEFAULT 0
  CHECK (sign_in_needed IN (0, 1));
`;

/**
 * The mail filters (D91) and who wrote a draft (D100). A filter has its own table and not a column
 * of endpoint_access, because it outlives the level (D95). own_drafts names an endpoint without a
 * reference: the built-in /mcp is not in endpoints. Its message_id is NULL where the draft's id is
 * enough to know it by.
 */
const VERSION_3_TO_4 = `
ALTER TABLE accounts ADD COLUMN filter TEXT;
CREATE TABLE endpoint_filters (
  endpoint_key TEXT NOT NULL REFERENCES endpoints (key) ON DELETE CASCADE,
  account_key TEXT NOT NULL REFERENCES accounts (key) ON DELETE CASCADE,
  rule TEXT NOT NULL,
  PRIMARY KEY (endpoint_key, account_key)
);
CREATE TABLE own_drafts (
  account_key TEXT NOT NULL REFERENCES accounts (key) ON DELETE CASCADE,
  draft TEXT NOT NULL,
  message_id TEXT,
  endpoint_key TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (account_key, draft)
);
`;

/** The step at index n raises version n to n + 1; an empty database is version 0. */
const STEPS = [VERSION_1, VERSION_1_TO_2, VERSION_2_TO_3, VERSION_3_TO_4];

/** Runs a step of opening `path` and names the file if it fails. */
function opening<T>(path: string, step: () => T): T {
  try {
    return step();
  } catch (err) {
    // SQLite's own message ("unable to open database file") does not say which file. The path
    // is no secret, and it is what a missing or read-only data volume needs to show.
    const reason = err instanceof Error ? err.message : 'unknown error';
    throw new Error(`Cannot open the database ${path}: ${reason}`, { cause: err });
  }
}

/** Opens a file and writes nothing into it; the settings here belong to the connection only. */
export function openFile(path: string): DatabaseSync {
  return opening(
    path,
    () => new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true }),
  );
}

/**
 * Opens (and on first use creates) the server's database without touching its schema;
 * ':memory:' gives a private in-memory one.
 */
export function openRaw(path: string): DatabaseSync {
  if (path !== ':memory:') opening(path, () => mkdirSync(dirname(path), { recursive: true }));
  const db = openFile(path);
  try {
    // An in-memory database keeps journal_mode=memory; the pragma is harmless there.
    db.exec('PRAGMA journal_mode = WAL');
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** 0 for a database without a schema. Throws if the version is newer than SCHEMA_VERSION. */
export function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get();
  const version = row === undefined ? 0 : int(row, 'user_version');
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `The database was written by a newer version (schema ${String(version)}, supported ${String(SCHEMA_VERSION)}).`,
    );
  }
  return version;
}

/**
 * From version `from` to SCHEMA_VERSION. Call it inside a transaction: on its own a failure would
 * leave half of it.
 */
export function migrate(db: DatabaseSync, from: number): void {
  for (const step of STEPS.slice(from)) db.exec(step);
  db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION)}`);
}

/**
 * Empty database to SCHEMA_VERSION. Call it inside a transaction. It takes the same steps as a live
 * database did, so the two cannot differ, not even in column order.
 */
export function createSchema(db: DatabaseSync): void {
  migrate(db, 0);
}

/** Commits what `run` did, or rolls all of it back if it throws. */
export function inTransaction<T>(db: DatabaseSync, run: () => T): T {
  // IMMEDIATE takes the write lock first, so what `run` reads cannot change before it writes.
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    // SQLite rolls back by itself on some errors (a full disk); a second ROLLBACK would then
    // throw and hide the real one.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}
