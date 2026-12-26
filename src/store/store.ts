import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { GrantStore } from './grant-store.js';
import { changedOne, int, intOrNull } from './rows.js';
import { createVersion1, inTransaction, openRaw, schemaVersion } from './schema.js';

export type { GrantRow, TokenKind } from './grant-store.js';

/** MAILMCP_DATA_DIR when it is unset (D27). */
export const DEFAULT_DATA_DIR = './data';
const STORE_FILE_NAME = 'mailmcp.sqlite';

/** The SQLite file in a data directory (D27); the server and the CLI open the same one. */
export function storePath(dataDir: string): string {
  return join(dataDir, STORE_FILE_NAME);
}

/** How long login failures and used TOTP steps are kept (D34). */
export const FAILURE_WINDOW_MS = 15 * 60_000;

/** Adds the login failures and the used TOTP steps to the grants (D27). */
export class Store extends GrantStore {
  private readonly db: DatabaseSync;
  private readonly insertFailureStmt: StatementSync;
  private readonly pruneFailuresStmt: StatementSync;
  private readonly countFailuresStmt: StatementSync;
  private readonly countIpFailuresStmt: StatementSync;
  private readonly clearFailuresStmt: StatementSync;
  private readonly oldestIpFailureStmt: StatementSync;
  private readonly claimStepStmt: StatementSync;
  private readonly pruneStepsStmt: StatementSync;

  constructor(db: DatabaseSync) {
    super(db);
    this.db = db;
    this.insertFailureStmt = db.prepare('INSERT INTO login_failures (ip, at) VALUES (?, ?)');
    this.pruneFailuresStmt = db.prepare('DELETE FROM login_failures WHERE at < ?');
    this.countFailuresStmt = db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE at >= ?');
    this.countIpFailuresStmt = db.prepare(
      'SELECT COUNT(*) AS n FROM login_failures WHERE ip = ? AND at >= ?',
    );
    this.clearFailuresStmt = db.prepare('DELETE FROM login_failures WHERE ip = ?');
    this.oldestIpFailureStmt = db.prepare(
      'SELECT MIN(at) AS oldest FROM login_failures WHERE ip = ? AND at >= ?',
    );
    // One statement, so the check and the insert cannot interleave with another writer.
    this.claimStepStmt = db.prepare(
      `INSERT INTO totp_steps (step, at) SELECT ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM totp_steps WHERE step >= ?)`,
    );
    this.pruneStepsStmt = db.prepare('DELETE FROM totp_steps WHERE at < ?');
  }

  /**
   * Opens (and on first use creates) a database of version 1; ':memory:' gives a private in-memory
   * one. The server stays on version 1 until its accounts move into the database.
   */
  static open(path: string): Store {
    const db = openRaw(path);
    try {
      // The version is read under the write lock, so two processes cannot both create the schema.
      inTransaction(db, () => {
        if (schemaVersion(db, 1) === 0) createVersion1(db);
      });
      return new Store(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  recordLoginFailure(ip: string, at: number): void {
    this.pruneFailuresStmt.run(at - FAILURE_WINDOW_MS);
    this.insertFailureStmt.run(ip, at);
  }

  /** Failures at or after `since`, for one ip or for all of them. */
  countLoginFailures(since: number, ip?: string): number {
    const row =
      ip === undefined
        ? this.countFailuresStmt.get(since)
        : this.countIpFailuresStmt.get(ip, since);
    if (row === undefined) throw new Error('Store count returned no row.');
    return int(row, 'n');
  }

  /** Time of the oldest failure of `ip` at or after `since`, or undefined if there is none. */
  oldestLoginFailure(since: number, ip: string): number | undefined {
    const row = this.oldestIpFailureStmt.get(ip, since);
    if (row === undefined) throw new Error('Store oldest failure returned no row.');
    return intOrNull(row, 'oldest') ?? undefined;
  }

  clearLoginFailures(ip: string): void {
    this.clearFailuresStmt.run(ip);
  }

  /**
   * False if this step or a newer one was claimed before (within the kept window): after a login
   * with one code, an older code still inside the TOTP tolerance is refused too (D29).
   */
  claimTotpStep(step: number, at: number): boolean {
    this.pruneStepsStmt.run(at - FAILURE_WINDOW_MS);
    return changedOne(this.claimStepStmt.run(step, at, step));
  }
}
