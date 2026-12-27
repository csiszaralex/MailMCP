import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionOf } from '../../src/admin/account-form.js';
import { HOLD_MS } from '../../src/admin/held-password.js';
import { texts } from '../../src/admin/texts/index.js';
import {
  accountRevision,
  CONNECTION_FIELDS,
  normalizeAccount,
  type AccountInput,
} from '../../src/config/registry.js';
import { GoogleError, type GoogleOAuth } from '../../src/google/oauth.js';
import type { TestOutcome } from '../../src/mail/connection-test.js';
import { ConfigStore, type AccountRow } from '../../src/store/config-store.js';
import { createAdminTest, formOf, unescape, type AdminTest } from './admin-fixture.js';
import { CLAUDE_CODE_ID, PUBLIC_URL } from './auth-fixture.js';
import { BROKEN_JSON, storedFilter } from './config-row-fixture.js';

/** What the two accounts of the fixture have. */
const SAVED = 'invented password';
const TYPED = 'typed <&"\' app password';
const OTHER = 'another typed password';
const REJECTED: TestOutcome = { result: 'rejected', server: 'imap' };
const t = texts.hu;

type Form = Record<string, string>;

let test: AdminTest;
let cookie: string;

beforeEach(async () => {
  test = createAdminTest();
  cookie = await test.signIn();
  test.records.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  test.main.db.close();
});

const account = (key: string): AccountRow | undefined =>
  test.main.registry.current().accounts.find((row) => row.key === key);
const byId = (id: string): AccountRow | undefined =>
  test.main.registry.current().accounts.find((row) => row.id === id);
function passwordOf(key: string): string {
  const stored = test.main.registry.current().mailAccounts.get(key);
  if (stored === undefined) throw new Error('no such account');
  return test.main.registry.secretFor(stored).value;
}

async function open(path: string): Promise<Form> {
  const response = await test.request(path, { cookie });
  expect(response.status).toBe(200);
  return formOf(await response.text());
}

const post = (path: string, form: Form): Promise<Response> => test.post(path, form, cookie);

/** Expects a refused save and gives its page. */
async function refused(path: string, form: Form): Promise<string> {
  const response = await post(path, form);
  expect(response.status).toBe(422);
  return response.text();
}

async function saved(path: string, form: Form): Promise<void> {
  const response = await post(path, form);
  expect(response.status, await response.text()).toBe(303);
  expect(response.headers.get('location')).toBe('/');
}

async function overview(): Promise<string> {
  return (await test.request('/', { cookie })).text();
}

const toast = (page: string): string =>
  unescape(/<div class="toasts"[^>]*>[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(page)?.[1] ?? '');
const problem = (page: string): string =>
  unescape(/<div class="problem"[\s\S]*?<\/b>([\s\S]*?)<\/p>/.exec(page)?.[1] ?? '').trim();
const errorOf = (page: string, field: string): string | undefined => {
  const text = new RegExp(`id="${field}-error">[\\s\\S]*?<span>([\\s\\S]*?)</span>`).exec(
    page,
  )?.[1];
  return text === undefined ? undefined : unescape(text);
};

/** Another form of the same browser, saved or refused with a password of its own. */
async function saveB(): Promise<void> {
  await saved('/accounts/b', await open('/accounts/b'));
}
async function holdForB(): Promise<void> {
  await refused('/accounts/b', { ...(await open('/accounts/b')), name: '', password: OTHER });
}

const NEW: Form = {
  name: 'Bohém',
  id: 'bohem',
  purpose: 'Vendégek',
  signature: 'Üdv,\r\nBohém',
  kind: 'server',
  address: 'hello@bohem.example',
  user: '',
  imapHost: 'imap.bohem.example',
  imapPort: '993',
  smtpHost: 'smtp.bohem.example',
  smtpPort: '587',
  limit: 'read',
  ask: 'on',
  password: TYPED,
};

/** One other value per connection field, by form field. */
const CHANGED: Record<(typeof CONNECTION_FIELDS)[number], Form> = {
  address: { address: 'other@example.org' },
  provider: { kind: 'gmail' },
  username: { user: 'other' },
  imapHost: { imapHost: 'imap.example.com' },
  imapPort: { imapPort: '1993' },
  smtpHost: { smtpHost: 'smtp.example.com' },
  smtpPort: { smtpPort: '587' },
};

/** Stops the connection test until the returned function is called. */
function pauseTest(outcome: TestOutcome = { result: 'ok' }): {
  started: Promise<void>;
  finish: () => void;
} {
  let start: () => void = () => undefined;
  let finish: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const result = new Promise<TestOutcome>((resolve) => {
    finish = () => {
      resolve(outcome);
    };
  });
  test.tester.answer = () => {
    start();
    return result;
  };
  return { started, finish };
}

describe('adding an account', () => {
  it('offers Gmail, limit Read and asking on', async () => {
    const form = await open('/accounts/new');
    expect(form).toMatchObject({ kind: 'gmail', limit: 'read', ask: 'on', password: '' });
    expect(form).not.toHaveProperty('revision');
  });

  it('adds an account with limit Read and asking on, tested with the typed password', async () => {
    const form = await open('/accounts/new');
    await saved('/accounts/new', {
      ...form,
      name: ' Személyes ',
      id: 'personal',
      address: ' me@example.com ',
      // Hidden for Gmail, so they must not count.
      user: 'left over',
      imapHost: 'left.over.example',
      password: TYPED,
    });

    const added = byId('personal');
    expect(added).toMatchObject({
      name: 'Személyes',
      address: 'me@example.com',
      username: 'me@example.com',
      provider: 'gmail',
      limit: 'read',
      askBeforeSend: true,
      test: { result: 'ok', at: test.main.now() },
    });
    expect(passwordOf(added?.key ?? '')).toBe(TYPED);
    // Tested with what was saved, not with what was typed.
    expect(test.tester.logins).toHaveLength(1);
    expect(test.tester.logins[0]).toMatchObject({
      password: TYPED,
      account: {
        username: 'me@example.com',
        imap: { host: 'imap.gmail.com', port: 993 },
        smtp: { host: 'smtp.gmail.com', port: 465 },
      },
    });
    const page = await overview();
    expect(toast(page)).toBe(t.tAdded('Személyes'));
    expect(page).toContain('class="toast ok"');
    expect(page).toMatch(
      new RegExp(`class="cell changed"\\s+popovertarget="limit-${added?.key ?? ''}"`),
    );
  });

  it('asks for a password and tests nothing without one', async () => {
    const page = await refused('/accounts/new', { ...NEW, password: '' });
    expect(errorOf(page, 'password')).toBe(t.errors.required.password);
    expect(formOf(page)).toMatchObject({ ...NEW, password: '' });
    expect(test.tester.logins).toEqual([]);
  });

  it.each(['', '0', '65536', '99x', '1e3', '0x3e1', '-1', '993.0'])(
    'refuses the port "%s"',
    async (port) => {
      const page = await refused('/accounts/new', { ...NEW, imapPort: port });
      expect(errorOf(page, 'imapPort')).toBe(t.errors.invalid.imapPort);
      expect(errorOf(page, 'smtpPort')).toBeUndefined();
      expect(formOf(page).imapPort).toBe(port);
      expect(test.tester.logins).toEqual([]);
    },
  );

  it('names every field that is wrong and keeps what was typed', async () => {
    const wrong = {
      ...NEW,
      name: '',
      id: 'Nem jó',
      purpose: 'x'.repeat(201),
      address: 'x',
      user: 'a\tb',
      imapHost: 'a b',
      smtpHost: '',
      smtpPort: 'x',
      limit: 'none',
    };
    const page = await refused('/accounts/new', wrong);
    const invalid = t.errors.invalid;
    for (const [field, text] of Object.entries({
      name: invalid.name,
      id: invalid.id,
      purpose: invalid.description,
      address: invalid.address,
      user: invalid.username,
      imapHost: invalid.imapHost,
      smtpHost: invalid.smtpHost,
      smtpPort: invalid.smtpPort,
      limit: invalid.limit,
    })) {
      expect(errorOf(page, field), field).toBe(text);
    }
    expect(formOf(page)).toMatchObject({ name: '', id: 'Nem jó', address: 'x', smtpPort: 'x' });
    expect(byId('bohem')).toBeUndefined();
  });

  it('two saves of one form at the same time add one account', async () => {
    const { started, finish } = pauseTest();
    const both = [post('/accounts/new', NEW), post('/accounts/new', NEW)];
    await started;
    finish();
    const statuses = (await Promise.all(both)).map(({ status }) => status);
    expect(statuses).toEqual([303, 422]);
    expect(test.main.registry.current().accounts).toHaveLength(3);
  });
});

describe('passwords', () => {
  it('no response ever contains a password, typed, held or saved', async () => {
    const pages: string[] = [];
    const get = async (path: string): Promise<void> => {
      pages.push(await (await test.request(path, { cookie })).text());
    };
    const send = async (path: string, form: Form): Promise<string> => {
      const response = await post(path, form);
      const page = await response.text();
      pages.push(page, JSON.stringify([...response.headers]));
      return page;
    };
    const a = { ...(await open('/accounts/a')), password: TYPED };

    test.tester.answer = () => REJECTED;
    const failed = await send('/accounts/new', NEW);
    await send('/accounts/new', { ...formOf(failed), name: '' });
    await send('/accounts/a', { ...a, name: '' });
    await send('/accounts/a', a);
    await send('/accounts/a', { ...a, revision: 'x' });
    await send('/accounts/new', { ...NEW, anyway: '1' });
    await send('/accounts/a/test', {});
    await send('/accounts/b', { ...a, address: 'x' });
    await send('/accounts/gone', a);
    for (const path of ['/', '/accounts/new', '/accounts/a', '/accounts/b', '/x']) await get(path);

    // Two passwords of another length give the same page, except for the random id.
    const strip = (page: string): string => page.replace(/name="held" value="[^"]*"/g, '');
    const long = await send('/accounts/a', { ...a, name: '' });
    const short = await send('/accounts/a', { ...a, name: '', password: 'x' });
    expect(strip(short)).toBe(strip(long));

    const everything = unescape([...pages, JSON.stringify(test.records)].join('\n'));
    expect(everything).toContain(t.pwPending);
    for (const password of [TYPED, SAVED]) {
      expect(everything).not.toContain(password);
      expect(everything).not.toContain(encodeURIComponent(password));
      expect(everything).not.toContain(Buffer.from(password).toString('base64'));
    }
    const inputs = pages.flatMap((page) => page.match(/<input[^>]*type="password"[^>]*>/g) ?? []);
    expect(inputs.length).toBeGreaterThan(5);
    for (const input of inputs) expect(input).not.toMatch(/value|maxlength|size/);
  });

  it('an empty password keeps the saved one', async () => {
    const form = await open('/accounts/a');
    await saved('/accounts/a', { ...form, name: 'Új név', limit: 'draft' });
    expect(account('a')).toMatchObject({ name: 'Új név', limit: 'draft', test: null });
    expect(passwordOf('a')).toBe(SAVED);
    expect(test.tester.logins).toEqual([]);
    const page = await overview();
    expect(toast(page)).toBe(`${t.tSaved('Új név')} ${t.tLimitNow('Piszkozat')}`);
    expect(page).toMatch(/class="cell changed"\s+popovertarget="limit-a"/);
  });

  it.each(CONNECTION_FIELDS)('changing %s without a password is refused', async (field) => {
    const before = account('a');
    const form = await open('/accounts/a');
    const page = await refused('/accounts/a', { ...form, ...CHANGED[field] });
    expect(errorOf(page, 'password')).toBe(t.errors.password_again.password);
    expect(formOf(page)).toMatchObject(CHANGED[field]);
    expect(account('a')).toBe(before);
    expect(test.tester.logins).toEqual([]);
  });

  it.each(CONNECTION_FIELDS)(
    'changing %s with the password tests the new connection',
    async (field) => {
      const form = await open('/accounts/a');
      await saved('/accounts/a', { ...form, ...CHANGED[field], password: TYPED });
      const { imap, smtp, username } = test.tester.logins[0]?.account ?? {};
      expect(account('a')).toMatchObject({ imap, smtp, username, test: { result: 'ok' } });
      expect(passwordOf('a')).toBe(TYPED);
    },
  );

  it('a failed test saves nothing; "Save anyway" saves it as not connected without another login', async () => {
    test.tester.answer = () => ({ result: 'unreachable', server: 'smtp' });
    const page = await refused('/accounts/new', NEW);
    expect(problem(page)).toBe(t.why.unreachable('smtp.bohem.example'));
    expect(page).toContain('name="anyway"');
    expect(page).toContain(t.pwPending);
    expect(byId('bohem')).toBeUndefined();
    const testedAt = test.main.now();

    test.main.advance(HOLD_MS - 1);
    const form = formOf(page);
    expect(form.password).toBe('');
    await saved('/accounts/new', { ...form, anyway: '1' });

    expect(test.tester.logins).toHaveLength(1);
    const added = byId('bohem');
    expect(added?.test).toEqual({ result: 'unreachable', at: testedAt });
    expect(passwordOf(added?.key ?? '')).toBe(TYPED);
    const after = await overview();
    expect(toast(after)).toBe(t.tAnyway('Bohém'));
    expect(after).toContain(t.notConnected);
    // Later only the group is known.
    const later = await (await test.request(`/accounts/${added?.key ?? ''}`, { cookie })).text();
    expect(later).toContain(t.why.unreachable(null));
  });

  it('a plain save after a failed test tests the held password again', async () => {
    test.tester.answer = () => REJECTED;
    const page = await refused('/accounts/new', NEW);
    expect(problem(page)).toBe(t.why.rejected);
    test.tester.answer = () => ({ result: 'ok' });
    await saved('/accounts/new', formOf(page));
    expect(test.tester.logins.map(({ password }) => password)).toEqual([TYPED, TYPED]);
    expect(byId('bohem')?.test?.result).toBe('ok');
  });

  it('a reached limit of tests is told, and saved anyway as rejected', async () => {
    test.tester.answer = () => ({ result: 'limited' });
    const page = await refused('/accounts/new', NEW);
    expect(problem(page)).toBe(t.why.limited);
    await saved('/accounts/new', { ...formOf(page), anyway: '1' });
    expect(byId('bohem')?.test?.result).toBe('rejected');
  });

  it('keeps the typed password after a field error, and tests it at the next save', async () => {
    const page = await refused('/accounts/new', { ...NEW, name: 'A' });
    expect(errorOf(page, 'name')).toBe(t.errors.taken.name);
    expect(page).toContain(t.pwPending);
    expect(page).not.toContain('name="anyway"');
    expect(test.tester.logins).toEqual([]);

    await saved('/accounts/new', { ...formOf(page), name: 'Bohém' });
    expect(test.tester.logins).toHaveLength(1);
    expect(passwordOf(byId('bohem')?.key ?? '')).toBe(TYPED);
  });

  it.each(CONNECTION_FIELDS)('a held password is not used after a change of %s', async (field) => {
    test.tester.answer = () => REJECTED;
    const form = { ...(await open('/accounts/a')), password: TYPED };
    const page = await refused('/accounts/a', form);
    const changed = { ...formOf(page), ...CHANGED[field], anyway: '1' };
    const second = await refused('/accounts/a', changed);
    expect(errorOf(second, 'password')).toBe(t.errors.password_again.password);
    expect(second).not.toContain(t.pwPending);
    // Gone for the old connection too.
    const third = await refused('/accounts/a', formOf(page));
    expect(errorOf(third, 'password')).toBe(t.pwForgotten);
    expect(test.tester.logins).toHaveLength(1);
  });

  it('binds a held password to every connection field', () => {
    const input: AccountInput = {
      id: 'a',
      name: 'a',
      address: 'a@example.org',
      username: '',
      provider: 'imap',
      imap: { host: 'h', port: 1 },
      smtp: { host: 'i', port: 2 },
      description: undefined,
      signature: undefined,
      limit: 'read',
      askBeforeSend: true,
      filter: 'keep',
    };
    const of = (change: Partial<AccountInput>): string =>
      connectionOf(normalizeAccount({ ...input, ...change }));
    const all = [
      of({}),
      of({ address: 'b@example.org', username: 'a@example.org' }),
      of({ provider: 'gmail' }),
      of({ username: 'b' }),
      of({ imap: { host: 'x', port: 1 } }),
      of({ imap: { host: 'h', port: 3 } }),
      of({ smtp: { host: 'x', port: 2 } }),
      of({ smtp: { host: 'i', port: 3 } }),
    ];
    expect(all).toHaveLength(CONNECTION_FIELDS.length + 1);
    expect(new Set(all).size).toBe(all.length);
    expect(of({ username: 'a@example.org', name: 'other', imap: { host: ' h ', port: 1 } })).toBe(
      of({}),
    );
  });

  it('a held password is not used for another account or session, or after 5 minutes', async () => {
    test.tester.answer = () => REJECTED;
    const b = await open('/accounts/b');
    const page = formOf(
      await refused('/accounts/a', { ...(await open('/accounts/a')), password: TYPED }),
    );

    // Another session cannot use it, and does not take it away either.
    const other = await test.signIn();
    const stranger = await test.post('/accounts/a', page, other);
    expect(stranger.status).toBe(422);
    expect(errorOf(await stranger.text(), 'password')).toBe(t.pwForgotten);

    // 5 minutes of the clock, not of the timer.
    test.main.advance(HOLD_MS);
    const late = await refused('/accounts/a', { ...page, anyway: '1' });
    expect(errorOf(late, 'password')).toBe(t.pwForgotten);
    // This page says that a blank password keeps the saved one, and then it does.
    await saved('/accounts/a', formOf(late));
    expect(passwordOf('a')).toBe(SAVED);

    const again = formOf(
      await refused('/accounts/a', { ...(await open('/accounts/a')), password: TYPED }),
    );
    const foreign = await refused('/accounts/b', { ...b, held: again.held ?? '' });
    expect(errorOf(foreign, 'password')).toBe(t.pwForgotten);
    expect(
      errorOf(await refused('/accounts/new', { ...NEW, password: '', held: 'x' }), 'password'),
    ).toBe(t.pwForgottenNew);
    expect(passwordOf('b')).toBe(SAVED);
    expect(test.tester.logins).toHaveLength(2);
  });

  it.each([
    ['runs out', () => vi.advanceTimersByTime(HOLD_MS)],
    ['is dropped by another save', () => saveB()],
    ['is replaced from another form', () => holdForB()],
  ])('a held password that %s during its test is not said to be remembered', async (_, lose) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const a = await open('/accounts/a');
    const moved = { ...a, imapHost: 'imap.example.com' };
    for (const [path, form, text] of [
      ['/accounts/a', a, t.pwForgotten],
      // A blank field is no way out where the saved password does not count.
      ['/accounts/a', moved, t.errors.password_again.password],
      ['/accounts/new', NEW, t.pwForgottenNew],
    ] as const) {
      test.tester.answer = () => REJECTED;
      const page = formOf(await refused(path, { ...form, password: TYPED }));
      expect(page.held).toBeDefined();
      const { started, finish } = pauseTest(REJECTED);
      const saving = post(path, page);
      await started;
      await lose();
      finish();
      const response = await saving;
      expect(response.status).toBe(422);
      const again = await response.text();
      expect(errorOf(again, 'password')).toBe(text);
      expect(again).not.toContain(t.pwPending);
      expect(again).not.toContain('name="held"');
      // It would save without the password that failed.
      expect(again).not.toContain('name="anyway"');
    }
    expect(passwordOf('a')).toBe(SAVED);
  });

  it('forgets a held password when an account is deleted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await refused('/accounts/a', { ...(await open('/accounts/a')), name: '', password: TYPED });
    expect(vi.getTimerCount()).toBe(1);
    await saved('/accounts/a/delete', {});
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not show the test of the saved password while a typed one waits', async () => {
    await post('/accounts/a/test', {});
    test.tester.answer = () => REJECTED;
    const fresh = await (await test.request('/accounts/a', { cookie })).text();
    const pending = await refused('/accounts/a', { ...formOf(fresh), password: TYPED });
    const hidden = (page: string): (boolean | undefined)[] => {
      const tags = page.match(/<[^>]*class="(tested|stale)[^>]*>/g) ?? [];
      const button = /<button[^>]*data-test[^>]*>/.exec(page)?.[0] ?? '';
      return [...tags.map((tag) => tag.includes(' hidden')), button.includes(' disabled')];
    };
    // Tested and stale in the section, the same beside the form, then the button.
    expect(hidden(fresh)).toEqual([false, true, false, true, false]);
    expect(hidden(pending)).toEqual([true, false, true, false, true]);
  });

  it('a fresh form with an empty password keeps the saved password, not the held one', async () => {
    test.tester.answer = () => REJECTED;
    await refused('/accounts/a', { ...(await open('/accounts/a')), password: TYPED });
    const fresh = await open('/accounts/a');
    expect(fresh).not.toHaveProperty('held');
    await saved('/accounts/a', { ...fresh, name: 'Új név' });
    expect(passwordOf('a')).toBe(SAVED);
    expect(test.tester.logins).toHaveLength(1);
  });

  it('a newly typed password counts, not the held one', async () => {
    test.tester.answer = () => REJECTED;
    const page = await refused('/accounts/new', NEW);
    test.tester.answer = () => ({ result: 'ok' });
    await saved('/accounts/new', { ...formOf(page), password: OTHER, anyway: '1' });
    expect(passwordOf(byId('bohem')?.key ?? '')).toBe(OTHER);
    expect(byId('bohem')?.test?.result).toBe('ok');
  });

  it('"Save anyway" with a newly typed password tests that one once and saves it', async () => {
    test.tester.answer = () => REJECTED;
    const page = await refused('/accounts/new', NEW);
    await saved('/accounts/new', { ...formOf(page), password: OTHER, anyway: '1' });
    expect(test.tester.logins.map(({ password }) => password)).toEqual([TYPED, OTHER]);
    expect(passwordOf(byId('bohem')?.key ?? '')).toBe(OTHER);
    expect(byId('bohem')?.test?.result).toBe('rejected');
  });

  it('forgets a held password at a save and at sign-out', async () => {
    // The timers of the slot are the only ones here.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const held = async (): Promise<Form> =>
      formOf(await refused('/accounts/new', { ...NEW, name: '' }));
    const page = await held();
    expect(vi.getTimerCount()).toBe(1);
    await saved('/accounts/new', { ...page, name: 'Bohém' });
    expect(vi.getTimerCount()).toBe(0);
    await held();
    expect(vi.getTimerCount()).toBe(1);
    await post('/sign-out', {});
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a sign-out during the test saves nothing and holds nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const outcome of [{ result: 'ok' }, REJECTED] as const) {
      const { started, finish } = pauseTest(outcome);
      const saving = post('/accounts/new', NEW);
      await started;
      await post('/sign-out', {});
      finish();
      const response = await saving;
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/sign-in');
      expect(byId('bohem')).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      cookie = await test.signIn();
    }
  });
});

describe('changes during a save', () => {
  it('an account deleted during the test is not created again', async () => {
    const { started, finish } = pauseTest();
    const saving = post('/accounts/a', { ...(await open('/accounts/a')), password: TYPED });
    await started;
    test.main.registry.deleteAccount('a');
    finish();
    const response = await saving;
    expect(response.status).toBe(404);
    expect(await response.text()).toContain(t.missingTitle);
    expect(test.main.registry.current().accounts.map(({ key }) => key)).toEqual(['b']);
  });

  it('a name taken during the test is refused', async () => {
    const { started, finish } = pauseTest();
    const saving = post('/accounts/new', NEW);
    await started;
    await saved('/accounts/b', { ...(await open('/accounts/b')), name: 'BOHÉM' });
    finish();
    const response = await saving;
    expect(response.status).toBe(422);
    const page = await response.text();
    expect(errorOf(page, 'name')).toBe(t.errors.taken.name);
    expect(page).toContain(t.pwPending);
    expect(byId('bohem')).toBeUndefined();
    // Another name is enough, without typing the password again.
    test.tester.answer = () => ({ result: 'ok' });
    await saved('/accounts/new', { ...formOf(page), name: 'Másik' });
    expect(passwordOf(byId('bohem')?.key ?? '')).toBe(TYPED);
  });

  it.each([
    ['changed', (revision: string) => ({ revision })],
    ['missing', () => ({})],
    ['malformed', () => ({ revision: '<x>' })],
  ])('shows what is stored now when the revision is %s', async (_, sentRevision) => {
    const { revision = '', ...form } = await open('/accounts/a');
    test.main.registry.setLimit('a', 'draft');
    const sent = { ...form, name: 'Új név', limit: 'send', password: TYPED };
    const page = await refused('/accounts/a', {
      ...sent,
      ...sentRevision(revision),
    });

    expect(problem(page)).toBe(t.errors.stale.key);
    const row = account('a');
    if (row === undefined) throw new Error('no such account');
    const now = formOf(page);
    expect(now).toMatchObject({ name: 'a', limit: 'draft', revision: accountRevision(row) });
    // Neither the edits nor the password wait for a second click.
    expect(now).not.toHaveProperty('held');
    expect(page).not.toContain('data-unsaved');
    expect(row.limit).toBe('draft');
    expect(test.tester.logins).toEqual([]);
    await saved('/accounts/a', now);
    expect(account('a')).toMatchObject({ name: 'a', limit: 'draft' });
  });

  it.each([{ result: 'ok' }, REJECTED] as const)(
    'a limit lowered during a test ($result) is not undone',
    async (outcome) => {
      const { started, finish } = pauseTest(outcome);
      const form = await open('/accounts/a');
      const saving = post('/accounts/a', { ...form, limit: 'send', password: TYPED });
      await started;
      test.main.registry.setLimit('a', 'draft');
      finish();
      const page = await (await saving).text();
      expect(problem(page)).toBe(t.errors.stale.key);
      expect(formOf(page)).toMatchObject({ limit: 'draft' });
      expect(formOf(page)).not.toHaveProperty('held');
      expect(account('a')?.limit).toBe('draft');
      expect(passwordOf('a')).toBe(SAVED);
    },
  );

  it('a limit lowered after a failed test is not undone by "Save anyway"', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    test.tester.answer = () => REJECTED;
    const form = await open('/accounts/a');
    const page = await refused('/accounts/a', { ...form, limit: 'send', password: TYPED });
    test.main.registry.setLimit('a', 'draft');
    const second = await refused('/accounts/a', { ...formOf(page), anyway: '1' });
    expect(problem(second)).toBe(t.errors.stale.key);
    expect(account('a')?.limit).toBe('draft');
    // The password is forgotten too, not only its id.
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the test button', () => {
  it('tries the saved password and stores the result', async () => {
    const response = await post('/accounts/a/test', {});
    expect(response.headers.get('location')).toBe('/accounts/a');
    expect(test.tester.logins).toMatchObject([{ account: { key: 'a' }, password: SAVED }]);
    expect(account('a')?.test).toEqual({ result: 'ok', at: test.main.now() });
    const page = await (await test.request('/accounts/a', { cookie })).text();
    expect(toast(page)).toBe(t.tTestOk('a'));
    expect(page).toContain(t.testOk('az imént'));

    test.tester.answer = () => ({ result: 'unreachable', server: 'imap' });
    await post('/accounts/a/test', {});
    const failed = await (await test.request('/accounts/a', { cookie })).text();
    expect(toast(failed)).toBe(t.tTestBad('a', t.why.unreachable('mail.example.org')));
    expect(account('a')?.test?.result).toBe('unreachable');
  });

  describe('of a Google account', () => {
    const REFRESH_TOKEN = 'SECRET-refresh';
    let refresh: ReturnType<typeof vi.fn<GoogleOAuth['refresh']>>;

    beforeEach(async () => {
      test.main.db.close();
      refresh = vi.fn<GoogleOAuth['refresh']>();
      const oauth = { refresh, authorizationUrl: vi.fn(), exchange: vi.fn() };
      test = createAdminTest(undefined, false, { oauth });
      cookie = await test.signIn();
      const row = account('a');
      if (row === undefined) throw new Error('no such account');
      const secret = { auth: 'google', value: REFRESH_TOKEN } as const;
      const input = { ...row, provider: 'gmail', filter: 'keep' } as const;
      expect(test.main.registry.saveAccount('a', input, secret, null, undefined).ok).toBe(true);
    });

    it('tries an access token, never the stored refresh token', async () => {
      const expiresAt = test.main.now() + 3_600_000;
      refresh.mockResolvedValue({ accessToken: 'SECRET-access', expiresAt });
      await post('/accounts/a/test', {});
      expect(refresh.mock.calls).toEqual([[REFRESH_TOKEN]]);
      expect(test.tester.logins).toMatchObject([
        { account: { key: 'a' }, accessToken: 'SECRET-access' },
      ]);
      expect(JSON.stringify(test.tester.logins)).not.toContain(REFRESH_TOKEN);
      expect(account('a')?.test?.result).toBe('ok');
    });

    it('writes no result when the owner has to sign in again', async () => {
      refresh.mockRejectedValue(new GoogleError('invalid_grant'));
      const response = await post('/accounts/a/test', {});
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/accounts/a');
      expect(test.tester.logins).toEqual([]);
      expect(account('a')).toMatchObject({ signInNeeded: true, test: null });
      // No message either.
      expect(await overview()).toContain('<div class="toasts" role="status"></div>');
    });

    it('stores that nothing answers when Google gives no token', async () => {
      refresh.mockRejectedValue(new GoogleError('unavailable'));
      await post('/accounts/a/test', {});
      expect(account('a')).toMatchObject({ signInNeeded: false, test: { result: 'unreachable' } });
      expect(toast(await overview())).toBe(t.tTestBad('a', t.googleFailed));
    });
  });

  it('a test that was not allowed to log in leaves the stored result', async () => {
    await post('/accounts/a/test', {});
    test.tester.answer = () => ({ result: 'limited' });
    await post('/accounts/a/test', {});
    expect(account('a')?.test?.result).toBe('ok');
    expect(toast(await overview())).toBe(t.tTestBad('a', t.why.limited));
  });

  it('the test button writes no result for a connection that changed meanwhile', async () => {
    const form = await open('/accounts/a');
    const { started, finish } = pauseTest(REJECTED);
    const testing = post('/accounts/a/test', {});
    await started;
    test.tester.answer = () => ({ result: 'ok' });
    await saved('/accounts/a', { ...form, password: TYPED });
    finish();
    await testing;
    expect(account('a')?.test?.result).toBe('ok');
    expect(toast(await overview())).toBe(t.tTestMoved('a'));
  });

  it('finds the account deleted or the owner signed out', async () => {
    const first = pauseTest();
    const testing = post('/accounts/a/test', {});
    await first.started;
    test.main.registry.deleteAccount('a');
    first.finish();
    expect((await testing).status).toBe(404);

    const second = pauseTest();
    const other = post('/accounts/b/test', {});
    await second.started;
    await post('/sign-out', {});
    second.finish();
    expect((await other).headers.get('location')).toBe('/sign-in');
    expect(account('b')?.test).toBeNull();
  });
});

describe('the account page', () => {
  it.each([
    ['GET', '/accounts/gone'],
    ['POST', '/accounts/gone'],
    ['POST', '/accounts/gone/test'],
    ['POST', '/accounts/gone/delete'],
  ])('%s %s is a missing page', async (method, path) => {
    const response = await test.request(path, { method, cookie });
    expect(response.status).toBe(404);
    expect(await response.text()).toContain(t.missingTitle);
  });

  it('escapes what the owner typed', async () => {
    const evil = '"><script>alert(1)</script>';
    await saved('/accounts/new', {
      ...NEW,
      name: evil,
      purpose: evil,
      signature: `</textarea>${evil}`,
    });
    const path = `/accounts/${byId('bohem')?.key ?? ''}`;
    const page = await (await test.request(path, { cookie })).text();
    expect(page).not.toContain('<script>alert');
    expect(formOf(page)).toMatchObject({ name: evil, signature: `</textarea>${evil}` });
  });

  it('a save without a change changes and logs nothing', async () => {
    // A signature that starts with an empty line: a browser drops the first one of a textarea.
    await saved('/accounts/new', { ...NEW, signature: '\r\nÜdv', user: 'login' });
    const key = byId('bohem')?.key ?? '';
    test.records.length = 0;
    const before = account(key);
    expect(before?.signature).toBe('\nÜdv');
    await saved(`/accounts/${key}`, await open(`/accounts/${key}`));
    expect(account(key)).toEqual(before);
    expect(test.records).toEqual([]);
  });

  it('keeps the stored filter, whatever else is saved, and is stale if it changed', async () => {
    new ConfigStore(test.main.db).setAccountFilter('a', BROKEN_JSON);
    const form = await open('/accounts/a');
    // The registry reads it on its next change, which makes the open form an old one.
    test.main.registry.setLimit('a', 'send');
    test.main.registry.setLimit('a', 'read');
    await refused('/accounts/a', form);
    await saved('/accounts/a', { ...(await open('/accounts/a')), name: 'Új név' });
    expect(account('a')).toMatchObject({ name: 'Új név', filter: storedFilter(BROKEN_JSON) });
    await post('/accounts/a/test', {});
    expect(account('a')?.filter).toEqual(storedFilter(BROKEN_JSON));
  });

  it('shows the user name of an imported Gmail account and keeps it', async () => {
    test.main.registry.saveAccount(
      'a',
      {
        id: 'a',
        name: 'a',
        address: 'alias@example.org',
        username: 'login@example.org',
        provider: 'gmail',
        imap: { host: '', port: 1 },
        smtp: { host: '', port: 1 },
        description: undefined,
        signature: undefined,
        limit: 'read',
        askBeforeSend: true,
        filter: 'keep',
      },
      { auth: 'password', value: SAVED },
      null,
      undefined,
    );
    const form = await open('/accounts/a');
    expect(form.user).toBe('login@example.org');
    await saved('/accounts/a', { ...form, name: 'Új név' });
    expect(account('a')).toMatchObject({ name: 'Új név', username: 'login@example.org' });
    expect(test.tester.logins).toEqual([]);
  });

  it('keeps the custom folder names of an imported account', async () => {
    const { db, registry } = test.main;
    db.prepare(`UPDATE accounts SET mailboxes = '{"sent":"Elküldött"}' WHERE key = 'a'`).run();
    registry.setLimit('b', 'read');
    expect(account('a')?.mailboxes).toEqual({ sent: 'Elküldött' });
    const response = await test.request('/accounts/a', { cookie });
    const page = await response.text();
    expect(page).not.toContain('Elküldött');
    await saved('/accounts/a', { ...formOf(page), name: 'Új név' });
    expect(account('a')).toMatchObject({ name: 'Új név', mailboxes: { sent: 'Elküldött' } });
  });

  it('deleting an account keeps its endpoints and their clients', async () => {
    const { registry, tokens } = test.main;
    registry.setAccess('key-b', 'a', 'read');
    const resource = `${PUBLIC_URL.origin}/mcp/a`;
    const grant = tokens.createGrant({ clientId: CLAUDE_CODE_ID, resource, scope: '' });
    tokens.issue(grant, '203.0.113.7');

    // The dialog says which endpoint loses it and which is left with none.
    const page = await (await test.request('/accounts/a', { cookie })).text();
    expect(page).toContain(t.delLoses(['b']));
    expect(page).toContain(t.delEmpty(['a']));

    const response = await post('/accounts/a/delete', {});
    expect(response.headers.get('location')).toBe('/');
    expect(account('a')).toBeUndefined();
    const after = registry.current().endpoints;
    expect(after.map(({ path }) => path)).toEqual(['/mcp', '/mcp/a', '/mcp/b']);
    expect(after.map(({ accounts }) => accounts.map(({ key }) => key))).toEqual([['b'], [], ['b']]);
    expect(registry.liveGrants('key-a').map(({ id }) => id)).toEqual([grant]);
    expect(toast(await overview())).toBe(t.tDeletedAccount('a'));
    expect(test.records).toEqual([
      { event: 'admin_change', action: 'account_deleted', target: 'a', fields: [] },
    ]);
  });

  it('logs the names of the changed fields only', async () => {
    await saved('/accounts/a', {
      ...(await open('/accounts/a')),
      name: 'Új név',
      user: 'login',
      password: TYPED,
    });
    await post('/accounts/a/test', {});
    await saved('/accounts/new', NEW);
    test.tester.answer = () => REJECTED;
    await refused('/accounts/b', { ...(await open('/accounts/b')), password: TYPED });
    const change = { event: 'admin_change', target: 'a' };
    expect(test.records).toEqual([
      { ...change, action: 'account_saved', fields: ['name', 'username', 'password'] },
      { ...change, action: 'account_tested', fields: ['test'] },
      {
        event: 'admin_change',
        action: 'account_added',
        target: byId('bohem')?.key,
        fields: expect.arrayContaining(['id', 'address', 'password']) as string[],
      },
    ]);
    const text = JSON.stringify(test.records);
    for (const value of ['Új név', 'login', TYPED, 'bohem.example']) {
      expect(text).not.toContain(value);
    }
  });
});
