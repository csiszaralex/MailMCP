import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IDLE_CLOSE_MS,
  imapConnectionOptions,
  imapConnector,
  SOCKET_TIMEOUT_MS,
  tlsConnector,
} from '../../src/imap/client.js';
import type { Account, Credential } from '../../src/config/types.js';
import { testAccount } from './account-fixture.js';
import { startImapServer } from './sasl-server.js';

const PASSWORD: Credential = { password: 'secret' };

function account(port: number): Account {
  return testAccount({ imap: { host: 'mail.example.org', port } });
}

describe('tlsConnector', () => {
  it('looks the credential up with the very account object of the call', async () => {
    const asked: Account[] = [];
    // Throwing after recording ends the call before any connection is opened.
    const credentialFor = (asking: Account): Promise<Credential> => {
      asked.push(asking);
      return Promise.reject(new Error('no password'));
    };
    const account = testAccount({ key: 'k1', connectionKey: 'c1', id: 'office' });
    await expect(tlsConnector(credentialFor, false)(account)).rejects.toThrow('no password');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBe(account);
  });
});

describe('imapConnector', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['SASL-IR AUTH=XOAUTH2', 'AUTH=XOAUTH2', 'SASL-IR AUTH=OAUTHBEARER', 'AUTH=OAUTHBEARER'])(
    'keeps the access token out of the protocol log with "%s"',
    async (capabilities) => {
      const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const tokens = ['SECRET-old', 'SECRET-new'];
      const server = await startImapServer(new Set(['SECRET-new']), capabilities);
      try {
        const connect = imapConnector(
          (_account, refused) =>
            Promise.resolve({
              accessToken: refused === undefined ? 'SECRET-old' : 'SECRET-new',
              fresh: false,
            }),
          (acc, credential) => ({
            ...imapConnectionOptions(acc, credential, true),
            doSTARTTLS: false,
          }),
        );
        const client = await connect(
          testAccount({ imap: { host: '127.0.0.1', port: server.port } }),
        );
        await client.logout();
      } finally {
        await server.close();
      }
      expect(server.logins.map(({ token }) => token)).toEqual(tokens);
      const log = write.mock.calls.map(([line]) => String(line)).join('');
      expect(log).toContain('AUTHENTICATE');
      const payloads = server.lines
        .flatMap((line) => line.split(' '))
        .filter((part) => part.length > 40);
      expect(payloads).toHaveLength(tokens.length);
      for (const secret of [...tokens, ...payloads]) expect(log).not.toContain(secret);
    },
  );
});

describe('imapConnectionOptions', () => {
  it('uses implicit TLS on 993 with certificate verification', () => {
    const options = imapConnectionOptions(account(993), PASSWORD, false);
    expect(options).toMatchObject({
      host: 'mail.example.org',
      port: 993,
      secure: true,
      auth: { user: 'a@example.org', pass: 'secret' },
      tls: { rejectUnauthorized: true },
      logger: false,
    });
  });

  it('signs in with an access token and gives no password then', () => {
    const credential = { accessToken: 'SECRET-token', fresh: true };
    expect(imapConnectionOptions(account(993), credential, false).auth).toEqual({
      user: 'a@example.org',
      accessToken: 'SECRET-token',
    });
  });

  it('gives up on a silent server instead of waiting five minutes', () => {
    expect(imapConnectionOptions(account(993), PASSWORD, false).socketTimeout).toBe(
      SOCKET_TIMEOUT_MS,
    );
    expect(SOCKET_TIMEOUT_MS).toBeLessThan(5 * 60_000);
  });

  it('keeps the socket timeout above the idle close, so idle connections log out cleanly', () => {
    expect(SOCKET_TIMEOUT_MS).toBeGreaterThan(IDLE_CLOSE_MS);
  });

  it('turns the protocol logger off unless debug is on', () => {
    expect(imapConnectionOptions(account(993), PASSWORD, false).logger).toBe(false);
  });

  it('routes the protocol log through a logger object when debug is on', () => {
    const { logger } = imapConnectionOptions(account(993), PASSWORD, true);
    expect(logger).toBeTypeOf('object');
    expect(logger).toHaveProperty('debug', expect.any(Function));
  });

  it('requires STARTTLS on any other port', () => {
    const options = imapConnectionOptions(account(143), PASSWORD, false);
    expect(options.secure).toBe(false);
    expect(options.doSTARTTLS).toBe(true);
    expect(options.tls).toMatchObject({ rejectUnauthorized: true });
  });
});
