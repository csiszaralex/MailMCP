import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSchema } from './schema.js';
import { sideFilesOf } from './startup.js';

/** How long a change waits for others, so that a burst of them is written once. */
export const BACKUP_DELAY_MS = 30_000;
/** D74 promises a backup within a minute of a change; a change during this wait keeps to it too. */
const RETRY_DELAY_MS = 60_000;
const DAY_MS = 86_400_000;

/** Referenced tables first: the connection enforces foreign keys. */
const TABLES = ['accounts', 'endpoints', 'endpoint_access', 'settings'];

/** The file the nightly job of the host picks up while the server runs (D74). */
export function backupPath(dataDir: string): string {
  return join(dataDir, 'backup', 'mailmcp.sqlite');
}

/** Waits until the content of a file, or the names in a directory, are on the disk. */
function sync(path: string, flags: string): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes TABLES into a new version 2 database at `file`. Not a copy of the whole database: grants
 * and tokens must not be in it, and deleted rows would still be readable in its free pages.
 */
function copyTables(live: string, file: string): void {
  const copy = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  try {
    // A file that was not finished is thrown away, so it needs no journal on the disk, and
    // writeBackup syncs it once at the end.
    copy.exec('PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF');
    // The live database is attached here, not the copy to the server's connection: closing this
    // connection ends everything, so no failure can leave something attached to the server's.
    copy.prepare('ATTACH DATABASE ? AS live').run(live);
    // Not inTransaction: IMMEDIATE would lock the live database for writing. Reading it in one
    // transaction is enough for a consistent copy and stops no writer, as it is in WAL mode.
    copy.exec('BEGIN');
    createSchema(copy);
    for (const table of TABLES) {
      copy.exec(`INSERT INTO main.${table} SELECT * FROM live.${table}`);
    }
    copy.exec('COMMIT');
  } finally {
    // Rolls back a transaction that is still open.
    copy.close();
  }
}

/**
 * Replaces the backup at `path` with the current accounts, endpoints and settings of `db`, which
 * must be a file. The backup gets its name only when it is complete and on the disk; if this
 * throws before that, the previous one is still there.
 */
export function writeBackup(db: DatabaseSync, path: string): void {
  const live = db.location();
  if (live === null) throw new Error('An in-memory database has no backup.');
  const directory = dirname(path);
  const temporary = `${path}.tmp`;
  const temporaryFiles = [temporary, ...sideFilesOf(temporary)];
  mkdirSync(directory, { recursive: true });
  try {
    // An interrupted backup may have left these.
    for (const file of temporaryFiles) rmSync(file, { force: true });
    copyTables(live, temporary);
    // Windows needs write access to sync a file.
    sync(temporary, 'r+');
    // Left by someone who opened the backup itself; SQLite could apply them to the new one.
    for (const file of sideFilesOf(path)) rmSync(file, { force: true });
    renameSync(temporary, path);
  } catch (err) {
    // A partial copy would keep its space on a full disk. The first error is the one to report.
    for (const file of temporaryFiles) {
      try {
        rmSync(file, { force: true });
      } catch {
        // The next backup removes it, or reports why it cannot.
      }
    }
    throw err;
  }
  // Windows cannot sync a directory.
  if (process.platform !== 'win32') sync(directory, 'r');
}

/**
 * Decides when to write: at the start, BACKUP_DELAY_MS after a change, RETRY_DELAY_MS after a
 * failure, and a day after the last success. No method throws, and the timer does not keep the
 * process alive.
 */
export class BackupSchedule {
  readonly #write: () => void;
  readonly #logError: (err: Error) => void;
  #timer: NodeJS.Timeout | undefined;
  /** The timer is for a change or a retry, not for the daily backup. */
  #pending = false;
  #stopped = false;

  constructor(deps: { write: () => void; logError: (err: Error) => void }) {
    this.#write = deps.write;
    this.#logError = deps.logError;
  }

  start(): void {
    this.#run();
  }

  /** Does not move a time that is already set, or steady changes would put the backup off forever. */
  changed(): void {
    if (!this.#pending) this.#schedule(BACKUP_DELAY_MS, true);
  }

  /** Writes a pending backup now, a due retry included, but only once. Nothing is written later. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    clearTimeout(this.#timer);
    if (this.#pending) this.#run();
  }

  #run(): void {
    try {
      this.#write();
      this.#schedule(DAY_MS, false);
    } catch (err) {
      this.#schedule(RETRY_DELAY_MS, true);
      try {
        this.#logError(err instanceof Error ? err : new Error('The backup threw a non-error.'));
      } catch {
        // Nowhere left to report it.
      }
    }
  }

  #schedule(delay: number, pending: boolean): void {
    if (this.#stopped) return;
    clearTimeout(this.#timer);
    this.#pending = pending;
    this.#timer = setTimeout(() => {
      this.#run();
    }, delay);
    this.#timer.unref();
  }
}
