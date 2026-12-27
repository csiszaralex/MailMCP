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

/** What phase 5 added to them, frozen for the same reason. */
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
PRAGMA user_version = 2;
`;

/** What the Google sign-in added, frozen for the same reason. */
const VERSION_2_TO_3 = `
ALTER TABLE accounts ADD COLUMN auth TEXT NOT NULL DEFAULT 'password'
  CHECK (auth IN ('password', 'google'));
ALTER TABLE accounts ADD COLUMN sign_in_needed INTEGER NOT NULL DEFAULT 0
  CHECK (sign_in_needed IN (0, 1));
PRAGMA user_version = 3;
`;

/** A database as the phase 4 server created it. */
export function openVersion1(path = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(VERSION_1);
  return db;
}

/** A database as the phase 5 server created it. */
export function openVersion2(path = ':memory:'): DatabaseSync {
  const db = openVersion1(path);
  db.exec(VERSION_1_TO_2);
  return db;
}

/** A database as the server before the mail filter created it; `seed` runs while it is version 2. */
export function openVersion3(
  path = ':memory:',
  seed: (db: DatabaseSync) => void = () => undefined,
): DatabaseSync {
  const db = openVersion2(path);
  seed(db);
  db.exec(VERSION_2_TO_3);
  return db;
}

/** A new database of the newest version. */
export function openCurrent(path = ':memory:'): DatabaseSync {
  const db = openRaw(path);
  inTransaction(db, () => {
    createSchema(db);
  });
  return db;
}

/**
 * An account as the code before schema version 3 sealed it. Kept as bytes, because live databases
 * hold such values: whatever changes, this one must still open.
 */
export const SEALED_IN_VERSION_2 = {
  dataKey: Buffer.from('00112233445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f', 'hex'),
  password: 'invented pinned password',
  binding: {
    key: 'work',
    provider: 'imap',
    username: 'alex@example.com',
    imap: { host: 'imap.example.com', port: 993 },
    smtp: { host: 'smtp.example.com', port: 465 },
  },
  sealed: Buffer.from(
    '0140802cccbf8847d5f3eee29d09a0829e3c2504b7b373c9597a91cfce52805d01305cea6469b39b0b096ad8b9f4294423c5ba181a',
    'hex',
  ),
  /** The key_check setting, sealed by the same code. */
  sealedCheck: Buffer.from(
    '01d06f89945b7d51696205878b8acaf53357b67411b4ae9d97c9b1d90a779f1ea4433847',
    'hex',
  ),
} as const;

/** One account with that password, one endpoint that reaches it, and a finished import. */
export function seedVersion2(db: DatabaseSync): void {
  const { binding, sealed, sealedCheck } = SEALED_IN_VERSION_2;
  const { key, provider, username, imap, smtp } = binding;
  db.prepare(
    `INSERT INTO accounts VALUES (?, 1, 'office', 'Office', 'alex@example.com', ?, ?, ?, ?, ?, ?, ?,
       'Orders', 'Best regards', '{"sent":"Sent mail"}', 'send', 0, 'ok', 5)`,
  ).run(key, username, provider, imap.host, imap.port, smtp.host, smtp.port, sealed);
  db.exec(`INSERT INTO endpoints VALUES ('endpoint-1', 1, 'home', 'Home')`);
  db.prepare(`INSERT INTO endpoint_access VALUES ('endpoint-1', ?, 'draft')`).run(key);
  const setting = db.prepare('INSERT INTO settings VALUES (?, ?)');
  setting.run('key_check', sealedCheck);
  setting.run('import_done', Uint8Array.of(1));
}

/** A Store on a new in-memory database of the newest version. The caller closes the db. */
export function openTestStore(): { db: DatabaseSync; store: Store } {
  const db = openCurrent();
  return { db, store: new Store(db) };
}

/** The version and every table and index, as SQLite keeps them. */
export function schemaOf(db: DatabaseSync): object {
  return {
    version: db.prepare('PRAGMA user_version').get(),
    objects: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all(),
  };
}
