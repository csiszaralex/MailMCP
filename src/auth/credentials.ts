import type { Store } from '../store/store.js';
import type { LoginLimiter } from './limiter.js';
import { verifyPassword, type PasswordHash } from './password.js';
import type { Clock } from './tokens.js';
import { matchTotp } from './totp.js';

export type CredentialResult =
  { kind: 'ok' } | { kind: 'failed' } | { kind: 'blocked'; retryAfterSeconds: number };

/**
 * The password and TOTP check of both sign-ins (D28, D29, D34, D69). Each surface has its own
 * checker with its own limiter. They share the store, so a code works once, wherever it was used.
 */
export class CredentialChecker {
  readonly #limiter: LoginLimiter;
  readonly #store: Store;
  readonly #passwordHash: PasswordHash;
  readonly #totpSecret: Buffer;
  readonly #clock: Clock;

  constructor(deps: {
    limiter: LoginLimiter;
    store: Store;
    passwordHash: PasswordHash;
    totpSecret: Buffer;
    clock: Clock;
  }) {
    this.#limiter = deps.limiter;
    this.#store = deps.store;
    this.#passwordHash = deps.passwordHash;
    this.#totpSecret = deps.totpSecret;
    this.#clock = deps.clock;
  }

  /** The limiter first, then the password and the TOTP code, always both. */
  check(input: { ip: string; password: string; totp: string }): CredentialResult {
    const decision = this.#limiter.check(input.ip);
    if (!decision.allowed) {
      return { kind: 'blocked', retryAfterSeconds: decision.retryAfterSeconds };
    }

    const now = this.#clock();
    // The hash is computed even for a malformed code, so timing does not tell which field failed.
    const passwordOk = verifyPassword(this.#passwordHash, input.password);
    const step = matchTotp(this.#totpSecret, input.totp, now);
    // A step is claimed only after a right password, so a stranger cannot burn the code.
    if (!passwordOk || step === undefined || !this.#store.claimTotpStep(step, now)) {
      this.#limiter.recordFailure(input.ip);
      return { kind: 'failed' };
    }
    this.#limiter.recordSuccess(input.ip);
    return { kind: 'ok' };
  }
}
