import type { Clock } from '../auth/tokens.js';
import type { Registry } from '../config/registry.js';
import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';
import type { GoogleLogger } from '../log.js';
import { GoogleError, type GoogleAccess, type GoogleOAuth } from './oauth.js';

/** An access token counts as old this long before Google's expiry (D87). */
const EXPIRY_MARGIN_MS = 5 * 60_000;

/** Google refused the server's client, or none is set up: the owner of the server has to act (D88). */
function clientRefused(account: Account, cause?: GoogleError): MailError {
  return new MailError(
    'connection_failed',
    `Google refused this server's OAuth client for account "${account.id}". Check MAILMCP_GOOGLE_CLIENT_ID and MAILMCP_GOOGLE_CLIENT_SECRET; if the client was replaced, sign in to the account again.`,
    { cause },
  );
}

function noToken(account: Account): MailError {
  return new MailError(
    'connection_failed',
    `Could not get a Google access token for account "${account.id}". Try again later.`,
  );
}

/**
 * The access tokens of the Google accounts (D87), in memory only and by connectionKey, so a token
 * never reaches a changed connection.
 */
export class GoogleTokens {
  readonly #oauth: Pick<GoogleOAuth, 'refresh'> | undefined;
  readonly #registry: Pick<Registry, 'secretFor' | 'isSignInNeeded' | 'markSignInNeeded'>;
  readonly #adminUrl: URL | undefined;
  readonly #clock: Clock;
  readonly #log: GoogleLogger;
  readonly #issued = new Map<string, GoogleAccess>();
  /** The running request of a connection; every call that needs a new token waits for it. */
  readonly #requests = new Map<string, Promise<string>>();

  constructor(deps: {
    /** Undefined if Google sign-in is not set up (D76): then only the Google accounts fail. */
    oauth: Pick<GoogleOAuth, 'refresh'> | undefined;
    registry: Pick<Registry, 'secretFor' | 'isSignInNeeded' | 'markSignInNeeded'>;
    /** For the message that sends the owner there; undefined if the admin interface does not run. */
    adminUrl: URL | undefined;
    clock: Clock;
    log: GoogleLogger;
  }) {
    this.#oauth = deps.oauth;
    this.#registry = deps.registry;
    this.#adminUrl = deps.adminUrl;
    this.#clock = deps.clock;
    this.#log = deps.log;
  }

  /**
   * A token for an account in Google mode. `refused` is the one the mail server has just refused: it
   * is dropped, and Google is asked for a new one unless another call has already got one.
   */
  async accessToken(
    account: Account,
    refused?: string,
  ): Promise<{ accessToken: string; fresh: boolean }> {
    const { connectionKey } = account;
    // First: a token from memory is dead too when Google has ended the sign-in.
    if (this.#registry.isSignInNeeded(account)) throw this.#signedOut(account);

    const issued = this.#issued.get(connectionKey);
    if (issued !== undefined && issued.accessToken !== refused && this.#isCurrent(issued)) {
      return { accessToken: issued.accessToken, fresh: false };
    }
    this.#issued.delete(connectionKey);
    const request = this.#requests.get(connectionKey) ?? this.#start(account);
    return { accessToken: await request, fresh: true };
  }

  /** For a connectionKey no current account has any more. A request still running is not kept. */
  forget(connectionKey: string): void {
    this.#issued.delete(connectionKey);
    this.#requests.delete(connectionKey);
  }

  #isCurrent({ expiresAt }: GoogleAccess): boolean {
    return this.#clock() < expiresAt - EXPIRY_MARGIN_MS;
  }

  #start(account: Account): Promise<string> {
    const { connectionKey } = account;
    /** False after forget(), and then a newer request may already have taken the place. */
    const isWanted = (): boolean => this.#requests.get(connectionKey) === request;
    const request = this.#refresh(account)
      .then((access) => {
        if (isWanted()) this.#keep(connectionKey, access);
        return access.accessToken;
      })
      .finally(() => {
        if (isWanted()) this.#requests.delete(connectionKey);
      });
    this.#requests.set(connectionKey, request);
    return request;
  }

  #keep(connectionKey: string, access: GoogleAccess): void {
    // A request on an old snapshot can still ask after forget(), and nothing else removes that token.
    for (const [key, issued] of this.#issued) {
      if (!this.#isCurrent(issued)) this.#issued.delete(key);
    }
    this.#issued.set(connectionKey, access);
  }

  async #refresh(account: Account): Promise<GoogleAccess> {
    if (this.#oauth === undefined) throw clientRefused(account);
    const secret = this.#registry.secretFor(account);
    // A password must never be sent to Google, nor its account marked as signed out of Google.
    if (secret.auth !== 'google') throw new Error('This account does not sign in with Google.');
    try {
      return await this.#oauth.refresh(secret.value);
    } catch (err) {
      if (!(err instanceof GoogleError)) throw err;
      const { reason } = err;
      this.#log({ event: 'google_token_failed', account: account.key, reason });
      if (reason === 'client') throw clientRefused(account, err);
      // Not marked if the account has another secret by now (D83): the next call uses that one.
      if (reason === 'invalid_grant' && this.#registry.markSignInNeeded(account)) {
        throw this.#signedOut(account);
      }
      throw noToken(account);
    }
  }

  /** D84. */
  #signedOut(account: Account): MailError {
    const where = this.#adminUrl === undefined ? '' : ` (${this.#adminUrl.origin})`;
    return new MailError(
      'login_required',
      `Account "${account.id}" is signed out of Google. The owner has to sign in again on its page in the admin interface${where}.`,
    );
  }
}
