import { randomBytes } from 'node:crypto';
import type { Clock } from '../auth/tokens.js';
import { PasswordSlot } from './held-password.js';
import type { Undo } from './level-changes.js';
import type { Flash } from './pages/layout.js';

/**
 * D69: a session ends 30 minutes after its last use, which is a SessionStore.get, and at the latest
 * 12 hours after the sign-in.
 */
export const SESSION_IDLE_MS = 30 * 60_000;
export const SESSION_MAX_MS = 12 * 3_600_000;

const ID_BYTES = 32;

/** What the server keeps for one signed-in browser. */
export interface Session {
  /** Shown on the next page, once. */
  flash: Flash | null;
  /** The last level change, if it can still be undone: one at a time. */
  undo: Undo | null;
  /** The password typed into an account form that was not saved. */
  held: PasswordSlot;
}

interface Entry {
  session: Session;
  createdAt: number;
  usedAt: number;
}

/** The sessions, in memory only: a restart signs everyone out (D69). The ids are never logged. */
export class SessionStore {
  readonly #clock: Clock;
  readonly #entries = new Map<string, Entry>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  /** A new session with a new random id. */
  create(): string {
    this.#removeExpired();
    const id = randomBytes(ID_BYTES).toString('base64url');
    const now = this.#clock();
    this.#entries.set(id, {
      session: { flash: null, undo: null, held: new PasswordSlot(this.#clock) },
      createdAt: now,
      usedAt: now,
    });
    return id;
  }

  /** The live session of an id; this counts as a use of it. */
  get(id: string | undefined): Session | undefined {
    this.#removeExpired();
    const entry = id === undefined ? undefined : this.#entries.get(id);
    if (entry === undefined) return undefined;
    entry.usedAt = this.#clock();
    return entry.session;
  }

  /** A held password goes at once, not with its timer. */
  delete(id: string): void {
    this.#entries.get(id)?.session.held.clear();
    this.#entries.delete(id);
  }

  /** On every create and get, so an expired session does not stay until its own id comes back. */
  #removeExpired(): void {
    const now = this.#clock();
    for (const [id, { createdAt, usedAt }] of this.#entries) {
      if (now - usedAt >= SESSION_IDLE_MS || now - createdAt >= SESSION_MAX_MS) {
        this.delete(id);
      }
    }
  }
}
