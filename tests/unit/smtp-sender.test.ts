import { inspect } from 'node:util';
import { createTransport } from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { protocolDebugLogger } from '../../src/boundary.js';
import {
  isSmtpRefusal,
  SMTP_CONNECTION_TIMEOUT_MS,
  SMTP_SOCKET_TIMEOUT_MS,
  smtpSender,
  smtpTransportOptions,
  tlsSmtpSender,
} from '../../src/smtp/sender.js';
import { MailError } from '../../src/errors.js';
import type { Account, Credential, CredentialLookup } from '../../src/config/types.js';
import { testAccount } from './account-fixture.js';
import { startSmtpServer, xoauth2, type SaslServer } from './sasl-server.js';

const PASSWORD: Credential = { password: 'pw' };

function acc(port: number): Account {
  return testAccount({ smtp: { host: 'smtp.example.org', port } });
}

describe('smtpTransportOptions', () => {
  it('uses implicit TLS on 465', () => {
    expect(smtpTransportOptions(acc(465), PASSWORD, false)).toMatchObject({
      secure: true,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      auth: { user: 'a@example.org', pass: 'pw' },
    });
  });

  it('signs in with an access token and gives no password then', () => {
    const credential = { accessToken: 'SECRET-token', fresh: true };
    const { auth } = smtpTransportOptions(acc(465), credential, false);
    expect(auth).toEqual({ type: 'OAuth2', user: 'a@example.org' });
  });

  it('requires STARTTLS on any other port', () => {
    expect(smtpTransportOptions(acc(587), PASSWORD, false)).toMatchObject({
      secure: false,
      requireTLS: true,
    });
  });

  it('never reads files or URLs and logs nothing unless debugging', () => {
    expect(smtpTransportOptions(acc(465), PASSWORD, false)).toMatchObject({
      disableFileAccess: true,
      disableUrlAccess: true,
      logger: false,
    });
  });

  it('bounds connection, greeting and socket waits', () => {
    expect(smtpTransportOptions(acc(465), PASSWORD, false)).toMatchObject({
      connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
      greetingTimeout: SMTP_CONNECTION_TIMEOUT_MS,
      socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    });
  });

  it('passes protocol traffic to a logger when debugging', () => {
    const options = smtpTransportOptions(acc(465), PASSWORD, true);
    expect(options.debug).toBe(true);
    expect(options.logger).not.toBe(false);
  });
});

describe('tlsSmtpSender', () => {
  it('reports a failure without the server text, which may hold addresses', async () => {
    // Port 1 on localhost is closed: the connection fails before any server text exists.
    const account: Account = {
      ...acc(465),
      key: 'k1',
      id: 'office',
      smtp: { host: '127.0.0.1', port: 1 },
    };
    const send = tlsSmtpSender(() => Promise.resolve(PASSWORD), false);
    let err: Error | undefined;
    try {
      await send(account, Buffer.from('x'), { from: 'a@example.org', to: ['b@example.org'] });
    } catch (e) {
      if (e instanceof Error) err = e;
    }
    expect(err).toBeInstanceOf(MailError);
    expect(err).toMatchObject({ code: 'send_failed' });
    const message = err?.message ?? '';
    expect(message).toContain('127.0.0.1');
    expect(message).toContain('account office');
    expect(message).not.toContain('k1');
    expect(message).not.toContain('b@example.org');
    expect(err?.cause).toBeInstanceOf(Error);
  });

  it('looks the credential up with the very account object of the call', async () => {
    const asked: Account[] = [];
    // Throwing after recording ends the call before any connection is opened.
    const credentialFor = (asking: Account): Promise<Credential> => {
      asked.push(asking);
      return Promise.reject(new Error('no password'));
    };
    const account = testAccount({ key: 'k1', connectionKey: 'c1', id: 'office' });
    await expect(
      tlsSmtpSender(credentialFor, false)(account, Buffer.from('x'), {
        from: 'a@example.org',
        to: [],
      }),
    ).rejects.toThrow('no password');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBe(account);
  });
});

describe('smtpSender with an access token', () => {
  const OLD = { accessToken: 'SECRET-old', fresh: false };
  const NEW = { accessToken: 'SECRET-new', fresh: true };
  const RAW = Buffer.from('Subject: Hello\r\n\r\nHi\r\n');
  const ENVELOPE = { from: 'a@example.org', to: ['b@example.org'] };
  let server: SaslServer;

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.close();
  });

  /** Sends one mail over plaintext to the server; `credentials` are given in this order. */
  async function send(credentials: (Credential | Error)[], debug = false) {
    const left = [...credentials];
    const credentialFor = vi.fn<CredentialLookup>(() => {
      const next = left.shift();
      if (next === undefined) throw new Error('asked too often');
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    });
    const sender = smtpSender(credentialFor, (account, credential) => ({
      ...smtpTransportOptions(account, credential, debug),
      requireTLS: false,
      ignoreTLS: true,
    }));
    const account = testAccount({ id: 'office', smtp: { host: '127.0.0.1', port: server.port } });
    const [outcome] = await Promise.allSettled([sender(account, RAW, ENVELOPE)]);
    return { outcome, account, credentialFor };
  }
  const tokens = (): (string | undefined)[] => server.logins.map(({ token }) => token);

  it('signs in once more after a refused old token, and the mail goes out once', async () => {
    server = await startSmtpServer(new Set([NEW.accessToken]));
    const { outcome, account, credentialFor } = await send([OLD, NEW]);
    expect(outcome).toEqual({ status: 'fulfilled', value: { rejected: [] } });
    expect(credentialFor.mock.calls).toEqual([[account], [account, OLD.accessToken]]);
    // On its own, nodemailer would send the refused token a second time on the same connection.
    expect(tokens()).toEqual([OLD.accessToken, NEW.accessToken]);
    expect(server.logins.map(({ mechanism }) => mechanism)).toEqual(['XOAUTH2', 'XOAUTH2']);
    expect(server.messages).toEqual(['Subject: Hello\r\n\r\nHi']);
  });

  it('gives up after the second refusal', async () => {
    server = await startSmtpServer(new Set());
    const { outcome, credentialFor } = await send([OLD, { ...NEW, fresh: false }]);
    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'send_failed' } });
    expect(credentialFor).toHaveBeenCalledTimes(2);
    expect(tokens()).toEqual([OLD.accessToken, NEW.accessToken]);
    expect(server.messages).toEqual([]);
  });

  it.each([
    ['a new token', NEW],
    ['a password', PASSWORD],
  ])('does not repeat the sign-in with %s', async (_name, credential) => {
    server = await startSmtpServer(new Set());
    const { outcome, credentialFor } = await send([credential]);
    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'send_failed' } });
    expect(credentialFor).toHaveBeenCalledTimes(1);
    expect(server.logins).toHaveLength(1);
  });

  it.each([1, 2] as const)(
    'does not repeat the sign-in after a temporary refusal in %i step(s)',
    async (steps) => {
      server = await startSmtpServer(new Set(), '454 4.7.0 Temporary failure', steps);
      const { outcome, credentialFor } = await send([OLD]);
      expect(outcome).toMatchObject({
        status: 'rejected',
        reason: {
          code: 'send_failed',
          message:
            'Sending through 127.0.0.1 failed for account office (code EAUTH, response 454).',
        },
      });
      expect(credentialFor).toHaveBeenCalledTimes(1);
      expect(tokens()).toEqual([OLD.accessToken]);
    },
  );

  it.each([1, 2] as const)('names the reply code of a refusal in %i step(s)', async (steps) => {
    server = await startSmtpServer(new Set(), '535 5.7.8 Not accepted', steps);
    const { outcome } = await send([NEW]);
    expect(outcome).toMatchObject({
      reason: {
        message: 'Sending through 127.0.0.1 failed for account office (code EAUTH, response 535).',
      },
    });
    expect(tokens()).toEqual([NEW.accessToken]);
  });

  it('fails without a repeat when the server hangs up during the sign-in', async () => {
    server = await startSmtpServer(new Set(), '');
    const { outcome, credentialFor } = await send([OLD]);
    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'send_failed' } });
    expect(credentialFor).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['535 5.7.8 Not accepted', 535, true],
    ['454 4.7.0 Temporary failure', 454, false],
  ])('verify() signs in once and tells "%s" apart', async (refusal, responseCode, refused) => {
    server = await startSmtpServer(new Set([NEW.accessToken]), refusal);
    const verify = (credential: Credential) => {
      const account = testAccount({ smtp: { host: '127.0.0.1', port: server.port } });
      return createTransport({
        ...smtpTransportOptions(account, credential, false),
        requireTLS: false,
        ignoreTLS: true,
        // As in verifySmtp.
        forceAuth: true,
      }).verify();
    };
    const [{ reason }] = (await Promise.allSettled([verify(OLD)])) as [{ reason: Error }];
    expect(reason).toMatchObject({ code: 'EAUTH', responseCode });
    expect(isSmtpRefusal(reason)).toBe(refused);
    await expect(verify(NEW)).resolves.toBe(true);
    expect(tokens()).toEqual([OLD.accessToken, NEW.accessToken]);
  });

  it('does not send again when the server refuses the message, not the sign-in', async () => {
    server = await startSmtpServer(new Set([OLD.accessToken]));
    server.refuseMessages = true;
    const { outcome, credentialFor } = await send([OLD]);
    expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'send_failed' } });
    expect(credentialFor).toHaveBeenCalledTimes(1);
    expect(server.messages).toHaveLength(1);
  });

  it('passes the errors of the lookup on, before the first sign-in and after a refusal', async () => {
    const signedOut = new MailError('login_required', 'signed out');
    server = await startSmtpServer(new Set());
    expect((await send([signedOut])).outcome).toEqual({ status: 'rejected', reason: signedOut });
    expect(server.logins).toEqual([]);
    expect((await send([OLD, signedOut])).outcome).toEqual({
      status: 'rejected',
      reason: signedOut,
    });
  });

  it('puts no token into the error or the protocol log', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    server = await startSmtpServer(new Set());
    const { outcome } = await send([OLD, NEW], true);
    const text = [inspect(outcome, { depth: 10 }), ...write.mock.calls.map(([line]) => line)].join(
      '\n',
    );
    expect(text).toContain('AUTH XOAUTH2');
    for (const { accessToken } of [OLD, NEW]) {
      expect(text).not.toContain(accessToken);
      expect(text).not.toContain(xoauth2(accessToken));
    }
  });
});

describe('protocolDebugLogger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes one JSON line per entry to stderr', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    protocolDebugLogger('smtp', 'a').info({ tnx: 'x' }, 'hello %s', 'world');
    expect(write).toHaveBeenCalledTimes(1);
    const line = String(write.mock.calls[0]?.[0]);
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toMatchObject({
      debug: 'smtp',
      account: 'a',
      entry: [{ tnx: 'x' }, 'hello %s', 'world'],
    });
  });

  it('never throws on bigint, Buffer or circular values', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const circular: { self?: object } = {};
    circular.self = circular;
    const log = protocolDebugLogger('imap', 'a');
    expect(() => {
      log.debug({ uid: 5n, data: Buffer.from('abc'), circular });
    }).not.toThrow();
    const line = String(write.mock.calls[0]?.[0]);
    expect(line).toContain('"5"');
    expect(line).toContain('<3 bytes>');
  });
});
