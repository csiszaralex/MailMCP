import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_BACKOFF_MS, ImapPool } from '../../src/imap/pool.js';
import { IDLE_CLOSE_MS, type ImapClient } from '../../src/imap/client.js';
import type { Account } from '../../src/config/types.js';
import { MailError } from '../../src/errors.js';
import type { ConnectionErrorRecord } from '../../src/log.js';
import { testAccount } from './account-fixture.js';

const ACCOUNT = testAccount({
  key: 'k1',
  connectionKey: 'c1',
  id: 'office',
  imap: { host: 'h', port: 993 },
});
/** The same account after the owner changed its connection. */
const CHANGED = { ...ACCOUNT, connectionKey: 'c2', imap: { host: 'h2', port: 993 } };

interface FakeClient {
  client: ImapClient;
  logouts: number;
  emitClose: () => void;
  emitError: (err?: Error) => void;
  setUsable: (usable: boolean) => void;
}

function fakeClient(): FakeClient {
  const listeners: { close?: () => void; error?: (err: Error) => void } = {};
  let usable = true;
  const state = { logouts: 0 };
  const client = {
    get usable() {
      return usable;
    },
    mailbox: false,
    on(event: 'close' | 'error', listener: (err: Error) => void) {
      if (event === 'close') {
        listeners.close = () => {
          listener(new Error('closed'));
        };
      } else listeners.error = listener;
    },
    logout: () => {
      state.logouts += 1;
      return Promise.resolve();
    },
  } as Partial<ImapClient> as ImapClient;
  return {
    client,
    get logouts() {
      return state.logouts;
    },
    emitClose: () => listeners.close?.(),
    emitError: (err = new Error('boom')) => listeners.error?.(err),
    setUsable: (value) => {
      usable = value;
    },
  };
}

/** A connect function that hands out the given fakes in order. */
function sequence(fakes: FakeClient[]) {
  let i = 0;
  return vi.fn(() => {
    const next = fakes[i++];
    if (next === undefined) throw new Error('no more fake clients');
    return Promise.resolve(next.client);
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

/** A promise the test settles by hand. */
function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (err: Error) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function rejectedLogin(): Error {
  return Object.assign(new Error('Command failed'), {
    authenticationFailed: true,
    responseStatus: 'NO',
    serverResponseCode: 'AUTHENTICATIONFAILED',
  });
}

describe('ImapPool', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reuses one connection per account', async () => {
    const fake = fakeClient();
    const connect = vi.fn(() => Promise.resolve(fake.client));
    const pool = new ImapPool(connect, 60_000);
    await pool.use(ACCOUNT, () => Promise.resolve(1));
    await pool.use(ACCOUNT, () => Promise.resolve(2));
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('logs out after the idle time and reconnects on next use', async () => {
    const fakes = [fakeClient(), fakeClient()];
    const connect = sequence(fakes);
    const pool = new ImapPool(connect, 60_000);
    await pool.use(ACCOUNT, () => Promise.resolve());
    await vi.advanceTimersByTimeAsync(60_001);
    expect(fakes[0]?.logouts).toBe(1);
    await pool.use(ACCOUNT, () => Promise.resolve());
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('closes idle connections after IDLE_CLOSE_MS by default', async () => {
    const fake = fakeClient();
    const pool = new ImapPool(() => Promise.resolve(fake.client));
    await pool.use(ACCOUNT, () => Promise.resolve());
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 1);
    expect(fake.logouts).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.logouts).toBe(1);
  });

  it('does not close while a call is still running', async () => {
    const fake = fakeClient();
    const pool = new ImapPool(() => Promise.resolve(fake.client), 1_000);
    let finish: () => void = () => undefined;
    const running = pool.use(ACCOUNT, () => new Promise<void>((resolve) => (finish = resolve)));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.logouts).toBe(0);
    finish();
    await running;
  });

  it('reconnects after the server closed the connection', async () => {
    const fakes = [fakeClient(), fakeClient()];
    const connect = sequence(fakes);
    const pool = new ImapPool(connect, 60_000);
    await pool.use(ACCOUNT, () => Promise.resolve());
    fakes[0]?.emitClose();
    await pool.use(ACCOUNT, () => Promise.resolve());
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('survives an error event and reconnects on next use', async () => {
    const fakes = [fakeClient(), fakeClient()];
    const connect = sequence(fakes);
    const pool = new ImapPool(connect, 60_000, () => undefined);
    await pool.use(ACCOUNT, () => Promise.resolve());
    expect(() => fakes[0]?.emitError()).not.toThrow();
    await pool.use(ACCOUNT, () => Promise.resolve());
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('logs the class of a connection error once, without its message', async () => {
    const fake = fakeClient();
    const records: ConnectionErrorRecord[] = [];
    const pool = new ImapPool(
      () => Promise.resolve(fake.client),
      60_000,
      (r) => records.push(r),
    );
    await pool.use(ACCOUNT, () => Promise.resolve());
    const failure = Object.assign(new Error('secret server text'), { code: 'ECONNRESET' });
    fake.emitError(failure);
    fake.emitError(failure);
    expect(records).toEqual([
      {
        event: 'connection_error',
        account: 'k1',
        error: {
          name: 'Error',
          code: 'ECONNRESET',
          responseStatus: null,
          serverResponseCode: null,
        },
      },
    ]);
  });

  it('reconnects when the client became unusable during a call', async () => {
    const fakes = [fakeClient(), fakeClient()];
    const connect = sequence(fakes);
    const pool = new ImapPool(connect, 60_000);
    await expect(
      pool.use(ACCOUNT, () => {
        fakes[0]?.setUsable(false);
        return Promise.reject(new Error('socket hang up'));
      }),
    ).rejects.toThrow('socket hang up');
    await pool.use(ACCOUNT, () => Promise.resolve());
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('wraps a failed connect in connection_failed and retries next time', async () => {
    const fake = fakeClient();
    const connect = vi
      .fn<() => Promise<ImapClient>>()
      .mockRejectedValueOnce(
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      )
      .mockResolvedValue(fake.client);
    const pool = new ImapPool(connect, 60_000);
    const failure = pool.use(ACCOUNT, () => Promise.resolve());
    await expect(failure).rejects.toBeInstanceOf(MailError);
    await expect(failure).rejects.toMatchObject({
      code: 'connection_failed',
      message: 'IMAP connection to h failed for account "office": connect ECONNREFUSED',
    });
    await pool.use(ACCOUNT, () => Promise.resolve());
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('does not retry a rejected login until the back-off has passed', async () => {
    const fake = fakeClient();
    const connect = vi
      .fn<() => Promise<ImapClient>>()
      .mockRejectedValueOnce(rejectedLogin())
      .mockResolvedValue(fake.client);
    const pool = new ImapPool(connect, 60_000);
    await expect(pool.use(ACCOUNT, () => Promise.resolve())).rejects.toMatchObject({
      code: 'connection_failed',
    });
    const blocked = pool.use(ACCOUNT, () => Promise.resolve());
    await expect(blocked).rejects.toMatchObject({ code: 'connection_failed' });
    await expect(blocked).rejects.toThrow('rejected the login for account "office"');
    await expect(blocked).rejects.toThrow('app password');
    expect(connect).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(AUTH_BACKOFF_MS);
    await pool.use(ACCOUNT, () => Promise.resolve());
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('names no password in the back-off of a Google account', async () => {
    const google = testAccount({
      id: 'shop',
      connectionKey: 'g1',
      provider: 'gmail',
      auth: 'google',
    });
    const connect = vi.fn<() => Promise<ImapClient>>().mockRejectedValueOnce(rejectedLogin());
    const pool = new ImapPool(connect, 60_000);
    await expect(pool.use(google, () => Promise.resolve())).rejects.toThrow('Command failed');
    await expect(pool.use(google, () => Promise.resolve())).rejects.toThrow(
      'The mail server rejected the login for account "shop"; not retrying for 300 more seconds. Google refused a new access token too.',
    );
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('passes a MailError of the connect on as it is, and does not hold the next login back', async () => {
    const signedOut = new MailError('login_required', 'signed out');
    const fake = fakeClient();
    const connect = vi
      .fn<() => Promise<ImapClient>>()
      .mockRejectedValueOnce(signedOut)
      .mockResolvedValue(fake.client);
    const pool = new ImapPool(connect, 60_000);
    await expect(pool.use(ACCOUNT, () => Promise.resolve())).rejects.toBe(signedOut);
    await expect(pool.use(ACCOUNT, () => Promise.resolve('in'))).resolves.toBe('in');
  });

  it('retries at once after a transient login refusal', async () => {
    for (const refusal of [
      { responseStatus: 'NO', serverResponseCode: 'UNAVAILABLE' },
      { responseStatus: 'NO', serverResponseCode: 'INUSE' },
      { responseStatus: 'BAD' },
    ]) {
      const fake = fakeClient();
      const rejected = Object.assign(new Error('Command failed'), {
        authenticationFailed: true,
        ...refusal,
      });
      const connect = vi
        .fn<() => Promise<ImapClient>>()
        .mockRejectedValueOnce(rejected)
        .mockResolvedValue(fake.client);
      const pool = new ImapPool(connect, 60_000);
      await expect(pool.use(ACCOUNT, () => Promise.resolve())).rejects.toMatchObject({
        code: 'connection_failed',
      });
      await pool.use(ACCOUNT, () => Promise.resolve());
      expect(connect, JSON.stringify(refusal)).toHaveBeenCalledTimes(2);
    }
  });

  it('closeAll logs out every open connection', async () => {
    const fake = fakeClient();
    const pool = new ImapPool(() => Promise.resolve(fake.client), 60_000);
    await pool.use(ACCOUNT, () => Promise.resolve());
    await pool.closeAll();
    expect(fake.logouts).toBe(1);
  });

  it('retire logs out an idle connection at once', async () => {
    const fake = fakeClient();
    const pool = new ImapPool(() => Promise.resolve(fake.client), 60_000);
    await pool.use(ACCOUNT, () => Promise.resolve());
    pool.retire('c1');
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.logouts).toBe(1);
    // The idle timer is gone too, and a second retire finds nothing to close.
    pool.retire('c1');
    await vi.advanceTimersByTimeAsync(60_001);
    expect(fake.logouts).toBe(1);
  });

  it('retire goes by the connection key, not by the account key or id', async () => {
    const fake = fakeClient();
    const pool = new ImapPool(() => Promise.resolve(fake.client), 60_000);
    await pool.use(ACCOUNT, () => Promise.resolve());
    pool.retire('k1');
    pool.retire('office');
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.logouts).toBe(0);
  });

  it('retire lets a running operation finish, then logs out', async () => {
    const fake = fakeClient();
    const pool = new ImapPool(() => Promise.resolve(fake.client), 60_000);
    const gate = deferred<string>();
    const running = pool.use(ACCOUNT, () => gate.promise);
    await vi.advanceTimersByTimeAsync(0);
    pool.retire('c1');
    pool.retire('c1');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fake.logouts).toBe(0);
    gate.resolve('done');
    await expect(running).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.logouts).toBe(1);
  });

  it('a retired connection serves its old account until the last operation ends', async () => {
    const fake = fakeClient();
    const connect = sequence([fake]);
    const pool = new ImapPool(connect, 60_000);
    const [first, second] = [deferred(), deferred()];
    const running = pool.use(ACCOUNT, () => first.promise);
    await vi.advanceTimersByTimeAsync(0);
    pool.retire('c1');
    const late = pool.use(ACCOUNT, () => second.promise);
    first.resolve();
    await running;
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.logouts).toBe(0);
    second.resolve();
    await late;
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.logouts).toBe(1);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('retire during the connect lets the waiting operation run, then logs out', async () => {
    const fake = fakeClient();
    const connecting = deferred<ImapClient>();
    const pool = new ImapPool(() => connecting.promise, 60_000);
    const running = pool.use(ACCOUNT, () => Promise.resolve('done'));
    pool.retire('c1');
    connecting.resolve(fake.client);
    await expect(running).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.logouts).toBe(1);
  });

  it('an old account object used after retire gets a connection that still closes', async () => {
    const fakes = [fakeClient(), fakeClient(), fakeClient()];
    const pool = new ImapPool(sequence(fakes), 60_000);
    await pool.use(ACCOUNT, () => Promise.resolve());
    pool.retire('c1');
    await pool.use(ACCOUNT, () => Promise.resolve());
    await vi.advanceTimersByTimeAsync(60_001);
    expect(fakes[1]?.logouts).toBe(1);

    await pool.use(ACCOUNT, () => Promise.resolve());
    pool.retire('c1');
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes[2]?.logouts).toBe(1);
  });

  it('closeAll logs out a retired connection that is still in use', async () => {
    const fake = fakeClient();
    const pool = new ImapPool(() => Promise.resolve(fake.client), 60_000);
    void pool.use(ACCOUNT, () => new Promise<void>(() => undefined));
    await vi.advanceTimersByTimeAsync(0);
    pool.retire('c1');
    await pool.closeAll();
    expect(fake.logouts).toBe(1);
  });

  it('a new connectionKey is not held back by the old login back-off', async () => {
    const connect = vi
      .fn<(account: Account) => Promise<ImapClient>>()
      .mockRejectedValueOnce(rejectedLogin())
      .mockResolvedValue(fakeClient().client);
    const pool = new ImapPool(connect, 60_000);
    await expect(pool.use(ACCOUNT, () => Promise.resolve())).rejects.toThrow('Command failed');
    await expect(pool.use(CHANGED, () => Promise.resolve('in'))).resolves.toBe('in');
    await expect(pool.use(ACCOUNT, () => Promise.resolve())).rejects.toThrow('not retrying');
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('an old login rejected after retire does not hold back the new connectionKey', async () => {
    const oldLogin = deferred<ImapClient>();
    const connect = vi
      .fn<(account: Account) => Promise<ImapClient>>()
      .mockReturnValueOnce(oldLogin.promise)
      .mockResolvedValue(fakeClient().client);
    const pool = new ImapPool(connect, 60_000);
    const old = expect(pool.use(ACCOUNT, () => Promise.resolve())).rejects.toThrow(
      'Command failed',
    );
    pool.retire('c1');
    oldLogin.reject(rejectedLogin());
    await old;
    await expect(pool.use(CHANGED, () => Promise.resolve('in'))).resolves.toBe('in');
  });

  it('retire clears the back-off of the connection', async () => {
    const connect = vi
      .fn<() => Promise<ImapClient>>()
      .mockRejectedValueOnce(rejectedLogin())
      .mockResolvedValue(fakeClient().client);
    const pool = new ImapPool(connect, 60_000);
    await expect(pool.use(ACCOUNT, () => Promise.resolve())).rejects.toThrow('Command failed');
    pool.retire('c1');
    await expect(pool.use(ACCOUNT, () => Promise.resolve('in'))).resolves.toBe('in');
  });

  it('an old account object never shares a connection with the new one', async () => {
    const [oldFake, newFake] = [fakeClient(), fakeClient()];
    const connect = vi.fn((account: Account) =>
      Promise.resolve(account === ACCOUNT ? oldFake.client : newFake.client),
    );
    const pool = new ImapPool(connect, 60_000);
    const gate = deferred();
    const running = pool.use(ACCOUNT, () => gate.promise);
    await vi.advanceTimersByTimeAsync(0);
    pool.retire('c1');
    expect(await pool.use(CHANGED, (client) => Promise.resolve(client))).toBe(newFake.client);
    expect(await pool.use(ACCOUNT, (client) => Promise.resolve(client))).toBe(oldFake.client);
    gate.resolve();
    await running;
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(oldFake.logouts).toBe(1);
    expect(newFake.logouts).toBe(0);
  });
});
