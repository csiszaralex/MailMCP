import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account, ServerAddress } from '../../src/config/types.js';
import {
  connectImap,
  ConnectionTester,
  TEST_TIMEOUT_MS,
  verifySmtp,
} from '../../src/mail/connection-test.js';
import { testAccount } from './account-fixture.js';

const START = 1_800_000_000_000;
const MINUTE = 60_000;
const SERVER_TEXT = 'mailbox a@example.org is locked, call the help desk';

/** Both servers on one host, as testAccount has them; the limit key is the same for both. */
const SHARED_HOST = testAccount();
const TWO_HOSTS = testAccount({
  imap: { host: 'imap.example.org', port: 993 },
  smtp: { host: 'smtp.example.org', port: 465 },
});

type ConnectImap = ConstructorParameters<typeof ConnectionTester>[0]['connectImap'];
type VerifySmtp = ConstructorParameters<typeof ConnectionTester>[0]['verifySmtp'];
type LoggedIn = Awaited<ReturnType<ConnectImap>>;

function imapRefusal(serverResponseCode = 'AUTHENTICATIONFAILED'): Error {
  return Object.assign(new Error(SERVER_TEXT), {
    authenticationFailed: true,
    responseStatus: 'NO',
    serverResponseCode,
  });
}

function smtpError(code: string, responseCode?: number): Error {
  return Object.assign(new Error(SERVER_TEXT), {
    code,
    ...(responseCode === undefined ? {} : { responseCode }),
  });
}

function outage(): Error {
  return Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

function setup() {
  let now = START;
  const logout = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const imap = vi.fn<ConnectImap>().mockResolvedValue({ logout });
  const smtp = vi.fn<VerifySmtp>().mockResolvedValue(undefined);
  const tester = new ConnectionTester({ connectImap: imap, verifySmtp: smtp, clock: () => now });
  return {
    tester,
    imap,
    smtp,
    logout,
    setNow: (at: number) => {
      now = at;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ConnectionTester', () => {
  it('ok only when both servers accept', async () => {
    const { tester, imap, smtp, logout } = setup();
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({ result: 'ok' });
    expect(imap).toHaveBeenCalledWith(SHARED_HOST, 'pw', expect.any(AbortSignal));
    expect(smtp).toHaveBeenCalledWith(SHARED_HOST, 'pw', expect.any(AbortSignal));
    expect(logout).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    smtp.mockRejectedValueOnce(smtpError('EAUTH', 535));
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.not.toEqual({ result: 'ok' });
    expect(logout).toHaveBeenCalledTimes(2);
  });

  it('does not try SMTP after a refused IMAP login', async () => {
    const { tester, imap, smtp } = setup();
    imap.mockRejectedValue(imapRefusal());
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({
      result: 'rejected',
      server: 'imap',
    });
    expect(smtp).not.toHaveBeenCalled();
  });

  it('maps a refusal and an outage', async () => {
    const { tester, imap, smtp } = setup();
    imap.mockRejectedValueOnce(outage());
    await expect(tester.test(TWO_HOSTS, 'pw')).resolves.toEqual({
      result: 'unreachable',
      server: 'imap',
    });
    smtp.mockRejectedValueOnce(smtpError('EAUTH', 535));
    await expect(tester.test(TWO_HOSTS, 'pw')).resolves.toEqual({
      result: 'rejected',
      server: 'smtp',
    });
    for (const err of [smtpError('ESOCKET'), smtpError('ECONNECTION', 554)]) {
      smtp.mockRejectedValueOnce(err);
      await expect(tester.test(TWO_HOSTS, 'pw')).resolves.toEqual({
        result: 'unreachable',
        server: 'smtp',
      });
    }
  });

  it('a temporary refusal is an outage', async () => {
    const { tester, imap, smtp } = setup();
    imap.mockRejectedValueOnce(imapRefusal('UNAVAILABLE'));
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({
      result: 'unreachable',
      server: 'imap',
    });
    smtp.mockRejectedValueOnce(smtpError('EAUTH', 454));
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({
      result: 'unreachable',
      server: 'smtp',
    });
  });

  it('gives up after 20 s in total and logs a late connection out', async () => {
    expect(TEST_TIMEOUT_MS).toBe(20_000);
    const { tester, imap, smtp, logout } = setup();
    let connected: (client: LoggedIn) => void = () => undefined;
    imap.mockReturnValueOnce(
      new Promise((resolve) => {
        connected = resolve;
      }),
    );
    const settled = vi.fn();
    const result = tester.test(SHARED_HOST, 'pw');
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(TEST_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    expect(imap.mock.calls[0]?.[2].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ result: 'unreachable', server: 'imap' });
    expect(imap.mock.calls[0]?.[2].aborted).toBe(true);

    connected({ logout });
    await vi.advanceTimersByTimeAsync(0);
    expect(logout).toHaveBeenCalledTimes(1);
    expect(smtp).not.toHaveBeenCalled();
  });

  it('gives SMTP only what IMAP left of the 20 s, and aborts it', async () => {
    const { tester, imap, smtp, logout } = setup();
    imap.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      return { logout };
    });
    // Like the real one: the abort makes the attempt fail.
    smtp.mockImplementationOnce((_account, _password, signal) => {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    });
    const settled = vi.fn();
    const result = tester.test(SHARED_HOST, 'pw');
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(smtp).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ result: 'unreachable', server: 'smtp' });
  });

  it('swallows an attempt that fails after the time is up', async () => {
    // Vitest fails the run on an unhandled rejection.
    const { tester, imap } = setup();
    let fail: (err: Error) => void = () => undefined;
    imap.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const result = tester.test(SHARED_HOST, 'pw');
    await vi.advanceTimersByTimeAsync(TEST_TIMEOUT_MS);
    fail(imapRefusal());
    await expect(result).resolves.toEqual({ result: 'unreachable', server: 'imap' });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('a failing or hanging logout does not spoil a successful login', async () => {
    const { tester, logout } = setup();
    logout.mockRejectedValueOnce(new Error('Connection not available'));
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({ result: 'ok' });
    logout.mockImplementationOnce(() => {
      throw new Error('already closed');
    });
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({ result: 'ok' });
    // Fake timers stand still here, so this resolves only if nothing waits for the logout.
    logout.mockReturnValueOnce(never());
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({ result: 'ok' });
  });

  it('carries no server text', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { tester, imap, smtp } = setup();
    imap.mockRejectedValueOnce(imapRefusal());
    const outcomes = [await tester.test(SHARED_HOST, 'pw')];
    smtp.mockRejectedValueOnce(smtpError('EAUTH', 535));
    outcomes.push(await tester.test(SHARED_HOST, 'pw'));
    for (const outcome of outcomes) {
      expect(Object.keys(outcome).sort()).toEqual(['result', 'server']);
    }
    expect(JSON.stringify(outcomes)).not.toContain('help desk');
    expect(write).not.toHaveBeenCalled();
  });
});

describe('ConnectionTester limit', () => {
  it('the sixth test after five refusals is limited, and free again after 15 minutes', async () => {
    const { tester, imap, setNow } = setup();
    imap.mockRejectedValue(imapRefusal());
    for (let i = 0; i < 5; i += 1) {
      await expect(tester.test(SHARED_HOST, 'pw')).resolves.toMatchObject({ result: 'rejected' });
    }
    setNow(START + 15 * MINUTE - 1);
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({ result: 'limited' });
    expect(imap).toHaveBeenCalledTimes(5);
    setNow(START + 15 * MINUTE);
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toMatchObject({ result: 'rejected' });
  });

  it('parallel tests count', async () => {
    const { tester, imap } = setup();
    imap.mockReturnValue(never());
    const running = Array.from({ length: 5 }, () => tester.test(SHARED_HOST, 'pw'));
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({ result: 'limited' });
    expect(imap).toHaveBeenCalledTimes(5);
    // They end as outages, which frees their places.
    await vi.advanceTimersByTimeAsync(TEST_TIMEOUT_MS);
    await Promise.all(running);
    imap.mockRejectedValueOnce(outage());
    await expect(tester.test(SHARED_HOST, 'pw')).resolves.toMatchObject({ result: 'unreachable' });
  });

  it('an outage does not count', async () => {
    const { tester, imap, smtp } = setup();
    for (let i = 0; i < 6; i += 1) {
      imap.mockRejectedValueOnce(outage());
      await expect(tester.test(SHARED_HOST, 'pw')).resolves.toMatchObject({
        result: 'unreachable',
      });
      smtp.mockRejectedValueOnce(smtpError('EAUTH', 454));
      await expect(tester.test(SHARED_HOST, 'pw')).resolves.toMatchObject({
        result: 'unreachable',
      });
    }
  });

  it('a success does not count', async () => {
    const { tester } = setup();
    for (let i = 0; i < 6; i += 1) {
      await expect(tester.test(SHARED_HOST, 'pw')).resolves.toEqual({ result: 'ok' });
    }
  });

  it('counts a refusal only for the server that refused, and per user name', async () => {
    const { tester, smtp } = setup();
    smtp.mockRejectedValue(smtpError('EAUTH', 535));
    for (let i = 0; i < 5; i += 1) await tester.test(TWO_HOSTS, 'pw');
    await expect(tester.test(TWO_HOSTS, 'pw')).resolves.toEqual({ result: 'limited' });
    const otherSpelling = { ...TWO_HOSTS, smtp: { host: 'SMTP.example.org', port: 465 } };
    await expect(tester.test(otherSpelling, 'pw')).resolves.toEqual({ result: 'limited' });

    smtp.mockResolvedValue(undefined);
    const otherSmtp = { ...TWO_HOSTS, smtp: { host: 'smtp2.example.org', port: 465 } };
    await expect(tester.test(otherSmtp, 'pw')).resolves.toEqual({ result: 'ok' });
    const otherUser = { ...TWO_HOSTS, username: 'b@example.org' };
    await expect(tester.test(otherUser, 'pw')).resolves.toEqual({ result: 'ok' });
    // The refusals belong to the host, whichever protocol it is used for.
    const sameHostForImap = { ...otherSmtp, imap: { host: 'smtp.example.org', port: 993 } };
    await expect(tester.test(sameHostForImap, 'pw')).resolves.toEqual({ result: 'limited' });
  });
});

describe('production logins', () => {
  const servers: Server[] = [];

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  /** A loopback server that accepts the connection and never says a word. */
  async function silentServer(): Promise<{ address: ServerAddress; client: Promise<Socket> }> {
    const server = createServer();
    servers.push(server);
    const client = new Promise<Socket>((resolve) => {
      server.once('connection', (socket) => {
        socket.on('error', () => undefined);
        socket.resume();
        resolve(socket);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const bound = server.address();
    if (bound === null || typeof bound === 'string') throw new Error('no TCP port');
    return { address: { host: '127.0.0.1', port: bound.port }, client };
  }

  const logins: [string, (account: Account, signal: AbortSignal) => Promise<object | undefined>][] =
    [
      ['connectImap', (account, signal) => connectImap(account, 'pw', signal)],
      [
        'verifySmtp',
        async (account, signal) => {
          await verifySmtp(account, 'pw', signal);
          return undefined;
        },
      ],
    ];

  it.each(logins)('%s closes a hanging connection on abort', async (_name, login) => {
    const { address, client } = await silentServer();
    const abort = new AbortController();
    const attempt = login(testAccount({ imap: address, smtp: address }), abort.signal);
    const failed = expect(attempt).rejects.toBeInstanceOf(Error);
    const socket = await client;
    const closed = once(socket, 'close');
    abort.abort();
    await failed;
    await closed;
  });

  it.each(logins)('%s opens nothing when already aborted', async (_name, login) => {
    const { address, client } = await silentServer();
    const seen = vi.fn();
    void client.then(seen);
    const account = testAccount({ imap: address, smtp: address });
    await expect(login(account, AbortSignal.abort())).rejects.toBeInstanceOf(Error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).not.toHaveBeenCalled();
  });

  it.each(logins)('%s fails when nothing listens', async (_name, login) => {
    const closed = { host: '127.0.0.1', port: 1 };
    const account = testAccount({ imap: closed, smtp: closed });
    await expect(login(account, new AbortController().signal)).rejects.toBeInstanceOf(Error);
  });
});
