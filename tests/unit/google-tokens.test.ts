import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { goneConnectionKeys, signedOutConnectionKeys } from '../../src/config/snapshot.js';
import type { Account } from '../../src/config/types.js';
import { MailError } from '../../src/errors.js';
import { GoogleError, type GoogleAccess, type GoogleOAuth } from '../../src/google/oauth.js';
import { GoogleTokens } from '../../src/google/tokens.js';
import type { ImapClient } from '../../src/imap/client.js';
import { isCredentialRejection } from '../../src/imap/login-errors.js';
import { ImapPool } from '../../src/imap/pool.js';
import type { GoogleRecord } from '../../src/log.js';
import { credentialLookup, withCredential } from '../../src/mail/credentials.js';
import { accountNamed } from './account-fixture.js';
import { createTestApp, type TestApp } from './auth-fixture.js';

/** What createTestApp stores for every account: here it is the refresh token. */
const REFRESH_TOKEN = 'invented password';
const NEXT_REFRESH_TOKEN = 'SECRET-next-refresh';
const HOUR = 3_600_000;
const MARGIN = 5 * 60_000;
const ADMIN_URL = new URL('https://admin.example.com');

const SIGNED_OUT =
  'Account "a" is signed out of Google. The owner has to sign in again on its page in the admin interface (https://admin.example.com).';
const NO_TOKEN = 'Could not get a Google access token for account "a". Try again later.';
const BAD_CLIENT =
  'Google refused this server\'s OAuth client for account "a". Check MAILMCP_GOOGLE_CLIENT_ID and MAILMCP_GOOGLE_CLIENT_SECRET; if the client was replaced, sign in to the account again.';

let main: TestApp;
let refresh: ReturnType<typeof vi.fn<GoogleOAuth['refresh']>>;
let tokens: GoogleTokens;
let records: GoogleRecord[];

function access(name: string, lifetime = HOUR): GoogleAccess {
  return { accessToken: `SECRET-${name}`, expiresAt: main.now() + lifetime };
}

function build(overrides: Partial<ConstructorParameters<typeof GoogleTokens>[0]> = {}) {
  return new GoogleTokens({
    oauth: { refresh },
    registry: main.registry,
    adminUrl: ADMIN_URL,
    clock: main.now,
    log: (record) => records.push(record),
    ...overrides,
  });
}

beforeEach(() => {
  main = createTestApp(undefined, [
    accountNamed('a', { provider: 'gmail', auth: 'google' }),
    accountNamed('b', { provider: 'gmail', auth: 'google' }),
    accountNamed('p'),
  ]);
  records = [];
  let issued = 0;
  refresh = vi.fn<GoogleOAuth['refresh']>(() => {
    issued += 1;
    return Promise.resolve(access(`t${String(issued)}`));
  });
  tokens = build();
  // As main.ts wires it.
  main.registry.onChange((change) => {
    for (const key of goneConnectionKeys(change.previous, change.current)) tokens.forget(key);
  });
});

afterEach(() => {
  main.db.close();
});

function account(key = 'a'): Account {
  const found = main.registry.current().mailAccounts.get(key);
  if (found === undefined) throw new Error('no such account');
  return found;
}

/** The owner signs in again, which gives the account another secret and connectionKey. */
function signInAgain(key = 'a'): void {
  const row = main.registry.current().accounts.find((stored) => stored.key === key);
  if (row === undefined) throw new Error('no such account');
  const secret = { auth: 'google', value: NEXT_REFRESH_TOKEN } as const;
  expect(
    main.registry.saveAccount(key, { ...row, filter: 'keep' }, secret, null, undefined).ok,
  ).toBe(true);
}

/** A refresh the test ends by hand. */
function pausedRefresh(): {
  resolve: (access: GoogleAccess) => void;
  reject: (err: Error) => void;
} {
  const handle: ReturnType<typeof pausedRefresh> = {
    resolve: () => undefined,
    reject: () => undefined,
  };
  refresh.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      handle.resolve = resolve;
      handle.reject = reject;
    }),
  );
  return handle;
}

async function failureOf(attempt: Promise<object>): Promise<Error> {
  try {
    await attempt;
  } catch (err) {
    if (err instanceof Error) return err;
  }
  throw new Error('It did not fail.');
}

describe('GoogleTokens cache', () => {
  it('asks Google once with the refresh token and keeps the access token', async () => {
    await expect(tokens.accessToken(account())).resolves.toEqual({
      accessToken: 'SECRET-t1',
      fresh: true,
    });
    await expect(tokens.accessToken(account())).resolves.toEqual({
      accessToken: 'SECRET-t1',
      fresh: false,
    });
    expect(refresh.mock.calls).toEqual([[REFRESH_TOKEN]]);
  });

  it('takes a token as old 5 minutes before it expires', async () => {
    await tokens.accessToken(account());
    main.advance(HOUR - MARGIN - 1);
    await expect(tokens.accessToken(account())).resolves.toMatchObject({ fresh: false });
    main.advance(1);
    await expect(tokens.accessToken(account())).resolves.toEqual({
      accessToken: 'SECRET-t2',
      fresh: true,
    });
  });

  it('parallel calls of one connection wait for one request, also after a refused token', async () => {
    const both = await Promise.all([tokens.accessToken(account()), tokens.accessToken(account())]);
    expect(both.map(({ accessToken }) => accessToken)).toEqual(['SECRET-t1', 'SECRET-t1']);
    expect(refresh).toHaveBeenCalledTimes(1);

    const retries = await Promise.all([
      tokens.accessToken(account(), 'SECRET-t1'),
      tokens.accessToken(account(), 'SECRET-t1'),
    ]);
    expect(retries.map(({ accessToken }) => accessToken)).toEqual(['SECRET-t2', 'SECRET-t2']);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('keeps the accounts apart', async () => {
    await tokens.accessToken(account('a'));
    await expect(tokens.accessToken(account('b'))).resolves.toMatchObject({
      accessToken: 'SECRET-t2',
    });
  });

  it('never gives a refused token again', async () => {
    await tokens.accessToken(account());
    await expect(tokens.accessToken(account(), 'SECRET-t1')).resolves.toEqual({
      accessToken: 'SECRET-t2',
      fresh: true,
    });
    await expect(tokens.accessToken(account())).resolves.toMatchObject({
      accessToken: 'SECRET-t2',
    });
  });

  it('does not ask Google again when another call has already replaced the refused token', async () => {
    await tokens.accessToken(account());
    await tokens.accessToken(account(), 'SECRET-t1');
    await expect(tokens.accessToken(account(), 'SECRET-t1')).resolves.toEqual({
      accessToken: 'SECRET-t2',
      fresh: false,
    });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('drops a refused token even if the new request fails', async () => {
    await tokens.accessToken(account());
    refresh.mockRejectedValueOnce(new GoogleError('unavailable'));
    await expect(tokens.accessToken(account(), 'SECRET-t1')).rejects.toThrow(NO_TOKEN);
    await expect(tokens.accessToken(account())).resolves.toMatchObject({
      accessToken: 'SECRET-t2',
    });
  });

  it('forgets a token', async () => {
    const old = account();
    await tokens.accessToken(old);
    tokens.forget(old.connectionKey);
    await expect(tokens.accessToken(old)).resolves.toMatchObject({ accessToken: 'SECRET-t2' });
  });

  it('gives a result that comes after forget to its caller, but does not keep it', async () => {
    const paused = pausedRefresh();
    const running = tokens.accessToken(account());
    tokens.forget(account().connectionKey);
    paused.resolve(access('late'));
    await expect(running).resolves.toMatchObject({ accessToken: 'SECRET-late' });
    await expect(tokens.accessToken(account())).resolves.toEqual({
      accessToken: 'SECRET-t1',
      fresh: true,
    });
  });

  it('a late result does not replace the one asked for after forget', async () => {
    const paused = pausedRefresh();
    const running = tokens.accessToken(account());
    tokens.forget(account().connectionKey);
    await tokens.accessToken(account());
    paused.resolve(access('late'));
    await running;
    await expect(tokens.accessToken(account())).resolves.toMatchObject({
      accessToken: 'SECRET-t1',
    });
  });

  it('an old request that ends does not break up a newer one', async () => {
    const [old, newer] = [pausedRefresh(), pausedRefresh()];
    const first = tokens.accessToken(account());
    tokens.forget(account().connectionKey);
    const second = tokens.accessToken(account());
    old.resolve(access('old'));
    await first;
    const third = tokens.accessToken(account());
    newer.resolve(access('newer'));
    await expect(Promise.all([second, third])).resolves.toMatchObject([
      { accessToken: 'SECRET-newer' },
      { accessToken: 'SECRET-newer' },
    ]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('GoogleTokens failures', () => {
  it('invalid_grant marks the account once, and then Google is not asked any more', async () => {
    refresh.mockRejectedValueOnce(new GoogleError('invalid_grant'));
    const mark = vi.spyOn(main.registry, 'markSignInNeeded');
    const first = await Promise.all([
      failureOf(tokens.accessToken(account())),
      failureOf(tokens.accessToken(account())),
    ]);
    for (const err of [...first, await failureOf(tokens.accessToken(account()))]) {
      expect(err).toBeInstanceOf(MailError);
      expect(err).toMatchObject({ code: 'login_required', message: SIGNED_OUT });
    }
    expect(main.registry.isSignInNeeded(account())).toBe(true);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(records).toEqual([
      { event: 'google_token_failed', account: 'a', reason: 'invalid_grant' },
    ]);
  });

  it('a marked account gets no token from memory either', async () => {
    await tokens.accessToken(account());
    main.registry.markSignInNeeded(account());
    await expect(tokens.accessToken(account())).rejects.toMatchObject({ code: 'login_required' });
  });

  it('leaves the address out when there is no admin interface', async () => {
    main.registry.markSignInNeeded(account());
    await expect(build({ adminUrl: undefined }).accessToken(account())).rejects.toThrow(
      /in the admin interface\.$/,
    );
  });

  it('works again after a new sign-in', async () => {
    refresh.mockRejectedValueOnce(new GoogleError('invalid_grant'));
    await failureOf(tokens.accessToken(account()));
    signInAgain();
    await expect(tokens.accessToken(account())).resolves.toMatchObject({ fresh: true });
    expect(refresh).toHaveBeenLastCalledWith(NEXT_REFRESH_TOKEN);
  });

  it('a late invalid_grant does not mark an account signed in again meanwhile', async () => {
    const paused = pausedRefresh();
    const old = account();
    const running = failureOf(tokens.accessToken(old));
    signInAgain();
    await expect(tokens.accessToken(account())).resolves.toMatchObject({
      accessToken: 'SECRET-t1',
    });
    paused.reject(new GoogleError('invalid_grant'));
    // The account is not signed out any more, so the caller only has to try again.
    expect(await running).toMatchObject({ code: 'connection_failed', message: NO_TOKEN });
    expect(main.registry.isSignInNeeded(account())).toBe(false);
    await expect(tokens.accessToken(account())).resolves.toEqual({
      accessToken: 'SECRET-t1',
      fresh: false,
    });
  });

  it.each(['unavailable', 'invalid_response'] as const)(
    '%s marks nothing, and the next call asks again',
    async (reason) => {
      refresh.mockRejectedValueOnce(new GoogleError(reason));
      expect(await failureOf(tokens.accessToken(account()))).toMatchObject({
        code: 'connection_failed',
        message: NO_TOKEN,
      });
      expect(records).toEqual([{ event: 'google_token_failed', account: 'a', reason }]);
      expect(main.registry.isSignInNeeded(account())).toBe(false);
      await expect(tokens.accessToken(account())).resolves.toMatchObject({ fresh: true });
    },
  );

  it('names the client when Google refused it, and marks nothing', async () => {
    refresh.mockRejectedValueOnce(new GoogleError('client'));
    expect(await failureOf(tokens.accessToken(account()))).toMatchObject({
      code: 'connection_failed',
      message: BAD_CLIENT,
    });
    expect(main.registry.isSignInNeeded(account())).toBe(false);
  });

  it('says the same on every call when Google is not set up', async () => {
    const without = build({ oauth: undefined });
    for (let i = 0; i < 2; i += 1) {
      expect(await failureOf(without.accessToken(account()))).toMatchObject({
        code: 'connection_failed',
        message: BAD_CLIENT,
      });
    }
  });

  it('never sends a password to Google', async () => {
    const err = await failureOf(tokens.accessToken(account('p')));
    expect(refresh).not.toHaveBeenCalled();
    expect(main.registry.isSignInNeeded(account('p'))).toBe(false);
    expect(inspect(err)).not.toContain(REFRESH_TOKEN);
  });

  it('keeps the tokens out of errors and the log', async () => {
    const seen: (Error | GoogleRecord)[] = [];
    for (const reason of ['client', 'unavailable', 'invalid_grant'] as const) {
      await tokens.accessToken(account()).catch(() => undefined);
      refresh.mockRejectedValueOnce(new GoogleError(reason));
      seen.push(await failureOf(tokens.accessToken(account(), 'SECRET-t1')));
      refresh.mockResolvedValue(access('t1'));
    }
    const text = inspect([...seen, ...records], { depth: 10 });
    expect(text).not.toContain('SECRET-');
    expect(text).not.toContain(REFRESH_TOKEN);
  });
});

describe('a login back-off of the pool', () => {
  const refusal = () => Object.assign(new Error('Command failed'), { authenticationFailed: true });
  let logIn: ReturnType<typeof vi.fn<() => Promise<ImapClient>>>;
  let pool: ImapPool;

  beforeEach(() => {
    const lookup = credentialLookup(main.registry, tokens);
    logIn = vi.fn<() => Promise<ImapClient>>().mockRejectedValue(refusal());
    pool = new ImapPool((acc) => withCredential(lookup, acc, logIn, isCredentialRejection));
    // As main.ts wires it.
    main.registry.onChange((change) => {
      for (const key of signedOutConnectionKeys(change.previous, change.current)) pool.retire(key);
    });
  });

  const search = (): Promise<string> => pool.use(account(), () => Promise.resolve('found'));
  /** What an SMTP login finds out after its token was refused. */
  const revoke = async (): Promise<void> => {
    refresh.mockRejectedValue(new GoogleError('invalid_grant'));
    await failureOf(tokens.accessToken(account(), 'SECRET-t1'));
  };

  it('does not hide that the owner has to sign in again', async () => {
    await expect(search()).rejects.toThrow('Command failed');
    await expect(search()).rejects.toThrow('not retrying');
    await revoke();
    await expect(search()).rejects.toMatchObject({ code: 'login_required' });
  });

  it('does not start from a login that was running when the account was marked', async () => {
    let refuse: (err: Error) => void = () => undefined;
    logIn.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    const running = failureOf(search().then((found) => ({ found })));
    await vi.waitFor(() => {
      expect(logIn).toHaveBeenCalled();
    });
    await revoke();
    refuse(refusal());
    await running;
    await expect(search()).rejects.toMatchObject({ code: 'login_required' });
  });
});

describe('credentialLookup', () => {
  it('gives a password for a password account and an access token for a Google one', async () => {
    const lookup = credentialLookup(main.registry, tokens);
    await expect(lookup(account('p'))).resolves.toEqual({ password: 'invented password' });
    expect(refresh).not.toHaveBeenCalled();
    await expect(lookup(account())).resolves.toEqual({ accessToken: 'SECRET-t1', fresh: true });
    await expect(lookup(account(), 'SECRET-t1')).resolves.toEqual({
      accessToken: 'SECRET-t2',
      fresh: true,
    });
  });
});
