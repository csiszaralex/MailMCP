import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../auth/tokens.js';
import type { AccountInput } from '../config/registry.js';
import type { GoogleErrorReason, GoogleOAuth } from '../google/oauth.js';
import type { AccountValues } from './account-form.js';
import type { Texts } from './texts/index.js';

/** Where Google sends the browser back to, on the admin origin. */
export const CALLBACK_PATH = '/google/callback';

/** How long a started sign-in can be finished (D79). */
export const SIGN_IN_MS = 10 * 60_000;

const SECRET_BYTES = 32;

export type GoogleSignInClient = Pick<GoogleOAuth, 'authorizationUrl' | 'exchange'>;

/** What a sign-in is for, as the form was checked before the browser left. Holds no secret. */
export interface SignInTarget {
  /** Null for a new account. */
  accountKey: string | null;
  /** For the page, if the sign-in fails. */
  values: AccountValues;
  /** The same as a normalized account: this is what gets saved. */
  account: AccountInput;
  /** The accountRevision the form was built from; undefined for a new account. */
  revision: string | undefined;
}

interface PendingSignIn {
  target: SignInTarget;
  state: string;
  codeVerifier: string;
  expiresAt: number;
}

const randomText = (): string => randomBytes(SECRET_BYTES).toString('base64url');
const sha256 = (text: string): Buffer => createHash('sha256').update(text).digest();

/** The one sign-in a session may have under way, in memory only (D80). */
export class SignInSlot {
  readonly #clock: Clock;
  // Private fields are left out when the session is printed or turned into JSON.
  #pending: PendingSignIn | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  /** Takes the place of the one before, which cannot be finished any more. */
  begin(target: SignInTarget): { state: string; codeChallenge: string } {
    this.clear();
    const state = randomText();
    const codeVerifier = randomText();
    this.#pending = { target, state, codeVerifier, expiresAt: this.#clock() + SIGN_IN_MS };
    // The browser may never come back, and what was typed must not stay until the session ends.
    this.#timer = setTimeout(() => {
      this.clear();
    }, SIGN_IN_MS).unref();
    return { state, codeChallenge: sha256(codeVerifier).toString('base64url') };
  }

  /**
   * Ends the pending sign-in, whether or not `state` is its own, so there is one try at each. There
   * is a codeVerifier only for the right state; undefined if no sign-in was under way in time.
   */
  take(state: string): { target: SignInTarget; codeVerifier: string | undefined } | undefined {
    const pending = this.#pending;
    this.clear();
    // The timer may be late, for example after the computer slept.
    if (pending === undefined || this.#clock() >= pending.expiresAt) return undefined;
    // Hashed, because timingSafeEqual needs two inputs of one length.
    const isOwn = timingSafeEqual(sha256(state), sha256(pending.state));
    return { target: pending.target, codeVerifier: isOwn ? pending.codeVerifier : undefined };
  }

  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending = undefined;
  }
}

/** What the owner can do about a sign-in Google did not complete. */
export function googleErrorText(t: Texts, reason: GoogleErrorReason): string {
  if (reason === 'scope_missing') return t.googleScope;
  if (reason === 'no_refresh_token') return t.googleNoLasting;
  return reason === 'client' ? t.googleClient : t.googleFailed;
}
