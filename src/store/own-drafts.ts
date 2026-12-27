import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Clock } from '../auth/tokens.js';
import { text } from './rows.js';

/** What a draft is known by. Its owner is whoever is stored with both values. */
export interface DraftIdentity {
  /** Unique within an account at any one time, but another message may take it later. */
  key: string;
  /** Tells such messages apart; null when the key never goes to another one. */
  messageId: string | null;
}

/**
 * Which endpoint wrote a draft last: only that one may see it whatever its filter says (D100).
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
      `INSERT INTO own_drafts (account_key, draft, message_id, endpoint_key, at)
       SELECT key, ?, ?, ?, ? FROM accounts WHERE key = ?
       ON CONFLICT (account_key, draft)
         DO UPDATE SET message_id = excluded.message_id, endpoint_key = excluded.endpoint_key,
           at = excluded.at`,
    );
    this.ownerStmt = db.prepare(
      // IS and not =: a stored NULL fits null only.
      'SELECT endpoint_key FROM own_drafts WHERE account_key = ? AND draft = ? AND message_id IS ?',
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
  setOwner(accountKey: string, draft: DraftIdentity, endpointKey: string): void {
    this.setStmt.run(draft.key, draft.messageId, endpointKey, this.clock(), accountKey);
  }

  ownerOf(accountKey: string, draft: DraftIdentity): string | null {
    const row = this.ownerStmt.get(accountKey, draft.key, draft.messageId);
    return row === undefined ? null : text(row, 'endpoint_key');
  }

  hasAny(accountKey: string, endpointKey: string): boolean {
    return this.anyStmt.get(accountKey, endpointKey) !== undefined;
  }

  /** The draft got another key. All else about it stays; without an owner nothing happens. */
  move(accountKey: string, from: string, to: string): void {
    this.moveStmt.run(to, accountKey, from);
  }

  remove(accountKey: string, key: string): void {
    this.removeStmt.run(accountKey, key);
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
