import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSchema,
  inTransaction,
  migrateFrom1,
  openRaw,
  SCHEMA_VERSION,
  schemaVersion,
} from '../../src/store/schema.js';
import { Store } from '../../src/store/store.js';
import { openVersion1, openVersion2, schemaOf } from './store-fixture.js';

const open: DatabaseSync[] = [];

function track(db: DatabaseSync): DatabaseSync {
  open.push(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  inTransaction(db, () => {
    migrateFrom1(db);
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
    migrate(db);
    expect(schemaVersion(db)).toBe(2);
    expect(rowsOf(db)).toEqual(before);
    // Every failure so far came from the public login page.
    expect(db.prepare('SELECT surface FROM login_failures').all()).toEqual([{ surface: 'public' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('a new database and a migrated one have the same schema', () => {
    const migrated = track(openVersion1());
    migrate(migrated);
    const created = track(openVersion2());
    expect(schemaOf(migrated)).toEqual(schemaOf(created));
    // Guards against comparing two empty lists, and pins the order a table copy relies on.
    const columns = created.prepare('SELECT name FROM pragma_table_info(?)').all('login_failures');
    expect(columns.map((c) => c.name)).toEqual(['ip', 'at', 'surface']);
    const tables = created.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    expect(tables.map((t) => t.name).sort()).toEqual([
      'accounts',
      'endpoint_access',
      'endpoints',
      'grants',
      'login_failures',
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
      migrate(db);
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
        migrateFrom1(db);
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
      'The database was written by a newer version (schema 3, supported 2).',
    );
  });

  it('Store.open still creates version 1, exactly as before', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mailmcp-schema-'));
    try {
      const path = join(dir, 'mailmcp.sqlite');
      Store.open(path).close();
      const db = openRaw(path);
      try {
        expect(schemaOf(db)).toEqual(schemaOf(track(openVersion1())));
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
        migrateFrom1(writer);
        expect(schemaVersion(reader)).toBe(1);
      });
      expect(schemaVersion(reader)).toBe(2);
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
