import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Clock } from '../auth/tokens.js';
import { text } from './rows.js';

/**
 * Which endpoint wrote a draft last: only that one may see it whatever its filter says (D100). `draft`
 * is the id the mail layer gives, unique within an account.
 *
 * It writes past Registry on purpose: a draft changes no snapshot and is no reason for a backup.
 */
export class OwnDrafts {
  private readonly clock: Clock;
  private readonly setStmt: StatementSync;
  private readonly ownerStmt: StatementSync;
  private readonly anyStmt: StatementSync;
  private readonly moveStmt: StatementSync;
  private readonly removeStmt: StatementSync;
  private readonly removeEndpointStmt: StatementSync;
  private readonly pruneStmt: StatementSync;

  constructor(db: DatabaseSync, clock: Clock) {
    this.clock = clock;
    // SELECT and not VALUES: a request can outlive its account, and its draft is written by then, so
    // the missing account must not turn it into an error.
    this.setStmt = db.prepare(
      `INSERT INTO own_drafts (account_key, draft, endpoint_key, at)
       SELECT key, ?, ?, ? FROM accounts WHERE key = ?
       ON CONFLICT (account_key, draft)
         DO UPDATE SET endpoint_key = excluded.endpoint_key, at = excluded.at`,
    );
    this.ownerStmt = db.prepare(
      'SELECT endpoint_key FROM own_drafts WHERE account_key = ? AND draft = ?',
    );
    this.anyStmt = db.prepare(
      'SELECT 1 FROM own_drafts WHERE account_key = ? AND endpoint_key = ? LIMIT 1',
    );
    this.moveStmt = db.prepare(
      'UPDATE OR REPLACE own_drafts SET draft = ? WHERE account_key = ? AND draft = ?',
    );
    this.removeStmt = db.prepare('DELETE FROM own_drafts WHERE account_key = ? AND draft = ?');
    this.removeEndpointStmt = db.prepare('DELETE FROM own_drafts WHERE endpoint_key = ?');
    this.pruneStmt = db.prepare('DELETE FROM own_drafts WHERE at < ?');
  }

  /** Takes the place of the owner before. Does nothing if the account is gone. */
  setOwner(accountKey: string, draft: string, endpointKey: string): void {
    this.setStmt.run(draft, endpointKey, this.clock(), accountKey);
  }

  ownerOf(accountKey: string, draft: string): string | null {
    const row = this.ownerStmt.get(accountKey, draft);
    return row === undefined ? null : text(row, 'endpoint_key');
  }

  hasAny(accountKey: string, endpointKey: string): boolean {
    return this.anyStmt.get(accountKey, endpointKey) !== undefined;
  }

  /** The draft got another id. It keeps its owner and its time; without an owner nothing happens. */
  move(accountKey: string, from: string, to: string): void {
    this.moveStmt.run(to, accountKey, from);
  }

  remove(accountKey: string, draft: string): void {
    this.removeStmt.run(accountKey, draft);
  }

  /** The built-in /mcp is an owner too but no stored endpoint, so no foreign key does this. */
  removeEndpoint(endpointKey: string): void {
    this.removeEndpointStmt.run(endpointKey);
  }

  /** Forgets the drafts last written before a time. */
  prune(before: number): void {
    this.pruneStmt.run(before);
  }
}
