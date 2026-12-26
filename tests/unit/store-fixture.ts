import { DatabaseSync } from 'node:sqlite';
import { createSchema, inTransaction, openRaw } from '../../src/store/schema.js';
import { Store } from '../../src/store/store.js';

/**
 * The tables as phase 4 wrote them. A frozen copy on purpose: the live databases have this schema,
 * so it must not follow a later change in src/store/schema.ts.
 */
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
PRAGMA user_version = 1;
`;

/** A database as the phase 4 server created it. */
export function openVersion1(path = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(VERSION_1);
  return db;
}

/** A new database of version 2. */
export function openVersion2(path = ':memory:'): DatabaseSync {
  const db = openRaw(path);
  inTransaction(db, () => {
    createSchema(db);
  });
  return db;
}

/** A Store on a new in-memory database of version 2. The caller closes the db. */
export function openTestStore(): { db: DatabaseSync; store: Store } {
  const db = openVersion2();
  return { db, store: new Store(db) };
}

/** The version and every table and index, as SQLite keeps them. */
export function schemaOf(db: DatabaseSync): object {
  return {
    version: db.prepare('PRAGMA user_version').get(),
    objects: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all(),
  };
}
