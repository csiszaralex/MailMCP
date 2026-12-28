import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGN_IN_MS } from '../../src/admin/google-sign-in.js';
import type { AdminLogRecord } from '../../src/admin/log.js';
import { SESSION_IDLE_MS } from '../../src/admin/session.js';
import { texts } from '../../src/admin/texts/index.js';
import { GoogleOAuth } from '../../src/google/oauth.js';
import type { TestOutcome } from '../../src/mail/connection-test.js';
import { ConfigStore, type AccountRow } from '../../src/store/config-store.js';
import {
  ADMIN_URL,
  createAdminTest,
  formOf,
  unescape,
  type AdminRequest,
  type AdminTest,
} from './admin-fixture.js';
import { createTestApp } from './auth-fixture.js';
import { ruleFrom, storedRule } from './config-row-fixture.js';

const CLIENT = { clientId: 'client-1.example.com', clientSecret: 'SECRET-client' };
const MAIL_SCOPE = 'https://mail.google.com/';
const CODE = 'SECRET-code';
const REFRESH_TOKEN = 'SECRET-refresh';
const ACCESS_TOKEN = 'SECRET-access';
/** The user name of account a. */
const EMAIL = 'a@example.org';
const APP_PASSWORD = 'SECRET-app-password';
const REDIRECT_URI = `${ADMIN_URL.origin}/google/callback`;
const REJECTED: TestOutcome = { result: 'rejected', server: 'imap' };
const t = texts.hu;

type Form = Record<string, string>;

/** What Google's token endpoint would answer; `over` replaces fields of it, undefined drops one. */
interface GoogleAnswer {
  email: string;
  status: number;
  over: Record<string, string | undefined>;
}

let test: AdminTest;
let cookie: string;
let google: GoogleAnswer;
let fetchFn: ReturnType<typeof vi.fn<typeof fetch>>;
/** Every page and header the server sent, except the page that sends the answer of Google on. */
let sent: string[];
/** Every state this test got from the server. */
let states: string[];

function answer(): Response {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    iss: 'https://accounts.google.com',
    aud: CLIENT.clientId,
    exp: test.main.now() / 1000 + 3600,
    email: google.email,
    email_verified: true,
  };
  const body = {
    access_token: ACCESS_TOKEN,
    expires_in: 3599,
    refresh_token: REFRESH_TOKEN,
    scope: `openid ${MAIL_SCOPE}`,
    id_token: `${part({ alg: 'RS256' })}.${part(claims)}.x`,
    ...google.over,
  };
  return new Response(JSON.stringify(body), { status: google.status });
}

beforeEach(async () => {
  google = { email: EMAIL, status: 200, over: {} };
  fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(answer()));
  sent = [];
  states = [];
  const main = createTestApp();
  test = createAdminTest(undefined, false, {
    main,
    oauth: new GoogleOAuth(CLIENT, fetchFn, main.now),
  });
  cookie = await test.signIn();
  test.records.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  // Whatever the test did: no page, header or log line may hold a secret.
  const logs = JSON.stringify([test.records, test.googleRecords]);
  const everything = unescape([...sent, logs].join('\n'));
  expect(everything).not.toContain('SECRET');
  for (const state of states) expect(everything).not.toContain(state);
  expect(test.httpErrors).toEqual([]);
  test.main.db.close();
});

async function request(path: string, options: AdminRequest = {}): Promise<Response> {
  const response = await test.request(path, { cookie, ...options });
  const headers = [...response.headers].filter(
    ([, value]) => !value.startsWith('https://accounts.google.com/'),
  );
  sent.push(await response.clone().text(), JSON.stringify(headers));
  return response;
}
const post = (path: string, form: Form, options: AdminRequest = {}): Promise<Response> =>
  request(path, { form, ...options });

const account = (key: string): AccountRow | undefined =>
  test.main.registry.current().accounts.find((row) => row.key === key);
const byId = (id: string): AccountRow | undefined =>
  test.main.registry.current().accounts.find((row) => row.id === id);
function secretOf(key: string) {
  const stored = test.main.registry.current().mailAccounts.get(key);
  if (stored === undefined) throw new Error('no such account');
  return test.main.registry.secretFor(stored);
}
/** Turns account a into a saved Google account. */
function makeGoogle(): AccountRow {
  const row = account('a');
  if (row === undefined) throw new Error('no such account');
  const secret = { auth: 'google', value: 'SECRET-old-refresh' } as const;
  const input = { ...row, provider: 'gmail', filter: 'keep' } as const;
  test.main.registry.saveAccount('a', input, secret, { result: 'ok', at: 0 }, undefined);
  const saved = account('a');
  if (saved === undefined) throw new Error('no such account');
  return saved;
}
function markSignedOut(): void {
  const stored = test.main.registry.current().mailAccounts.get('a');
  if (stored === undefined) throw new Error('no such account');
  test.main.registry.markSignInNeeded(stored);
}

async function page(path: string): Promise<string> {
  const response = await request(path);
  expect(response.status).toBe(200);
  return response.text();
}
const open = async (path: string): Promise<Form> => formOf(await page(path));

/** The address of Google a response leads to. */
function toGoogle(response: Response): URL {
  expect(response.status).toBe(303);
  const url = new URL(response.headers.get('location') ?? '', ADMIN_URL);
  expect(url.origin).toBe('https://accounts.google.com');
  states.push(url.searchParams.get('state') ?? '');
  return url;
}
/** Sends a form that must lead to Google, and gives the state it went with. */
async function start(path: string, form: Form): Promise<string> {
  return toGoogle(await post(path, form)).searchParams.get('state') ?? '';
}
const comeBack = (state: string, form: Form = { code: CODE }): Promise<Response> =>
  post('/google/callback', { state, ...form });

/** Comes back from Google and gives the page the browser lands on. */
async function land(state: string, form?: Form): Promise<{ path: string; html: string }> {
  const response = await comeBack(state, form);
  expect(response.status).toBe(303);
  const path = response.headers.get('location') ?? '';
  return { path, html: await page(path) };
}

const toast = (html: string): string =>
  unescape(/<div class="toasts"[^>]*>[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? '');
const problem = (html: string): string =>
  unescape(/<div class="problem"[\s\S]*?<\/b>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? '').trim();
const errorOf = (html: string, field: string): string | undefined => {
  const text = new RegExp(`id="${field}-error">[\\s\\S]*?<span>([\\s\\S]*?)</span>`).exec(html);
  return text?.[1] === undefined ? undefined : unescape(text[1]);
};
const formAction = (response: Response): string =>
  /form-action ([^;]*)/.exec(response.headers.get('content-security-policy') ?? '')?.[1] ?? '';
const failures = (): AdminLogRecord[] =>
  test.records.filter(({ event }) => event === 'google_sign_in_failed');
const failed = (target: string | null, reason: string) => ({
  event: 'google_sign_in_failed',
  target,
  reason,
});

const NEW: Form = {
  name: 'Személyes',
  id: 'personal',
  purpose: 'Levelek',
  signature: '',
  kind: 'gmail',
  auth: 'google',
  address: 'Anna.Teszt@gmail.com',
  user: '',
  imapHost: '',
  imapPort: '993',
  smtpHost: '',
  smtpPort: '465',
  limit: 'draft',
  ask: 'on',
  password: '',
};

/** Stops the request to Google or the connection test until the returned function is called. */
function pause<T>(value: T): { run: () => Promise<T>; started: Promise<void>; finish: () => void } {
  let start: () => void = () => undefined;
  let finish: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const result = new Promise<T>((resolve) => {
    finish = () => {
      resolve(value);
    };
  });
  return {
    run: () => {
      start();
      return result;
    },
    started,
    finish,
  };
}

describe('signing in with Google', () => {
  it('adds a new account in one go', async () => {
    const form = await open('/accounts/new');
    expect(form).toMatchObject({ kind: 'gmail', auth: 'google' });
    const response = await post('/accounts/new', { ...form, ...NEW });
    const url = toGoogle(response);
    const state = url.searchParams.get('state') ?? '';
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      redirect_uri: REDIRECT_URI,
      login_hint: 'Anna.Teszt@gmail.com',
      code_challenge_method: 'S256',
    });
    expect(Buffer.from(state, 'base64url')).toHaveLength(32);
    // Nothing is written, tested or asked before the owner is back.
    expect(byId('personal')).toBeUndefined();
    expect(test.records).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();

    // Gmail takes both spellings as one mailbox.
    google.email = 'annateszt@gmail.com';
    const { path, html } = await land(state);
    expect(path).toBe('/');
    expect(toast(html)).toBe(t.tAdded('Személyes'));

    const [, init] = fetchFn.mock.calls[0] ?? [];
    const asked = new URLSearchParams(
      init?.body instanceof URLSearchParams ? init.body : undefined,
    );
    expect(asked.get('code')).toBe(CODE);
    expect(asked.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(
      createHash('sha256')
        .update(asked.get('code_verifier') ?? '')
        .digest('base64url'),
    ).toBe(url.searchParams.get('code_challenge'));

    const added = byId('personal');
    expect(added).toMatchObject({
      auth: 'google',
      provider: 'gmail',
      username: 'Anna.Teszt@gmail.com',
      limit: 'draft',
      test: { result: 'ok', at: test.main.now() },
    });
    expect(secretOf(added?.key ?? '')).toEqual({ auth: 'google', value: REFRESH_TOKEN });
    expect(test.tester.logins).toMatchObject([
      { accessToken: ACCESS_TOKEN, fresh: true, account: { auth: 'google' } },
    ]);
    expect(test.records).toEqual([
      {
        event: 'admin_change',
        action: 'google_signed_in',
        target: added?.key,
        fields: expect.arrayContaining(['id', 'address', 'password']) as string[],
      },
    ]);
  });

  it('checks the fields before it goes to Google', async () => {
    const response = await post('/accounts/new', { ...NEW, name: 'A', password: APP_PASSWORD });
    expect(response.status).toBe(422);
    const html = await response.text();
    expect(errorOf(html, 'name')).toBe(t.errors.taken.name);
    expect(errorOf(html, 'password')).toBeUndefined();
    // A password typed before the method was switched is not kept.
    expect(formOf(html)).not.toHaveProperty('held');
    expect(formOf(html)).toMatchObject({ auth: 'google', address: NEW.address });
    expect(formAction(response)).toBe("'self' https://accounts.google.com");
  });

  it('switches a password account to Google and back', async () => {
    const form = await open('/accounts/a');
    expect(form.auth).toBe('password');
    const state = await start('/accounts/a', { ...form, kind: 'gmail', auth: 'google' });
    expect(secretOf('a').auth).toBe('password');
    await land(state);
    expect(secretOf('a')).toEqual({ auth: 'google', value: REFRESH_TOKEN });

    const again = await page('/accounts/a');
    expect(formOf(again).auth).toBe('google');
    expect(again).toContain(t.googleRevoke);
    // Without a password nothing would change, so the page must not say that it was saved.
    const blank = await post('/accounts/a', { ...formOf(again), auth: 'password' });
    expect(blank.status).toBe(422);
    expect(errorOf(await blank.text(), 'password')).toBe(t.errors.required.password);

    const back = await post('/accounts/a', {
      ...formOf(again),
      auth: 'password',
      password: APP_PASSWORD,
    });
    expect(back.headers.get('location')).toBe('/');
    expect(secretOf('a')).toEqual({ auth: 'password', value: APP_PASSWORD });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('a password account in password mode never goes to Google', async () => {
    const form = await open('/accounts/a');
    const saved = await post('/accounts/a', { ...form, name: 'Új név' });
    expect(saved.headers.get('location')).toBe('/');
    // The method only counts for Gmail.
    const other = { ...(await open('/accounts/a')), auth: 'google', password: APP_PASSWORD };
    expect((await post('/accounts/a', other)).headers.get('location')).toBe('/');
    expect(secretOf('a')).toEqual({ auth: 'password', value: APP_PASSWORD });
  });

  it('saves other fields of a Google account without a sign-in', async () => {
    makeGoogle();
    const form = await open('/accounts/a');
    const sent = { ...form, name: 'Új név', password: APP_PASSWORD, held: 'x' };
    const response = await post('/accounts/a', sent);
    expect(response.headers.get('location')).toBe('/');
    expect(account('a')).toMatchObject({ name: 'Új név', auth: 'google', test: { at: 0 } });
    expect(secretOf('a').value).toBe('SECRET-old-refresh');
    expect(test.tester.logins).toEqual([]);
    expect(test.records).toMatchObject([{ action: 'account_saved', fields: ['name'] }]);
  });

  it('asks for a sign-in when the connection of a Google account changes', async () => {
    makeGoogle();
    const form = await open('/accounts/a');
    const url = toGoogle(await post('/accounts/a', { ...form, address: 'other@example.org' }));
    expect(url.searchParams.get('login_hint')).toBe('other@example.org');
    expect(account('a')?.address).toBe(EMAIL);
    google.email = 'other@example.org';
    await land(url.searchParams.get('state') ?? '');
    expect(account('a')).toMatchObject({ address: 'other@example.org', auth: 'google' });
  });

  it.each(['the account page', 'the overview'])('signs in again from %s', async (from) => {
    makeGoogle();
    markSignedOut();
    let state;
    if (from === 'the overview') {
      expect(await page('/')).toMatch(/<form[^>]*action="\/accounts\/a\/sign-in"/);
      state = await start('/accounts/a/sign-in', {});
    } else {
      const html = await page('/accounts/a');
      expect(html).toContain('name="signin"');
      state = await start('/accounts/a', { ...formOf(html), signin: '1' });
    }
    const { html } = await land(state);
    expect(toast(html)).toBe(t.tSaved('a'));
    expect(account('a')).toMatchObject({ signInNeeded: false, limit: 'read', name: 'a' });
    expect(secretOf('a').value).toBe(REFRESH_TOKEN);
    expect(html).not.toContain(t.signInNeeded);
    expect(test.records).toEqual([
      { event: 'admin_change', action: 'google_signed_in', target: 'a', fields: ['password'] },
    ]);
  });

  it('keeps the stored filter, from the overview and from the form', async () => {
    const filter = storedRule(ruleFrom('x'));
    new ConfigStore(test.main.db).setAccountFilter('a', filter.json);
    makeGoogle();
    await comeBack(await start('/accounts/a/sign-in', {}));
    expect(secretOf('a').value).not.toBe('SECRET-old-refresh');
    expect(account('a')?.filter).toEqual(filter);
    await comeBack(await start('/accounts/a', { ...(await open('/accounts/a')), signin: '1' }));
    expect(account('a')?.filter).toEqual(filter);
  });

  it('the button of the overview only works for a Google account', async () => {
    const response = await post('/accounts/a/sign-in', {});
    expect(response.headers.get('location')).toBe('/accounts/a');
    expect((await post('/accounts/gone/sign-in', {})).status).toBe(404);
  });
});

describe('a Google sign-in that fails', () => {
  /** Starts from the page of account a, with an edit that must not get lost. */
  const startA = async (): Promise<string> =>
    start('/accounts/a', {
      ...(await open('/accounts/a')),
      kind: 'gmail',
      auth: 'google',
      name: 'Új név',
      password: APP_PASSWORD,
    });

  /** Expects the reason on the page of account a with the edit, once, and nothing saved. */
  async function expectDraft(
    { path, html }: { path: string; html: string },
    text: string,
    reason: string,
  ): Promise<void> {
    expect(path).toBe('/accounts/a');
    expect(problem(html)).toBe(text);
    expect(formOf(html)).toMatchObject({ name: 'Új név', auth: 'google', password: '' });
    expect(formOf(html)).not.toHaveProperty('held');
    expect(html).toContain('data-unsaved');
    // There is no saving without a working sign-in.
    expect(html).not.toContain('name="anyway"');
    expect(failures()).toEqual([failed('a', reason)]);
    expect(account('a')).toMatchObject({ name: 'a', auth: 'password' });
    const second = await page('/accounts/a');
    expect(problem(second)).toBe('');
    expect(formOf(second).name).toBe('a');
  }

  it('with another account', async () => {
    google.email = 'b@example.org';
    const result = await land(await startA());
    await expectDraft(result, t.googleOther('b@example.org', EMAIL), 'other_account');
    expect(test.tester.logins).toEqual([]);
    expect(JSON.stringify(test.records)).not.toContain('example.org');
  });

  it.each([
    ['scope_missing', 200, { scope: 'openid' }, t.googleScope],
    ['no_refresh_token', 200, { refresh_token: undefined }, t.googleNoLasting],
    ['invalid_grant', 400, { error: 'invalid_grant' }, t.googleFailed],
    ['unavailable', 503, {}, t.googleFailed],
    ['client', 401, { error: 'invalid_client' }, t.googleClient],
  ] as const)('with %s', async (reason, status, over, text) => {
    google = { ...google, status, over };
    await expectDraft(await land(await startA()), text, reason);
    expect(test.tester.logins).toEqual([]);
  });

  it('with Cancel on the page of Google', async () => {
    const result = await land(await startA(), { error: 'access_denied' });
    await expectDraft(result, t.googleDenied, 'denied');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('with a failed connection test', async () => {
    test.tester.answer = () => REJECTED;
    await expectDraft(await land(await startA()), t.googleFailed, 'test');
  });

  it.each([
    [
      'by the clock',
      () => {
        test.main.advance(SIGN_IN_MS);
      },
    ],
    ['by its own timer', () => vi.advanceTimersByTime(SIGN_IN_MS)],
  ])('after ten minutes, %s: the form is gone too', async (_, wait) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const state = await startA();
    wait();
    const { path, html } = await land(state);
    expect(path).toBe('/');
    expect(toast(html)).toBe(t.googleExpired);
    expect(failures()).toEqual([failed(null, 'state')]);
    expect(formOf(await page('/accounts/a')).name).toBe('a');
    expect(account('a')?.auth).toBe('password');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('has nothing unsaved after a plain "sign in again"', async () => {
    makeGoogle();
    const { path, html } = await land(await start('/accounts/a/sign-in', {}), { error: 'x' });
    expect(path).toBe('/accounts/a');
    expect(problem(html)).toBe(t.googleDenied);
    expect(html).not.toContain('data-unsaved');
    expect(html).toMatch(/id="s-connection"\s+open/);
  });

  it('just before ten minutes it still works', async () => {
    const state = await startA();
    test.main.advance(SIGN_IN_MS - 1);
    expect((await land(state)).path).toBe('/');
  });

  it('with a wrong state, which uses the pending one up', async () => {
    const state = await startA();
    await expectDraft(await land('x'), t.googleExpired, 'state');
    const { path, html } = await land(state);
    expect(path).toBe('/');
    expect(toast(html)).toBe(t.googleExpired);
    expect(failures()).toEqual([failed('a', 'state'), failed(null, 'state')]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('with a state that was used', async () => {
    const state = await startA();
    await land(state);
    expect(toast((await land(state)).html)).toBe(t.googleExpired);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(secretOf('a').auth).toBe('google');
  });

  it('with the state of another session', async () => {
    const state = await startA();
    const other = await test.signIn();
    const stranger = await post('/google/callback', { state, code: CODE }, { cookie: other });
    expect(stranger.headers.get('location')).toBe('/');
    expect(account('a')?.auth).toBe('password');
    // The other session cannot use up the one it does not own.
    expect((await land(state)).path).toBe('/');
    expect(account('a')?.auth).toBe('google');
  });

  it('without a session shows the sign-in page and why', async () => {
    const state = await startA();
    await post('/sign-out', {});
    for (const query of ['', `?code=${CODE}&state=${state}`]) {
      const response = await post(`/google/callback${query}`, { state, code: CODE });
      expect(response.status).toBe(422);
      const html = await response.text();
      expect(html).toContain('action="/sign-in"');
      expect(html).toContain(t.googleExpired);
      // Without the query; a GET of that address leads to the overview.
      expect(html).toContain('name="back" value="/google/callback"');
    }
    // No session, so nobody knows which account it was.
    expect(failures()).toEqual([failed(null, 'session'), failed(null, 'session')]);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(account('a')?.auth).toBe('password');
  });
});

describe('two tabs', () => {
  const startOf = async (key: string): Promise<string> =>
    start(`/accounts/${key}`, {
      ...(await open(`/accounts/${key}`)),
      kind: 'gmail',
      auth: 'google',
    });

  it('only the sign-in started last can be finished', async () => {
    await startOf('a');
    const second = await startOf('b');
    google.email = 'b@example.org';
    expect((await land(second)).path).toBe('/');
    expect([account('a')?.auth, account('b')?.auth]).toEqual(['password', 'google']);
  });

  it('the first one coming back saves nothing, neither to its own nor to the other account', async () => {
    const first = await startOf('a');
    await startOf('b');
    const { path, html } = await land(first);
    expect(path).toBe('/accounts/b');
    expect(problem(html)).toBe(t.googleExpired);
    expect(fetchFn).not.toHaveBeenCalled();
    expect([account('a')?.auth, account('b')?.auth]).toEqual(['password', 'password']);
  });

  it('a save leaves no older failure of its account behind', async () => {
    const first = await startOf('a');
    const exchange = pause(answer());
    fetchFn.mockImplementationOnce(exchange.run);
    const coming = comeBack(first);
    await exchange.started;
    const second = await startOf('a');
    google.email = 'b@example.org';
    fetchFn.mockImplementationOnce(() => Promise.resolve(answer()));
    // The second one fails while the first is still waiting, and then the first one saves.
    expect((await comeBack(second)).headers.get('location')).toBe('/accounts/a');
    exchange.finish();
    expect((await coming).headers.get('location')).toBe('/');
    expect(account('a')?.auth).toBe('google');
    const html = await page('/accounts/a');
    expect(problem(html)).toBe('');
    expect(html).not.toContain('data-unsaved');
  });

  it('the draft waits for the page of its own account', async () => {
    const response = await comeBack(await startOf('a'), { error: 'access_denied' });
    expect(response.headers.get('location')).toBe('/accounts/a');
    expect(problem(await page('/accounts/b'))).toBe('');
    expect(problem(await page('/accounts/new'))).toBe('');
    expect(problem(await page('/accounts/a'))).toBe(t.googleDenied);
  });
});

describe('changes while the owner is at Google', () => {
  it('an account deleted meanwhile is not created again', async () => {
    makeGoogle();
    const state = await start('/accounts/a/sign-in', {});
    test.main.registry.deleteAccount('a');
    const response = await comeBack(state);
    const location = response.headers.get('location') ?? '';
    expect((await request(location)).status).toBe(404);
    expect(failures()).toEqual([failed('a', 'stale')]);
    expect(test.main.registry.current().accounts.map(({ key }) => key)).toEqual(['b']);
  });

  it('an account changed meanwhile keeps that change', async () => {
    makeGoogle();
    const form = await open('/accounts/a');
    const state = await start('/accounts/a', { ...form, limit: 'send', signin: '1' });
    test.main.registry.setLimit('a', 'draft');
    const { html } = await land(state);
    expect(problem(html)).toBe(t.errors.stale.key);
    expect(failures()).toEqual([failed('a', 'stale')]);
    // The edits are dropped: saving them again would undo that change.
    expect(formOf(html)).toMatchObject({ limit: 'draft' });
    expect(html).not.toContain('data-unsaved');
    expect(secretOf('a').value).toBe('SECRET-old-refresh');
    expect(account('a')?.limit).toBe('draft');
  });

  it('a name taken meanwhile is refused, with the form kept', async () => {
    const state = await start('/accounts/new', NEW);
    const b = await open('/accounts/b');
    await post('/accounts/b', { ...b, name: 'SZEMÉLYES' });
    google.email = 'annateszt@gmail.com';
    const { path, html } = await land(state);
    expect(path).toBe('/accounts/new');
    expect(errorOf(html, 'name')).toBe(t.errors.taken.name);
    expect(formOf(html)).toMatchObject({ address: NEW.address, limit: 'draft', auth: 'google' });
    // A new account has no key yet.
    expect(failures()).toEqual([failed(null, 'stale')]);
    expect(byId('personal')).toBeUndefined();
  });

  it.each([
    ['a sign-out', 'the answer of Google'],
    ['a sign-out', 'the connection test'],
    ['the end of an idle session', 'the answer of Google'],
    ['the end of an idle session', 'the connection test'],
  ])('%s during %s saves nothing', async (end, during) => {
    makeGoogle();
    const state = await start('/accounts/a/sign-in', {});
    const exchange = pause(answer());
    const tested = pause<TestOutcome>({ result: 'ok' });
    const paused = during === 'the connection test' ? tested : exchange;
    if (paused === tested) test.tester.answer = tested.run;
    else fetchFn.mockImplementation(exchange.run);
    const coming = comeBack(state);
    await paused.started;
    if (end === 'a sign-out') await post('/sign-out', {});
    else test.main.advance(SESSION_IDLE_MS);
    paused.finish();
    expect((await coming).headers.get('location')).toBe('/sign-in');
    expect(failures()).toEqual([failed('a', 'session')]);
    expect(secretOf('a').value).toBe('SECRET-old-refresh');
    expect(test.tester.logins).toHaveLength(paused === tested ? 1 : 0);
  });
});

describe('the page Google leads back to', () => {
  const QUERY = `code=${CODE}&state=SECRET-state%22%3E%3Cb%3E&scope=openid`;
  const load = (query: string): Promise<Response> =>
    test.request(`/google/callback${query}`, { headers: { cookie: undefined } });

  it('needs no session, changes nothing, and sends the values on', async () => {
    makeGoogle();
    const state = await start('/accounts/a/sign-in', {});
    const before = test.main.registry.current();
    for (const query of [`?code=${CODE}&state=${state}`, `?${QUERY}`]) {
      const response = await load(query);
      expect(response.status).toBe(200);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    const html = await (await load(`?${QUERY}`)).text();
    expect(html).toMatch(/<form[^>]*method="post"[^>]*action="\/google\/callback"/);
    const fields = [...html.matchAll(/name="(\w+)" value="([^"]*)"/g)];
    expect(fields.map(([, name, value = '']) => [name, unescape(value)])).toEqual([
      ['code', CODE],
      ['state', 'SECRET-state"><b>'],
    ]);
    expect(html).toContain(t.googleContinue);
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('action="/language"');
    // One script of its own, and nothing inline.
    expect(html.match(/<script[^>]*>/g)).toEqual([
      '<script src="/google-callback.js" type="module">',
    ]);
    expect(html).not.toMatch(/<script[^>]*>\s*[^<\s]/);

    expect(test.main.registry.current()).toBe(before);
    expect(test.records).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();
    // The pending sign-in is still there.
    expect((await land(state)).path).toBe('/');
  });

  it('keeps the code out of the cache and of the Referer header', async () => {
    const response = await load(`?${QUERY}`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // Not no-referrer: a browser would send Origin: null with the form then.
    expect(response.headers.get('referrer-policy')).toBe('strict-origin');
    expect(formAction(response)).toBe("'self'");
  });

  it('sends an error on, and without any value leads to the overview', async () => {
    const html = await (await load('?error=access_denied&state=x')).text();
    expect(html).toContain('name="error" value="access_denied"');
    for (const query of ['', '?scope=openid']) {
      const response = await load(query);
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/');
    }
  });

  it('no other page repeats the code, whatever the address', async () => {
    for (const path of ['/google/callback/', '/google/callback/x']) {
      const response = await request(`${path}?${QUERY}`);
      expect(response.status).toBe(404);
      expect(unescape(await response.text())).not.toContain('SECRET');
    }
  });

  it('a POST from another origin is refused and uses nothing up', async () => {
    makeGoogle();
    const state = await start('/accounts/a/sign-in', {});
    for (const origin of [undefined, 'null', 'https://accounts.google.com']) {
      const response = await post(
        '/google/callback',
        { state, code: CODE },
        { headers: { origin } },
      );
      expect(response.status).toBe(403);
    }
    expect(fetchFn).not.toHaveBeenCalled();
    expect((await land(state)).path).toBe('/');
  });
});

describe('what the pages offer', () => {
  const GOOGLE = "'self' https://accounts.google.com";

  it('only a page with a Google button may send a form to Google', async () => {
    const actionOf = async (path: string): Promise<string> => formAction(await request(path));
    expect(await actionOf('/accounts/new')).toBe(GOOGLE);
    expect(await actionOf('/accounts/a')).toBe(GOOGLE);
    makeGoogle();
    for (const path of ['/', '/endpoints/new', '/accounts/gone', '/site.css']) {
      expect(await actionOf(path), path).toBe("'self'");
    }
    markSignedOut();
    expect(await actionOf('/')).toBe(GOOGLE);
  });

  it('says that the owner has to sign in again', async () => {
    makeGoogle();
    expect(await page('/')).not.toContain(t.signInNeeded);
    const fine = await page('/accounts/a');
    expect(fine).not.toContain(t.signInNeededText);
    expect(fine).toContain(t.signInAgain);
    markSignedOut();
    expect(await page('/')).toContain(t.signInNeeded);
    const html = await page('/accounts/a');
    expect(html).toContain(t.signInNeededText);
    expect(html).toMatch(/id="s-connection"\s+open/);
    // It would fail without asking anyone.
    expect(html).not.toContain('data-test');
  });

  it('does not blame the app password of a Google account', async () => {
    const row = makeGoogle();
    for (const [result, why] of [
      ['rejected', t.googleFailed],
      // The stored result does not say whether it was Google or a mail server.
      ['unreachable', t.googleNoAnswer],
    ] as const) {
      const stored = test.main.registry.current().mailAccounts.get('a');
      const at = test.main.now();
      const connection = stored?.connectionKey ?? '';
      expect(test.main.registry.setTest(row.key, connection, { result, at })).toBe(true);
      const html = await page('/accounts/a');
      expect(html).toContain(t.testBad(why, 'az imént'));
      expect(html).not.toContain(t.why.rejected);
    }
  });

  it('says at deletion where the access can be taken back', async () => {
    expect(await page('/accounts/a')).not.toContain(t.googleRevoke);
    makeGoogle();
    const html = await page('/accounts/a');
    const dialog = /<dialog id="del"[\s\S]*?<\/dialog>/.exec(html)?.[0] ?? '';
    expect(dialog).toContain(t.googleRevoke);
    expect(dialog).toContain('href="https://myaccount.google.com/connections"');
  });

  it('Enter in a field saves, although the sign-in button comes first', async () => {
    makeGoogle();
    const editor = /<form[^>]*id="editor"[\s\S]*?<\/form>/.exec(await page('/accounts/a'))?.[0];
    expect(/<button[^>]*>/.exec(editor ?? '')?.[0]).not.toContain('name=');
  });
});

describe('without the Google client', () => {
  beforeEach(async () => {
    test.main.db.close();
    test = createAdminTest();
    cookie = await test.signIn();
    test.records.length = 0;
  });

  it('a page has no choice of method and may not send a form to Google', async () => {
    for (const path of ['/accounts/new', '/accounts/a']) {
      const response = await request(path);
      expect(formAction(response)).toBe("'self'");
      const html = await response.text();
      expect(html).not.toContain('name="auth"');
      expect(html).not.toContain(t.authGoogle);
      expect(html).not.toContain(t.googleGo);
      expect(html).not.toContain(t.googleNotSet);
    }
    // A form that asks for it is an ordinary save.
    const response = await post('/accounts/new', NEW);
    expect(response.status).toBe(422);
    expect(errorOf(await response.text(), 'password')).toBe(t.errors.required.password);
  });

  it('a Google account says so, and its other fields can be saved', async () => {
    makeGoogle();
    markSignedOut();
    const response = await request('/accounts/a');
    expect(formAction(response)).toBe("'self'");
    const html = await response.text();
    expect(html).toContain(t.googleNotSet);
    expect(html).not.toContain(t.signInAgain);
    expect(html).not.toContain('type="radio" name="auth"');
    const saved = await post('/accounts/a', { ...formOf(html), name: 'Új név' });
    expect(saved.headers.get('location')).toBe('/');
    expect(account('a')).toMatchObject({ name: 'Új név', auth: 'google', signInNeeded: true });

    const overview = await request('/');
    expect(formAction(overview)).toBe("'self'");
    const text = await overview.text();
    expect(text).toContain(t.signInNeeded);
    expect(text).not.toContain('/sign-in"');
    const again = await post('/accounts/a/sign-in', {});
    expect(again.headers.get('location')).toBe('/accounts/a');

    const back = { ...(await open('/accounts/a')), password: APP_PASSWORD };
    expect((await post('/accounts/a', back)).headers.get('location')).toBe('/');
    expect(secretOf('a')).toEqual({ auth: 'password', value: APP_PASSWORD });
  });

  it('the test button of a Google account names the reason', async () => {
    makeGoogle();
    await post('/accounts/a/test', {});
    expect(toast(await page('/'))).toBe(t.tTestBad('a', t.googleNotSet));
  });
});

describe('the test button of a Google account', () => {
  it.each([
    ['client', 401, 'invalid_client', t.googleClient],
    ['another failure', 503, '', t.googleFailed],
  ])('tells %s', async (_, status, error, text) => {
    makeGoogle();
    google = { ...google, status, over: { error } };
    await post('/accounts/a/test', {});
    expect(toast(await page('/'))).toBe(t.tTestBad('a', text));
    // So the check after each test sees the log of GoogleTokens as well.
    expect(test.googleRecords).toMatchObject([{ event: 'google_token_failed' }]);
  });
});
