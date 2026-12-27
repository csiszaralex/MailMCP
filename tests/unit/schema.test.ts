import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSchema,
  inTransaction,
  migrate,
  openRaw,
  SCHEMA_VERSION,
  schemaVersion,
} from '../../src/store/schema.js';
import {
  openCurrent,
  openVersion1,
  openVersion2,
  openVersion3,
  schemaOf,
  seedVersion2,
} from './store-fixture.js';

const open: DatabaseSync[] = [];

function track(db: DatabaseSync): DatabaseSync {
  open.push(db);
  return db;
}

function raise(db: DatabaseSync, from: number): void {
  inTransaction(db, () => {
    migrate(db, from);
  });
}

/** Rows in every table of version 1. */
function seed(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO grants VALUES ('grant-a', 'client', 'https://mail.example.com/mcp/work', 'mail', 1, 2, NULL);
    INSERT INTO grants VALUES ('grant-b', 'client', 'https://mail.example.com/mcp', 'mail', 3, 4, 5);
    INSERT INTO tokens VALUES ('h1', 'grant-a', 'access', 100, NULL);
    INSERT INTO tokens VALUES ('h2', 'grant-a', 'refresh', 200, 50);
    INSERT INTO login_failures VALUES ('192.0.2.1', 7);
    INSERT INTO totp_steps VALUES (42, 8);
  `);
}

function rowsOf(db: DatabaseSync): object {
  return {
    grants: db.prepare('SELECT * FROM grants ORDER BY id').all(),
    tokens: db.prepare('SELECT * FROM tokens ORDER BY hash').all(),
    failures: db.prepare('SELECT ip, at FROM login_failures').all(),
    steps: db.prepare('SELECT * FROM totp_steps').all(),
  };
}

afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

describe('schema versions', () => {
  it('migrates version 1 with its grants and tokens', () => {
    const db = track(openVersion1());
    seed(db);
    const before = rowsOf(db);
    raise(db, 1);
    expect(schemaVersion(db)).toBe(4);
    expect(rowsOf(db)).toEqual(before);
    // Every failure so far came from the public login page.
    expect(db.prepare('SELECT surface FROM login_failures').all()).toEqual([{ surface: 'public' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('migrates version 2 with its accounts, which sign in with a password', () => {
    const db = track(openVersion2());
    db.exec(`
      INSERT INTO accounts VALUES ('k', 1, 'work', 'Work', 'me@example.com', 'me@example.com',
        'gmail', 'imap.gmail.com', 993, 'smtp.gmail.com', 465, x'0102', NULL, NULL, '{}', 'send', 1,
        'ok', 5);
      INSERT INTO endpoints VALUES ('e', 1, 'office', 'Office');
      INSERT INTO endpoint_access VALUES ('e', 'k', 'draft');
      INSERT INTO settings VALUES ('import_done', x'01');
    `);
    const read = (table: string) => db.prepare(`SELECT * FROM ${table}`).all();
    const rest = (): object => ['endpoints', 'endpoint_access', 'settings'].map(read);
    const before = { account: read('accounts')[0], rest: rest() };
    raise(db, 2);
    expect(schemaVersion(db)).toBe(4);
    expect(read('accounts')).toEqual([
      { ...before.account, auth: 'password', sign_in_needed: 0, filter: null },
    ]);
    expect(rest()).toEqual(before.rest);
    expect(() => {
      db.exec("UPDATE accounts SET auth = 'other'");
    }).toThrow(/CHECK/);
    expect(() => {
      db.exec('UPDATE accounts SET sign_in_needed = 2');
    }).toThrow(/CHECK/);
  });

  it('migrates version 3 with its accounts, which have no filter', () => {
    const db = track(openVersion3(':memory:', seedVersion2));
    const read = (table: string) => db.prepare(`SELECT * FROM ${table}`).all();
    const rest = (): object => ['endpoints', 'endpoint_access', 'settings'].map(read);
    const before = { account: read('accounts')[0], rest: rest() };
    raise(db, 3);
    expect(schemaVersion(db)).toBe(4);
    expect(read('accounts')).toEqual([{ ...before.account, filter: null }]);
    expect(rest()).toEqual(before.rest);
    expect([read('endpoint_filters'), read('own_drafts')]).toEqual([[], []]);
  });

  it('a new database and a migrated one have the same schema', () => {
    const migrated = track(openVersion1());
    raise(migrated, 1);
    const created = track(openCurrent());
    expect(schemaOf(migrated)).toEqual(schemaOf(created));
    const fromVersion2 = track(openVersion2());
    raise(fromVersion2, 2);
    expect(schemaOf(fromVersion2)).toEqual(schemaOf(created));
    const fromVersion3 = track(openVersion3());
    raise(fromVersion3, 3);
    expect(schemaOf(fromVersion3)).toEqual(schemaOf(created));
    // Guards against comparing two empty lists, and pins the order a table copy relies on.
    const columnsOf = (db: DatabaseSync, table: string) =>
      db
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all(table)
        .map((c) => c.name);
    expect(columnsOf(created, 'login_failures')).toEqual(['ip', 'at', 'surface']);
    expect(columnsOf(created, 'accounts')).toEqual(columnsOf(fromVersion2, 'accounts'));
    expect(columnsOf(created, 'accounts').slice(-4)).toEqual([
      'tested_at',
      'auth',
      'sign_in_needed',
      'filter',
    ]);
    const tables = created.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    expect(tables.map((t) => t.name).sort()).toEqual([
      'accounts',
      'endpoint_access',
      'endpoint_filters',
      'endpoints',
      'grants',
      'login_failures',
      'own_drafts',
      'settings',
      'tokens',
      'totp_steps',
    ]);
  });

  it('rolls back version and tables when the migration throws', () => {
    const db = track(openVersion1());
    seed(db);
    // The migration creates this table too, so it fails after it has already changed others.
    db.exec('CREATE TABLE settings (x)');
    const schema = schemaOf(db);
    const rows = rowsOf(db);
    expect(() => {
      raise(db, 1);
    }).toThrow(/settings already exists/);
    expect(schemaOf(db)).toEqual(schema);
    expect(rowsOf(db)).toEqual(rows);
  });

  it('rolls back a finished migration when a later step of the transaction throws', () => {
    const db = track(openVersion1());
    seed(db);
    const schema = schemaOf(db);
    const rows = rowsOf(db);
    expect(() =>
      inTransaction(db, () => {
        migrate(db, 1);
        throw new Error('import failed');
      }),
    ).toThrow('import failed');
    expect(schemaOf(db)).toEqual(schema);
    expect(rowsOf(db)).toEqual(rows);
  });

  it('refuses a newer version', () => {
    const db = track(openRaw(':memory:'));
    expect(schemaVersion(db)).toBe(0);
    db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION + 1)}`);
    expect(() => schemaVersion(db)).toThrow(
      'The database was written by a newer version (schema 5, supported 4).',
    );
  });
});

describe('inTransaction', () => {
  it('returns the result and commits', () => {
    const db = track(openVersion1());
    const result = inTransaction(db, () => {
      seed(db);
      return 'done';
    });
    expect(result).toBe('done');
    expect(db.isTransaction).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM grants').get()).toEqual({ n: 2 });
  });

  it('keeps the first error when SQLite has already rolled back', () => {
    const db = track(openVersion1());
    expect(() =>
      inTransaction(db, () => {
        db.exec('ROLLBACK');
        throw new Error('the real reason');
      }),
    ).toThrow('the real reason');
  });
});

describe('openRaw', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mailmcp-schema-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('names the path when the file cannot be opened', () => {
    // A directory where the file should be: SQLite cannot open it, as on a read-only root.
    const path = join(dir, 'mailmcp.sqlite');
    mkdirSync(path);
    expect(() => openRaw(path)).toThrow(`Cannot open the database ${path}: `);
  });

  it('creates the directory, sets the pragmas and leaves the schema alone', () => {
    const db = openRaw(join(dir, 'nested', 'mailmcp.sqlite'));
    try {
      expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(schemaOf(db)).toEqual({ version: { user_version: 0 }, objects: [] });
    } finally {
      db.close();
    }
  });

  it('a second connection sees the migration as a whole or not at all', () => {
    const path = join(dir, 'mailmcp.sqlite');
    const writer = openVersion1(path);
    const reader = openRaw(path);
    try {
      inTransaction(writer, () => {
        migrate(writer, 1);
        expect(schemaVersion(reader)).toBe(1);
      });
      expect(schemaVersion(reader)).toBe(4);
      expect(schemaOf(reader)).toEqual(schemaOf(writer));
    } finally {
      reader.close();
      writer.close();
    }
  });

  it('createSchema refuses a file that already has tables', () => {
    const db = openVersion1(join(dir, 'mailmcp.sqlite'));
    try {
      expect(() => {
        inTransaction(db, () => {
          createSchema(db);
        });
      }).toThrow(/already exists/);
      expect(schemaVersion(db)).toBe(1);
    } finally {
      db.close();
    }
  });
});
