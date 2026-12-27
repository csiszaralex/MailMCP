import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { changedOne, int, intOrNull, text, type Row } from './rows.js';
import { openFile, schemaVersion } from './schema.js';

export interface GrantRow {
  id: string;
  clientId: string;
  resource: string;
  scope: string;
  createdAt: number;
  lastUsedAt: number;
  revokedAt: number | null;
}

export type TokenKind = 'access' | 'refresh';

export interface TokenRow {
  hash: string;
  grantId: string;
  kind: TokenKind;
  expiresAt: number;
  usedAt: number | null;
  grant: GrantRow;
}

function tokenKind(row: Row, name: string): TokenKind {
  const value = text(row, name);
  if (value === 'access' || value === 'refresh') return value;
  throw new Error(`Store column ${name} is not a token kind.`);
}

/** Reads a grant whose columns may carry a prefix (the token join uses `g_`). */
function toGrant(row: Row, prefix = ''): GrantRow {
  return {
    id: text(row, `${prefix}id`),
    clientId: text(row, `${prefix}client_id`),
    resource: text(row, `${prefix}resource`),
    scope: text(row, `${prefix}scope`),
    createdAt: int(row, `${prefix}created_at`),
    lastUsedAt: int(row, `${prefix}last_used_at`),
    revokedAt: intOrNull(row, `${prefix}revoked_at`),
  };
}

function toToken(row: Row): TokenRow {
  return {
    hash: text(row, 'hash'),
    grantId: text(row, 'grant_id'),
    kind: tokenKind(row, 'kind'),
    expiresAt: int(row, 'expires_at'),
    usedAt: intOrNull(row, 'used_at'),
    grant: toGrant(row, 'g_'),
  };
}

/** Grants and token hashes (D27). Every statement works on every schema version from 1 on. */
export class GrantStore {
  private readonly insertGrantStmt: StatementSync;
  private readonly touchGrantStmt: StatementSync;
  private readonly revokeGrantStmt: StatementSync;
  private readonly revokeByResourceStmt: StatementSync;
  private readonly listGrantsStmt: StatementSync;
  private readonly liveGrantsStmt: StatementSync;
  private readonly findGrantStmt: StatementSync;
  private readonly insertTokenStmt: StatementSync;
  private readonly findTokenStmt: StatementSync;
  private readonly markTokenUsedStmt: StatementSync;
  private readonly pruneTokensStmt: StatementSync;

  constructor(db: DatabaseSync) {
    this.insertGrantStmt = db.prepare(
      `INSERT INTO grants (id, client_id, resource, scope, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.touchGrantStmt = db.prepare('UPDATE grants SET last_used_at = ? WHERE id = ?');
    this.revokeGrantStmt = db.prepare(
      'UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    );
    this.revokeByResourceStmt = db.prepare(
      'UPDATE grants SET revoked_at = ? WHERE resource = ? AND revoked_at IS NULL',
    );
    this.listGrantsStmt = db.prepare('SELECT * FROM grants ORDER BY created_at DESC, rowid DESC');
    this.liveGrantsStmt = db.prepare(
      `SELECT g.* FROM grants g
       WHERE g.resource = ? AND g.revoked_at IS NULL AND EXISTS (
         SELECT 1 FROM tokens t
         WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.used_at IS NULL AND t.expires_at > ?)
       ORDER BY g.created_at DESC, g.rowid DESC`,
    );
    this.findGrantStmt = db.prepare('SELECT * FROM grants WHERE id = ?');
    this.insertTokenStmt = db.prepare(
      'INSERT INTO tokens (hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)',
    );
    this.findTokenStmt = db.prepare(
      `SELECT t.hash, t.grant_id, t.kind, t.expires_at, t.used_at,
              g.id AS g_id, g.client_id AS g_client_id, g.resource AS g_resource,
              g.scope AS g_scope, g.created_at AS g_created_at,
              g.last_used_at AS g_last_used_at, g.revoked_at AS g_revoked_at
       FROM tokens t JOIN grants g ON g.id = t.grant_id
       WHERE t.hash = ?`,
    );
    this.markTokenUsedStmt = db.prepare(
      'UPDATE tokens SET used_at = ? WHERE hash = ? AND used_at IS NULL',
    );
    this.pruneTokensStmt = db.prepare('DELETE FROM tokens WHERE expires_at < ?');
  }

  /**
   * For the CLI, which runs next to the server: opens a database of any version from 1 to
   * SCHEMA_VERSION and leaves its version and schema alone. Raising the version is the server's job.
   */
  static openExisting(path: string): { grants: GrantStore; close(): void } {
    const db = openFile(path);
    try {
      if (schemaVersion(db) < 1) {
        throw new Error(
          `The database ${path} has no MailMCP tables. The server creates them when it starts.`,
        );
      }
      return {
        grants: new GrantStore(db),
        close: () => {
          db.close();
        },
      };
    } catch (err) {
      db.close();
      throw err;
    }
  }

  insertGrant(grant: Omit<GrantRow, 'revokedAt'>): void {
    this.insertGrantStmt.run(
      grant.id,
      grant.clientId,
      grant.resource,
      grant.scope,
      grant.createdAt,
      grant.lastUsedAt,
    );
  }

  touchGrant(id: string, at: number): void {
    this.touchGrantStmt.run(at, id);
  }

  /** False if the grant is unknown or already revoked. */
  revokeGrant(id: string, at: number): boolean {
    return changedOne(this.revokeGrantStmt.run(at, id));
  }

  /** Revokes every grant of one endpoint URL and returns how many were still active. */
  revokeByResource(resource: string, at: number): number {
    return Number(this.revokeByResourceStmt.run(at, resource).changes);
  }

  /** Newest first. */
  listGrants(): GrantRow[] {
    return this.listGrantsStmt.all().map((row) => toGrant(row));
  }

  /** The grants of `resource` a client can still refresh (D61), newest first. */
  liveGrants(resource: string, now: number): GrantRow[] {
    return this.liveGrantsStmt.all(resource, now).map((row) => toGrant(row));
  }

  findGrant(id: string): GrantRow | undefined {
    const row = this.findGrantStmt.get(id);
    return row === undefined ? undefined : toGrant(row);
  }

  insertToken(token: Omit<TokenRow, 'usedAt' | 'grant'>): void {
    this.insertTokenStmt.run(token.hash, token.grantId, token.kind, token.expiresAt);
  }

  findToken(hash: string): TokenRow | undefined {
    const row = this.findTokenStmt.get(hash);
    return row === undefined ? undefined : toToken(row);
  }

  /** True only for the first caller: the update matches only while used_at is still NULL. */
  markTokenUsed(hash: string, at: number): boolean {
    return changedOne(this.markTokenUsedStmt.run(at, hash));
  }

  /** Deletes the tokens that expired before `before`. */
  pruneTokens(before: number): void {
    this.pruneTokensStmt.run(before);
  }
}
