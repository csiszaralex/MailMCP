import { SeenLabels } from '../../src/filter/seen-labels.js';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchAccounts } from '../../src/aggregate/search.js';
import type { Account } from '../../src/config/types.js';
import { GoogleError, type GoogleOAuth } from '../../src/google/oauth.js';
import { GoogleTokens } from '../../src/google/tokens.js';
import { ImapPool } from '../../src/imap/pool.js';
import { mailAccess } from '../../src/mail/access.js';
import { ConnectionTester, testSaved } from '../../src/mail/connection-test.js';
import { credentialLookup } from '../../src/mail/credentials.js';
import type { ToolDeps } from '../../src/server.js';
import { testAccount } from '../unit/account-fixture.js';
import { createTestApp, type TestApp } from '../unit/auth-fixture.js';
import { startImapServer, withDecoded, type SaslServer } from '../unit/sasl-server.js';
import {
  GREENMAIL_PASSWORD,
  plainConnector,
  plainLogins,
  plainSender,
} from './greenmail-client.js';
import { seed, startGreenMail, WRITE_MAILBOXES, type GreenMail } from './greenmail.js';
import { OwnDrafts } from '../../src/store/own-drafts.js';
import type { AppOptions } from '../../src/http/app.js';
import { noIndex } from '../unit/index-fixture.js';

/**
 * Accounts in Google mode against a mail server, wired as in main.ts. GreenMail takes a user's
 * password as the access token; Google itself is a fake that hands out the tokens.
 */

const GOOD_TOKEN = GREENMAIL_PASSWORD;
/** What an access token that Google has revoked looks like to the mail server. */
const DEAD_TOKEN = 'dead access token';
const SIGNED_OUT =
  'Account "test" is signed out of Google. The owner has to sign in again on its page in the admin interface (https://admin.example.com).';

let gm: GreenMail;

beforeAll(async () => {
  gm = await startGreenMail();
  await seed(gm);
});

afterAll(async () => {
  await gm.container.stop();
});

let main: TestApp;
let pool: ImapPool;
let depsFor: AppOptions['depsFor'];
let refresh: ReturnType<typeof vi.fn<GoogleOAuth['refresh']>>;
let lookup: ReturnType<typeof credentialLookup>;

beforeEach(() => {
  // Alice signs in with Google, Bob with a password. Not of type Gmail, whose search GreenMail lacks.
  const alice: Account = {
    ...gm.account,
    auth: 'google',
    level: 'send',
    mailboxes: WRITE_MAILBOXES,
  };
  main = createTestApp(undefined, [alice, gm.bob]);
  refresh = vi.fn<GoogleOAuth['refresh']>();
  const tokens = new GoogleTokens({
    oauth: { refresh },
    registry: main.registry,
    adminUrl: new URL('https://admin.example.com'),
    clock: main.now,
    log: () => undefined,
  });
  const stored = credentialLookup(main.registry, tokens);
  // The fixture's password is not GreenMail's.
  lookup = (account, refused) =>
    account.auth === 'google'
      ? stored(account, refused)
      : Promise.resolve({ password: GREENMAIL_PASSWORD });
  pool = new ImapPool(plainConnector(lookup));
  depsFor = mailAccess(
    pool,
    plainSender(lookup),
    () => undefined,
    new OwnDrafts(main.db, main.now),
    main.now,
    noIndex,
    new SeenLabels(),
  );
});

afterEach(async () => {
  await pool.closeAll();
  main.db.close();
});

const access = (accessToken: string) => ({ accessToken, expiresAt: main.now() + 3_600_000 });
const deps = (): ToolDeps => {
  const snapshot = main.registry.current();
  const builtIn = snapshot.byPath.get('/mcp');
  if (builtIn === undefined) throw new Error('no /mcp');
  return depsFor(snapshot, builtIn);
};
const alice = (): Account => {
  const account = main.registry.current().mailAccounts.get(gm.account.key);
  if (account === undefined) throw new Error('no such account');
  return account;
};
const search = async (key = gm.account.key): Promise<string[]> =>
  (await deps().providerFor(key).search('', 0, 20)).messages.map(({ subject }) => subject);

function send(subject: string) {
  return deps()
    .writerFor(gm.account.key)
    .send({
      to: ['bob@example.com'],
      cc: [],
      bcc: [],
      subject,
      body: 'Hi',
      htmlBody: undefined,
      attachments: [],
      includeSignature: false,
    });
}

/** How many mails with this subject Bob got. */
async function received(subject: string): Promise<number> {
  const client = await gm.connect(gm.bob);
  const lock = await client.getMailboxLock('INBOX');
  try {
    const found = await client.search({ subject }, { uid: true });
    return Array.isArray(found) ? found.length : 0;
  } finally {
    lock.release();
    await client.logout();
  }
}

/** Leaves a token in memory that Google revoked meanwhile. */
async function rememberDeadToken(): Promise<void> {
  refresh.mockResolvedValueOnce(access(DEAD_TOKEN));
  await lookup(alice());
}

describe('an account signed in with Google', () => {
  it('searches and sends with one access token', async () => {
    refresh.mockResolvedValue(access(GOOD_TOKEN));
    expect(await search()).toContain('Lunch?');
    expect((await send('Sent with a token')).warnings).toEqual([]);
    expect(await received('Sent with a token')).toBe(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('replaces a dead token from memory at the IMAP login', async () => {
    await rememberDeadToken();
    refresh.mockResolvedValue(access(GOOD_TOKEN));
    expect(await search()).toContain('Lunch?');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('replaces a dead token from memory at the SMTP login and sends once', async () => {
    await rememberDeadToken();
    refresh.mockResolvedValue(access(GOOD_TOKEN));
    await send('Sent after a refresh');
    expect(await received('Sent after a refresh')).toBe(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('asks for a sign-in after a revocation, at a search and at a send', async () => {
    const revoked = { code: 'login_required', message: SIGNED_OUT };
    await rememberDeadToken();
    refresh.mockRejectedValue(new GoogleError('invalid_grant'));
    await expect(send('Never sent')).rejects.toMatchObject(revoked);
    await expect(search()).rejects.toMatchObject(revoked);
    // No back-off either: that would hide the reason.
    await expect(search()).rejects.toMatchObject(revoked);
    expect(await received('Never sent')).toBe(0);
    expect(main.registry.isSignInNeeded(alice())).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('a search over several accounts still brings the others', async () => {
    await rememberDeadToken();
    refresh.mockRejectedValue(new GoogleError('invalid_grant'));
    await gm.send(gm.account, Buffer.from('Subject: For Bob\r\n\r\nHi\r\n'), {
      from: 'alice@example.com',
      to: ['bob@example.com'],
    });
    const providers = [gm.account.key, gm.bob.key].map((key) => deps().providerFor(key));
    const page = await searchAccounts(providers, '', 20, undefined);
    expect(page.messages.map(({ subject }) => subject)).toContain('For Bob');
    expect(page.errors).toEqual([{ account: 'test', code: 'login_required', message: SIGNED_OUT }]);
  });

  it('holds the login back when a new token is refused too', async () => {
    await rememberDeadToken();
    refresh.mockResolvedValue(access(DEAD_TOKEN));
    await expect(search()).rejects.toMatchObject({ code: 'connection_failed' });
    await expect(search()).rejects.toThrow('Google refused a new access token too.');
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(main.registry.isSignInNeeded(alice())).toBe(false);
  });

  it('passes the connection test after a dead token', async () => {
    await rememberDeadToken();
    refresh.mockResolvedValue(access(GOOD_TOKEN));
    const tester = new ConnectionTester({ ...plainLogins, clock: main.now });
    await expect(testSaved(tester, alice(), lookup)).resolves.toEqual({ result: 'ok' });
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('IMAP servers that refuse in two steps', () => {
  const OLD = { accessToken: 'SECRET-old', fresh: false };
  const NEW = { accessToken: 'SECRET-new', fresh: true };
  let server: SaslServer;

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.close();
  });

  const target = () =>
    testAccount({ auth: 'google', imap: { host: '127.0.0.1', port: server.port } });
  const connect = () =>
    plainConnector((_account, refused) => Promise.resolve(refused === undefined ? OLD : NEW))(
      target(),
    );

  it.each([
    // imapflow answers the reason with an empty line here, and with a \x01 there (RFC 7628).
    ['XOAUTH2', 'SASL-IR AUTH=PLAIN AUTH=XOAUTH2', ''],
    ['XOAUTH2', 'AUTH=XOAUTH2', ''],
    ['OAUTHBEARER', 'SASL-IR AUTH=PLAIN AUTH=XOAUTH2 AUTH=OAUTHBEARER', 'AQ=='],
  ])('%s with "%s": signs in with the new token', async (mechanism, capabilities, answer) => {
    server = await startImapServer(new Set([NEW.accessToken]), capabilities);
    const client = await connect();
    expect(client.usable).toBe(true);
    expect(server.logins).toEqual([
      { mechanism, token: OLD.accessToken, answer },
      { mechanism, token: NEW.accessToken },
    ]);
    await client.logout();
    // The refused connection does not stay open either.
    await server.idle();
  });

  it('a second refusal is the rejected login the pool knows, without a token', async () => {
    server = await startImapServer(new Set(), 'SASL-IR AUTH=XOAUTH2');
    const [{ reason: err }] = (await Promise.allSettled([connect()])) as [{ reason: Error }];
    expect(err).toMatchObject({
      authenticationFailed: true,
      serverResponseCode: 'AUTHENTICATIONFAILED',
    });
    expect(server.logins).toHaveLength(2);
    // The token goes over the wire in base64, so its plain form alone would prove nothing.
    expect(withDecoded(server.lines.join('\n'))).toContain('SECRET');
    expect(withDecoded(inspect(err, { depth: 10 }))).not.toContain('SECRET');
  });

  it('never falls back to a password login', async () => {
    server = await startImapServer(new Set([OLD.accessToken]), 'AUTH=PLAIN AUTH=LOGIN');
    await expect(connect()).rejects.toThrow('Unsupported authentication mechanism');
    expect(server.logins).toEqual([]);
    // Not a single command, so the token cannot have gone out in any form.
    expect(server.lines).toEqual([]);
  });
});
