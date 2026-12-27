import { randomBytes } from 'node:crypto';
import type { Clock } from '../auth/tokens.js';
import type { TestOutcome } from '../mail/connection-test.js';

/** How long a typed password waits for the next save of its form (D67). */
export const HOLD_MS = 5 * 60_000;

const ID_BYTES = 16;

export interface HeldPassword {
  /** Travels in the form it was typed into, so no other form can use it. */
  id: string;
  /** Null for a new account. */
  accountKey: string | null;
  /** Exactly what it was typed for: connectionOf in account-form.ts. */
  connection: string;
  password: string;
  /** Of the test with this password and connection; null if it was not tested. */
  outcome: TestOutcome | null;
  testedAt: number | null;
  expiresAt: number;
}

/** The one password a session may keep, in memory only. No page, log or error gets it. */
export class PasswordSlot {
  readonly #clock: Clock;
  // Private fields are left out when the session is printed or turned into JSON.
  #held: HeldPassword | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  /** Takes the place of the one before. */
  hold(password: Omit<HeldPassword, 'id' | 'expiresAt'>): HeldPassword {
    this.clear();
    const held = {
      ...password,
      id: randomBytes(ID_BYTES).toString('base64url'),
      expiresAt: this.#clock() + HOLD_MS,
    };
    this.#held = held;
    // Nothing else may come: an expired session is only removed at the next request of any browser.
    this.#timer = setTimeout(() => {
      this.clear();
    }, HOLD_MS).unref();
    return held;
  }

  /**
   * The password held for this form, account and connection. If the form is right and the rest is
   * not, it is dropped: it must be typed again then (D67).
   */
  find(
    id: string | undefined,
    accountKey: string | null,
    connection: string,
  ): HeldPassword | undefined {
    const held = this.#held;
    if (held === undefined || held.id !== id) return undefined;
    if (
      held.accountKey === accountKey &&
      held.connection === connection &&
      this.#clock() < held.expiresAt
    ) {
      return held;
    }
    this.clear();
    return undefined;
  }

  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#held = undefined;
  }
}
