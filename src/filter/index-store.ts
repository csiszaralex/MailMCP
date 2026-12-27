import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { changedOne, int, intOrNull, text, type Row } from '../store/rows.js';
import { inTransaction, openRaw } from '../store/schema.js';
import type { FixedMasks } from './rule.js';

/** Part of the file: a file of another version is thrown away, not migrated (D107). */
const INDEX_VERSION = 1;

/**
 * AUTOINCREMENT, so the id of a removed index never comes back: a search may hold an id while it
 * waits for the mail server. `done`: the build has reached the end of the folder.
 */
const TABLES = `
CREATE TABLE IF NOT EXISTS indexes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key TEXT NOT NULL,
  server TEXT NOT NULL,
  rule_key TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  uid_validity TEXT NOT NULL,
  last_uid INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  UNIQUE (account_key, server, rule_key, mailbox)
);
CREATE TABLE IF NOT EXISTS rows (
  index_id INTEGER NOT NULL REFERENCES indexes (id) ON DELETE CASCADE,
  uid INTEGER NOT NULL,
  show INTEGER NOT NULL,
  hide INTEGER NOT NULL,
  received_at INTEGER,
  PRIMARY KEY (index_id, uid)
) WITHOUT ROWID;
PRAGMA user_version = ${String(INDEX_VERSION)};
`;

/** Whose mail an index is about, and for which rule. The last two are hashes. */
export interface IndexOwner {
  accountKey: string;
  server: string;
  ruleKey: string;
}

export interface StoredIndex {
  id: number;
  uidValidity: string;
  /** Every message up to this UID has been looked at. */
  lastUid: number;
  done: boolean;
}

/** A message that some labels and some day may let through; the others have no row (D101). */
export interface IndexedMessage extends FixedMasks {
  uid: number;
  receivedAt: number | null;
}

export const hashOf = (value: string): string => createHash('sha256').update(value).digest('hex');

function openTables(path: string): DatabaseSync {
  const db = openRaw(path);
  try {
    // A crash of the machine may lose the last batches, but never a part of one.
    db.exec('PRAGMA synchronous = NORMAL');
    const { user_version: version } = db.prepare('PRAGMA user_version').get() ?? {};
    if (version !== 0 && version !== INDEX_VERSION) throw new Error('another version');
    const { quick_check: check } = db.prepare('PRAGMA quick_check(1)').get() ?? {};
    if (check !== 'ok') throw new Error('a damaged file');
    // It writes in any case, so a file that cannot be written is found out here.
    inTransaction(db, () => {
      db.exec(TABLES);
    });
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** The file is a cache: whatever is wrong with it, a new one takes its place. */
function openOrReplace(path: string): DatabaseSync {
  try {
    return openTables(path);
  } catch {
    for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
    return openTables(path);
  }
}

/**
 * The file of the filter indexes (D107). It holds numbers and hashes only: no address, no subject,
 * no name of a folder or label and nothing of a rule.
 */
export class IndexStore {
  readonly #db: DatabaseSync;
  readonly #find: StatementSync;
  readonly #create: StatementSync;
  readonly #byId: StatementSync;
  readonly #addRow: StatementSync;
  readonly #advance: StatementSync;
  readonly #setDone: StatementSync;
  readonly #rows: StatementSync;
  readonly #owners: StatementSync;
  readonly #remove: StatementSync;

  /** Throws when the file can be neither opened nor replaced. */
  constructor(path: string) {
    this.#db = openOrReplace(path);
    const prepare = (sql: string): StatementSync => this.#db.prepare(sql);
    this.#find = prepare(
      `SELECT id, uid_validity, last_uid, done FROM indexes
       WHERE account_key = ? AND server = ? AND rule_key = ? AND mailbox = ?`,
    );
    this.#create = prepare(
      `INSERT INTO indexes (account_key, server, rule_key, mailbox, uid_validity)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.#byId = prepare('SELECT 1 FROM indexes WHERE id = ?');
    // A search and a build may both add a new message; what they store is the same.
    this.#addRow = prepare(
      'INSERT OR IGNORE INTO rows (index_id, uid, show, hide, received_at) VALUES (?, ?, ?, ?, ?)',
    );
    this.#advance = prepare('UPDATE indexes SET last_uid = max(last_uid, ?) WHERE id = ?');
    this.#setDone = prepare('UPDATE indexes SET done = ? WHERE id = ?');
    this.#rows = prepare('SELECT uid, show, hide, received_at FROM rows WHERE index_id = ?');
    this.#owners = prepare('SELECT id, account_key, server, rule_key FROM indexes');
    this.#remove = prepare('DELETE FROM indexes WHERE id = ?');
  }

  find(owner: IndexOwner, mailbox: string): StoredIndex | undefined {
    const { accountKey, server, ruleKey } = owner;
    const row = this.#find.get(accountKey, server, ruleKey, hashOf(mailbox));
    return row === undefined ? undefined : toIndex(row);
  }

  /** The index of a folder; a new one when there is none, or only one of another UIDVALIDITY. */
  open(owner: IndexOwner, mailbox: string, uidValidity: string): StoredIndex {
    const { accountKey, server, ruleKey } = owner;
    const known = this.find(owner, mailbox);
    if (known?.uidValidity === uidValidity) return known;
    return inTransaction(this.#db, () => {
      if (known !== undefined) this.remove(known.id);
      const made = this.#create.run(accountKey, server, ruleKey, hashOf(mailbox), uidValidity);
      return { id: Number(made.lastInsertRowid), uidValidity, lastUid: 0, done: false };
    });
  }

  /**
   * Stores what is known of the messages up to `lastUid`, which have to follow those looked at
   * before. False when the index has been removed meanwhile.
   */
  append(id: number, messages: readonly IndexedMessage[], lastUid: number): boolean {
    return inTransaction(this.#db, () => {
      if (!changedOne(this.#advance.run(lastUid, id))) return false;
      for (const { uid, show, hide, receivedAt } of messages) {
        this.#addRow.run(id, uid, show, hide, receivedAt);
      }
      return true;
    });
  }

  setDone(id: number, done: boolean): void {
    this.#setDone.run(done ? 1 : 0, id);
  }

  /** undefined when the index has been removed. */
  messages(id: number): IndexedMessage[] | undefined {
    if (this.#byId.get(id) === undefined) return undefined;
    return this.#rows.all(id).map((row) => ({
      uid: int(row, 'uid'),
      show: int(row, 'show'),
      hide: int(row, 'hide'),
      receivedAt: intOrNull(row, 'received_at'),
    }));
  }

  remove(id: number): void {
    this.#remove.run(id);
  }

  /** Removes every index whose owner `isUsed` does not know. */
  removeUnused(isUsed: (owner: IndexOwner) => boolean): void {
    for (const row of this.#owners.all()) {
      const owner = {
        accountKey: text(row, 'account_key'),
        server: text(row, 'server'),
        ruleKey: text(row, 'rule_key'),
      };
      if (!isUsed(owner)) this.remove(int(row, 'id'));
    }
  }

  close(): void {
    this.#db.close();
  }
}

function toIndex(row: Row): StoredIndex {
  return {
    id: int(row, 'id'),
    uidValidity: text(row, 'uid_validity'),
    lastUid: int(row, 'last_uid'),
    done: int(row, 'done') === 1,
  };
}
