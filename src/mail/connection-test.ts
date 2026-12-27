import { connect } from 'node:net';
import { ImapFlow } from 'imapflow';
import { createTransport } from 'nodemailer';
import type { Clock } from '../auth/tokens.js';
import type { Account } from '../config/types.js';
import { imapConnectionOptions, type ImapClient } from '../imap/client.js';
import { isCredentialRejection } from '../imap/pool.js';
import { smtpTransportOptions } from '../smtp/sender.js';

/** Budget of one test, IMAP and SMTP together (D67). */
export const TEST_TIMEOUT_MS = 20_000;
/** Tests with a refused login allowed per server and user name within the window (D67). */
const MAX_REFUSED_TESTS = 5;
const REFUSAL_WINDOW_MS = 15 * 60_000;

/** Names the server that failed, never what it said. */
interface TestFailure {
  result: 'rejected' | 'unreachable';
  server: 'imap' | 'smtp';
}

export type TestOutcome = { result: 'ok' } | TestFailure | { result: 'limited' };

export interface ConnectionTesterDeps {
  /** Must give up and close its connection when the signal aborts; so must verifySmtp. */
  connectImap: (
    account: Account,
    password: string,
    signal: AbortSignal,
  ) => Promise<Pick<ImapClient, 'logout'>>;
  verifySmtp: (account: Account, password: string, signal: AbortSignal) => Promise<void>;
  clock: Clock;
  timeoutMs?: number;
}

/** One test in the limit: running, or ended with a refused login. */
interface CountedTest {
  startedAt: number;
}

/** Logs in to an account's IMAP and SMTP server and leaves; reads and sends no mail (D67). */
export class ConnectionTester {
  /** By limitKey. */
  readonly #counted = new Map<string, Set<CountedTest>>();

  constructor(private readonly deps: ConnectionTesterDeps) {}

  async test(account: Account, password: string): Promise<TestOutcome> {
    // No await before the test is counted, so parallel tests cannot all slip under the limit.
    this.#dropExpired();
    const keys = {
      imap: limitKey(account.imap.host, account.username),
      smtp: limitKey(account.smtp.host, account.username),
    };
    if (this.#isFull(keys.imap) || this.#isFull(keys.smtp)) return { result: 'limited' };
    const counted: CountedTest = { startedAt: this.deps.clock() };
    // A shared host gives the same key twice; the Set still holds the test once.
    this.#count(keys.imap, counted);
    this.#count(keys.smtp, counted);

    const failure = await this.#logIn(account, password);
    // Only a refused login stays counted, and only for the server that refused it.
    const refusedKey = failure?.result === 'rejected' ? keys[failure.server] : undefined;
    for (const key of [keys.imap, keys.smtp]) {
      if (key !== refusedKey) this.#counted.get(key)?.delete(counted);
    }
    return failure ?? { result: 'ok' };
  }

  /** Never rejects. SMTP comes only after IMAP, so a wrong password is one refused login. */
  async #logIn(account: Account, password: string): Promise<TestFailure | undefined> {
    const { connectImap, verifySmtp, timeoutMs = TEST_TIMEOUT_MS } = this.deps;
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        resolve();
        abort.abort();
      }, timeoutMs);
    });

    const attempt = (
      server: TestFailure['server'],
      login: () => Promise<void>,
      isRefusal: (err: Error) => boolean,
    ): Promise<TestFailure | undefined> => {
      // Handles its own error, so an attempt that fails after the time is up is no unhandled rejection.
      const run = async (): Promise<TestFailure | undefined> => {
        try {
          await login();
          return undefined;
        } catch (err) {
          const refused = err instanceof Error && isRefusal(err);
          return { result: refused ? 'rejected' : 'unreachable', server };
        }
      };
      return Promise.race([
        run(),
        timeUp.then((): TestFailure => ({ result: 'unreachable', server })),
      ]);
    };

    try {
      const imapFailure = await attempt(
        'imap',
        async () => {
          const client = await connectImap(account, password, abort.signal);
          // Also reached by a connection that opens after the time is up. Not awaited: the login
          // has succeeded, and a slow logout must not use up the time of SMTP.
          void logOut(client);
        },
        isCredentialRejection,
      );
      if (imapFailure !== undefined) return imapFailure;
      return await attempt(
        'smtp',
        () => verifySmtp(account, password, abort.signal),
        isSmtpRefusal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  #isFull(key: string): boolean {
    return (this.#counted.get(key)?.size ?? 0) >= MAX_REFUSED_TESTS;
  }

  #count(key: string, test: CountedTest): void {
    const tests = this.#counted.get(key) ?? new Set();
    tests.add(test);
    this.#counted.set(key, tests);
  }

  #dropExpired(): void {
    const expiredAt = this.deps.clock() - REFUSAL_WINDOW_MS;
    for (const [key, tests] of this.#counted) {
      for (const test of tests) {
        if (test.startedAt <= expiredAt) tests.delete(test);
      }
      if (tests.size === 0) this.#counted.delete(key);
    }
  }
}

/** Host names are case-insensitive, so another spelling must not give five more refused logins. */
function limitKey(host: string, username: string): string {
  return `${host.toLowerCase()}\n${username}`;
}

/** nodemailer reports every failed AUTH as EAUTH; a 4xx reply is the server's state, not the password. */
function isSmtpRefusal(err: Error): boolean {
  if (!('code' in err) || err.code !== 'EAUTH') return false;
  const status = 'responseCode' in err ? err.responseCode : undefined;
  return !(typeof status === 'number' && status >= 400 && status < 500);
}

async function logOut(client: Pick<ImapClient, 'logout'>): Promise<void> {
  try {
    await client.logout();
  } catch {
    // The login has already succeeded; how the connection ends does not matter.
  }
}

/**
 * The production IMAP login. tlsConnector does not fit: it neither listens for 'error' nor can be
 * stopped while connecting. The protocol log stays off even with MAILMCP_DEBUG=1, because it would
 * print the server's text (D67).
 */
export async function connectImap(
  account: Account,
  password: string,
  signal: AbortSignal,
): Promise<Pick<ImapClient, 'logout'>> {
  signal.throwIfAborted();
  const client = new ImapFlow(imapConnectionOptions(account, password, false));
  // Without a listener an 'error' after connect would crash the process.
  client.on('error', () => undefined);
  signal.addEventListener(
    'abort',
    () => {
      client.close();
    },
    { once: true },
  );
  await client.connect();
  return client;
}

/** The production SMTP login. The protocol log stays off, as in connectImap. */
export async function verifySmtp(
  account: Account,
  password: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const transport = createTransport({
    ...smtpTransportOptions(account, password, false),
    // Without this, verify() succeeds without a login on a server that does not offer AUTH.
    forceAuth: true,
    // transport.close() does not close the connection of a running verify(), so the socket is
    // opened here, where the signal can destroy it. nodemailer still does the TLS on top of it.
    getSocket: (_options, callback) => {
      const socket = connect({ host: account.smtp.host, port: account.smtp.port, signal });
      // Stays attached: the signal's error may come when nodemailer listens only to the TLS socket.
      socket.on('error', (err) => {
        callback(err);
      });
      socket.once('connect', () => {
        callback(null, { connection: socket });
      });
    },
  });
  try {
    await transport.verify();
  } finally {
    transport.close();
  }
}
