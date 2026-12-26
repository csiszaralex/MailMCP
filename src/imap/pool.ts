import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';
import { errorClass, stderrConnectionLogger, type ConnectionLogger } from '../log.js';
import { IDLE_CLOSE_MS, type ImapClient, type ImapClientFactory } from './client.js';

/**
 * After the server rejected a login, new connects with that connectionKey are refused for this long:
 * retrying a wrong password on every tool call risks a lockout at the provider.
 */
export const AUTH_BACKOFF_MS = 5 * 60_000;

/** RFC 5530 response codes that mark a refusal as temporary: the next call may log in. */
const TRANSIENT_LOGIN_CODES = new Set(['UNAVAILABLE', 'INUSE', 'LIMIT', 'SERVERBUG']);

/**
 * imapflow sets authenticationFailed for any tagged NO or BAD to LOGIN/AUTHENTICATE. A BAD is a
 * protocol error and a NO with a transient code is the server's state, not the password; every
 * other refusal (AUTHENTICATIONFAILED, or no code at all as GreenMail sends) counts as rejected
 * credentials, so a server without response codes still gets the back-off.
 */
export function isCredentialRejection(err: Error): boolean {
  if (!('authenticationFailed' in err) || err.authenticationFailed !== true) return false;
  const { responseStatus, serverResponseCode } = errorClass(err);
  if (responseStatus === 'BAD') return false;
  return serverResponseCode === null || !TRANSIENT_LOGIN_CODES.has(serverResponseCode);
}

class PoolEntry {
  active = 0;
  broken = false;
  /** The account changed or is gone: close after the last running operation, not after idleMs. */
  retired = false;
  /** The connect failed because the server rejected the credentials. */
  authFailed = false;
  timer: NodeJS.Timeout | undefined;
  readonly client: Promise<ImapClient>;

  constructor(connect: ImapClientFactory, account: Account, logError: ConnectionLogger) {
    this.client = this.#open(connect, account, logError);
  }

  async #open(
    connect: ImapClientFactory,
    account: Account,
    logError: ConnectionLogger,
  ): Promise<ImapClient> {
    try {
      const client = await connect(account);
      client.on('close', () => {
        this.broken = true;
      });
      // Required: an unhandled 'error' event would crash the process. Only the error's class is
      // logged (its message may carry server text), once per connection; the next use reconnects.
      let errorLogged = false;
      client.on('error', (err) => {
        this.broken = true;
        if (errorLogged) return;
        errorLogged = true;
        logError({ event: 'connection_error', account: account.key, error: errorClass(err) });
      });
      return client;
    } catch (err) {
      this.broken = true;
      this.authFailed = err instanceof Error && isCredentialRejection(err);
      const reason = err instanceof Error ? err.message : String(err);
      throw new MailError(
        'connection_failed',
        `IMAP connection to ${account.imap.host} failed for account "${account.id}": ${reason}`,
        { cause: err },
      );
    }
  }
}

/** One IMAP connection per connectionKey, opened on demand and closed after idleMs without use. */
export class ImapPool {
  /** By connectionKey. */
  readonly #entries = new Map<string, PoolEntry>();
  /** connectionKey to the time (ms since epoch) until which a login is not retried. */
  readonly #loginBlockedUntil = new Map<string, number>();

  constructor(
    private readonly connect: ImapClientFactory,
    private readonly idleMs = IDLE_CLOSE_MS,
    private readonly logError: ConnectionLogger = stderrConnectionLogger,
  ) {}

  async use<T>(account: Account, fn: (client: ImapClient) => Promise<T>): Promise<T> {
    this.#assertLoginAllowed(account);
    const entry = this.#acquire(account);
    try {
      let client;
      try {
        client = await entry.client;
      } catch (err) {
        if (entry.authFailed) {
          this.#loginBlockedUntil.set(account.connectionKey, Date.now() + AUTH_BACKOFF_MS);
        }
        throw err;
      }
      try {
        return await fn(client);
      } finally {
        if (!client.usable) entry.broken = true;
      }
    } finally {
      this.#release(account.connectionKey, entry);
    }
  }

  /**
   * For a connectionKey no current account has any more (D66): forgets its login back-off and logs
   * out its connection, at once or after the last running operation. Until then the entry stays in
   * the map, so requests still holding the old account share that connection. One that comes later
   * opens a connection of its own, which closes after idleMs as usual.
   */
  retire(connectionKey: string): void {
    this.#loginBlockedUntil.delete(connectionKey);
    const entry = this.#entries.get(connectionKey);
    if (entry === undefined) return;
    entry.retired = true;
    if (entry.active === 0) this.#close(connectionKey, entry);
  }

  async closeAll(): Promise<void> {
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    await Promise.all(
      entries.map(async (entry) => {
        clearTimeout(entry.timer);
        await logoutEntry(entry);
      }),
    );
  }

  #assertLoginAllowed(account: Account): void {
    const until = this.#loginBlockedUntil.get(account.connectionKey);
    if (until === undefined) return;
    const waitMs = until - Date.now();
    if (waitMs <= 0) {
      this.#loginBlockedUntil.delete(account.connectionKey);
      return;
    }
    throw new MailError(
      'connection_failed',
      `The mail server rejected the login for account "${account.id}"; not retrying for ${String(Math.ceil(waitMs / 1000))} more seconds. Check the app password.`,
    );
  }

  #acquire(account: Account): PoolEntry {
    const existing = this.#entries.get(account.connectionKey);
    if (existing !== undefined && !existing.broken) {
      clearTimeout(existing.timer);
      existing.timer = undefined;
      existing.active += 1;
      return existing;
    }
    const entry = new PoolEntry(this.connect, account, this.logError);
    entry.active = 1;
    this.#entries.set(account.connectionKey, entry);
    return entry;
  }

  #release(connectionKey: string, entry: PoolEntry): void {
    entry.active -= 1;
    if (entry.active > 0) return;
    if (entry.broken) {
      this.#forget(connectionKey, entry);
      return;
    }
    if (entry.retired) {
      this.#close(connectionKey, entry);
      return;
    }
    entry.timer = setTimeout(() => {
      if (entry.active > 0) return;
      this.#close(connectionKey, entry);
    }, this.idleMs);
    entry.timer.unref();
  }

  #close(connectionKey: string, entry: PoolEntry): void {
    clearTimeout(entry.timer);
    this.#forget(connectionKey, entry);
    void logoutEntry(entry);
  }

  /** Leaves the map alone when a newer entry has already replaced this one. */
  #forget(connectionKey: string, entry: PoolEntry): void {
    if (this.#entries.get(connectionKey) === entry) this.#entries.delete(connectionKey);
  }
}

async function logoutEntry(entry: PoolEntry): Promise<void> {
  try {
    const client = await entry.client;
    await client.logout();
  } catch {
    // Already closed or never connected: nothing to release.
  }
}
