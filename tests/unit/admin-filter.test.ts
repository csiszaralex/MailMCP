import { SeenLabels } from '../../src/filter/seen-labels.js';
import type { ListResponse } from 'imapflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filterInput, filterNotes, readFilter } from '../../src/admin/filter-form.js';
import { labelLister } from '../../src/admin/labels.js';
import { texts } from '../../src/admin/texts/index.js';
import type { Endpoint } from '../../src/config/snapshot.js';
import type { Condition, FilterRule } from '../../src/filter/rule.js';
import type { ImapClient } from '../../src/imap/client.js';
import { ImapPool } from '../../src/imap/pool.js';
import type { TestOutcome } from '../../src/mail/connection-test.js';
import { ConfigStore, type AccountRow } from '../../src/store/config-store.js';
import { testAccount } from './account-fixture.js';
import { createAdminTest, formOf, unescape, type AdminTest } from './admin-fixture.js';
import { BROKEN_JSON, ruleFrom, storedRule } from './config-row-fixture.js';
import { hiding, labelled } from './index-fixture.js';

const t = texts.hu;
const REJECTED: TestOutcome = { result: 'rejected', server: 'imap' };
const EVIL = '"><script>alert(1)</script>';

type Form = Record<string, string>;

let test: AdminTest;
let cookie: string;

/** The accounts a and b (server kind), each with its endpoint key-a and key-b at level read. */
beforeEach(async () => {
  test = createAdminTest();
  cookie = await test.signIn();
  test.records.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  expect(test.httpErrors).toEqual([]);
  test.main.db.close();
});

const { stringify } = JSON;
const RULE = ruleFrom('x');
const JSON_RULE = stringify(RULE);
const OTHER = stringify(ruleFrom('y'));
/** As the editor sends it: the days are what was typed. */
const typed = (...items: object[]): string =>
  stringify({ show: { op: 'and', items: [] }, hide: { op: 'or', items } });

const account = (key: string): AccountRow | undefined =>
  test.main.registry.current().accounts.find((row) => row.key === key);
const endpoint = (key: string): Endpoint | undefined =>
  test.main.registry.current().endpoints.find((row) => row.key === key);

const get = async (path: string): Promise<string> => {
  const response = await test.request(path, { cookie });
  expect(response.status).toBe(200);
  return response.text();
};
const open = async (path: string): Promise<Form> => formOf(await get(path));
const post = (path: string, form: Form): Promise<Response> => test.post(path, form, cookie);
async function saved(path: string, form: Form): Promise<void> {
  const response = await post(path, form);
  expect(response.status, await response.text()).toBe(303);
  expect(response.headers.get('location')).toBe('/');
}
async function refused(path: string, form: Form): Promise<string> {
  const response = await post(path, form);
  expect(response.status).toBe(422);
  return response.text();
}
const without = (form: Form, field: string): Form =>
  Object.fromEntries(Object.entries(form).filter(([name]) => name !== field));
const problem = (page: string): string =>
  unescape(/<div class="problem"[\s\S]*?<\/b>([\s\S]*?)<\/p>/.exec(page)?.[1] ?? '').trim();

interface Editor {
  rule: string;
  notes: { sentence: string; errors: Form; warnings: Form };
  tag: string;
}
/** What the page hands to filter.js for one editor. */
function editor(page: string, name: string): Editor {
  const tag = new RegExp(`<div[^>]*\\sdata-filter="${name}"[^>]*>`).exec(page)?.[0] ?? '';
  const data = (attribute: string): string =>
    unescape(new RegExp(`\\sdata-${attribute}="([^"]*)"`).exec(tag)?.[1] ?? '');
  return { tag, rule: data('rule'), notes: JSON.parse(data('notes')) as Editor['notes'] };
}

/** Puts a filter into the database as if it had been there before; the registry reads it again. */
function store(accountFilter: string | null, onEndpoint?: string): void {
  const config = new ConfigStore(test.main.db);
  config.setAccountFilter('a', accountFilter);
  if (onEndpoint !== undefined) config.setEndpointFilter('key-a', 'a', onEndpoint);
  test.main.registry.setLimit('b', 'read');
}

/** The two places of a filter, with the same life. */
const PLACES = [
  {
    place: 'an account',
    path: '/accounts/a',
    field: 'filter',
    put: (json: string) => {
      store(json);
    },
    now: () => account('a')?.filter?.json,
    action: 'account_saved',
  },
  {
    place: 'an endpoint',
    path: '/endpoints/key-a',
    field: 'filter-a',
    put: (json: string) => {
      store(null, json);
    },
    now: () => endpoint('key-a')?.ownFilters.get('a')?.json,
    action: 'endpoint_saved',
  },
];

describe.each(PLACES)('the filter of $place', ({ path, field, put, now, action }) => {
  it('is added, changed and removed, and the log only names the field', async () => {
    const steps: [string, string | undefined][] = [
      [JSON_RULE, JSON_RULE],
      [OTHER, OTHER],
      ['', undefined],
    ];
    for (const [value, stored] of steps) {
      const form = await open(path);
      expect(form[field]).toBe('keep');
      await saved(path, { ...form, [field]: value });
      expect(now()).toBe(stored);
    }
    const target = path.split('/').at(-1);
    const record = { event: 'admin_change', action, target, fields: ['filter'] };
    expect(test.records).toEqual([record, record, record]);
  });

  it('stays without its field and with keep', async () => {
    put(JSON_RULE);
    const form = await open(path);
    await saved(path, { ...form, name: 'Egy' });
    await saved(path, { ...without(await open(path), field), name: 'Kettő' });
    expect(now()).toBe(JSON_RULE);
  });

  it('is not replaced from a page made before it changed', async () => {
    const old = await open(path);
    put(JSON_RULE);
    const page = await refused(path, { ...old, [field]: '' });
    expect(problem(page)).toBe(t.errors.stale.key);
    expect(formOf(page)[field]).toBe('keep');
    expect(now()).toBe(JSON_RULE);
  });

  it.each([
    '{',
    'null',
    '[]',
    '{}',
    '"keep"',
    'KEEP',
    ' ',
    BROKEN_JSON,
    typed({ field: 'from', rel: 'older', value: 'x' }),
    typed({ op: 'or', items: [{ op: 'and', items: [] }] }),
  ])('refuses the damaged %s and says so', async (value) => {
    put(JSON_RULE);
    const page = await refused(path, { ...(await open(path)), name: 'Új', [field]: value });
    expect(problem(page)).toBe(t.eBroken);
    expect(page).toContain(`id="${field}-error"`);
    expect(formOf(page)).toMatchObject({ [field]: 'keep', name: 'Új' });
    expect(editor(page, field).rule).toBe(JSON_RULE);
    expect(now()).toBe(JSON_RULE);
    expect(test.records).toEqual([]);
  });

  it('names each wrong condition by its place and keeps everything typed', async () => {
    put(JSON_RULE);
    const wrong = typed(
      { field: 'from', rel: 'is', value: '@bank.example' },
      { field: 'attach', rel: 'yes' },
      { op: 'and', items: [{ field: 'date', rel: 'older', days: 'sok' }] },
    );
    const page = await refused(path, { ...(await open(path)), [field]: wrong });
    expect(problem(page)).toBe(t.eAddrDomain('bank.example'));
    expect(formOf(page)[field]).toBe(wrong);
    expect(editor(page, field)).toMatchObject({
      rule: wrong,
      notes: { errors: { 'hide-0': t.eAddrDomain('bank.example'), 'hide-2-0': t.eDays } },
    });
    expect(editor(page, field).tag).toContain('data-wrong');
    expect(page).toMatch(new RegExp(`<details[^>]*id="${field}"[^>]*\\sopen`));
    expect(now()).toBe(JSON_RULE);
  });

  it('takes 20 conditions in a half and refuses 21', async () => {
    const some = (count: number): string =>
      typed(...Array.from({ length: count }, () => ({ field: 'attach', rel: 'yes' })));
    await saved(path, { ...(await open(path)), [field]: some(20) });
    const page = await refused(path, { ...(await open(path)), [field]: some(21) });
    expect(editor(page, field).notes.errors).toEqual({ hide: t.eMany(20) });
    expect(now()).toBe(some(20));
  });

  it('survives an error in another field', async () => {
    const page = await refused(path, { ...(await open(path)), name: '', [field]: JSON_RULE });
    expect(formOf(page)[field]).toBe(JSON_RULE);
    // And the removal of a stored one.
    put(JSON_RULE);
    const removed = await refused(path, { ...(await open(path)), name: '', [field]: '' });
    expect(formOf(removed)[field]).toBe('');
    expect(editor(removed, field).notes.sentence).toBe(t.words.neither);
  });

  it('is not repaired or lost when it cannot be read', async () => {
    put(BROKEN_JSON);
    const page = await get(path);
    expect(page).toContain(t.filterUnreadable);
    expect(page).toMatch(/<button[^>]*data-rewrite/);
    expect(page).not.toContain(t.filterReady);
    expect(editor(page, field).tag).toContain('data-unreadable');
    await saved(path, { ...formOf(page), name: 'Új' });
    expect(now()).toBe(BROKEN_JSON);
    await saved(path, { ...(await open(path)), [field]: OTHER });
    expect(now()).toBe(OTHER);
  });

  it('shows how far its index is', async () => {
    put(JSON_RULE);
    expect(await get(path)).toContain(t.filterReady);
    test.filters.state = { kind: 'preparing', percent: 42 };
    expect(await get(path)).toContain(t.filterPreparing(42));
    test.filters.state = { kind: 'failed' };
    expect(await get(path)).toContain(t.filterFailed);
    for (const { account: asked, rule } of test.filters.states) {
      expect(asked).toBe(test.main.registry.current().mailAccounts.get('a'));
      expect(rule).toEqual(RULE);
    }
  });

  it('is written out for a browser without JavaScript', async () => {
    put(JSON_RULE);
    const page = await get(path);
    expect(page).toMatch(/<span class="says">Csak ez látszik: a feladó x@example\.com\.<\/span/);
    expect(page).toContain(t.filterNoJs);
  });

  it('is escaped wherever it is shown', async () => {
    const evil = typed(
      { field: 'subject', rel: 'has', value: EVIL },
      { field: 'label', rel: 'is', value: `</template>${EVIL}` },
    );
    put(evil);
    const pages = [
      await get(path),
      await get('/'),
      await refused(path, { ...(await open(path)), name: '', [field]: evil }),
    ];
    for (const page of pages) {
      expect(page).not.toContain('<script>alert');
      expect(page).toContain('&lt;script&gt;alert');
    }
    expect(JSON.parse(editor(pages[0] ?? '', field).rule)).toEqual(JSON.parse(evil));
  });

  it('takes a filter of the greatest size', async () => {
    const value = 'é'.repeat(500);
    const items = Array.from({ length: 20 }, () => ({ field: 'subject', rel: 'has', value }));
    const rule = stringify({ show: { op: 'or', items }, hide: { op: 'or', items } });
    await saved(path, { ...(await open(path)), [field]: rule });
    expect(now()).toBe(rule);
  });
});

describe('an account filter on its way', () => {
  it('is saved with a new account', async () => {
    const form = await open('/accounts/new');
    expect(form.filter).toBe('keep');
    await saved('/accounts/new', {
      ...form,
      name: 'Új',
      id: 'uj',
      address: 'uj@example.org',
      password: 'invented',
      filter: JSON_RULE,
    });
    expect(test.main.registry.current().accounts.at(-1)?.filter).toEqual(storedRule(RULE));
  });

  it('survives a failed test and "save anyway" with the held password', async () => {
    test.tester.answer = () => REJECTED;
    const page = await refused('/accounts/a', {
      ...(await open('/accounts/a')),
      password: 'typed',
      filter: JSON_RULE,
    });
    const form = formOf(page);
    expect(form.filter).toBe(JSON_RULE);
    expect(account('a')?.filter).toBeNull();
    await saved('/accounts/a', { ...form, anyway: '1' });
    expect(account('a')?.filter).toEqual(storedRule(RULE));
  });

  it('is in the line of the closed section', async () => {
    expect(await get('/accounts/a')).toContain(t.stNoFilter);
    store(JSON_RULE);
    expect(await get('/accounts/a')).toContain(t.stFilter);
    store(BROKEN_JSON);
    expect(await get('/accounts/a')).toContain(t.stBadFilter);
  });
});

describe('an endpoint filter and the level', () => {
  it('is saved and kept without access, and lives through the overview and its undo', async () => {
    const path = '/endpoints/key-a';
    await saved(path, { ...(await open(path)), 'access-a': 'none', 'filter-a': JSON_RULE });
    expect(endpoint('key-a')?.own.has('a')).toBe(false);
    const own = () => endpoint('key-a')?.ownFilters.get('a')?.json;
    expect(own()).toBe(JSON_RULE);
    expect(await get(path)).toContain(t.filterKept);
    await saved(path, { ...(await open(path)), 'access-a': 'read' });
    await saved('/endpoints/key-a/access/a', { level: 'none' });
    const token = /name="token"\s+value="([^"]*)"/.exec(await get('/'))?.[1] ?? '';
    await saved('/undo', { token });
    expect(endpoint('key-a')?.own.get('a')).toBe('read');
    expect(own()).toBe(JSON_RULE);
  });

  it('is refused when it is wrong, also without access', async () => {
    const wrong = typed({ field: 'to', rel: 'has', value: ' , ' });
    const page = await refused('/endpoints/key-a', {
      ...(await open('/endpoints/key-a')),
      'access-a': 'none',
      'filter-a': wrong,
      'filter-b': JSON_RULE,
    });
    expect(problem(page)).toBe(t.eAddrList);
    // The other one is not lost with it.
    expect(formOf(page)).toMatchObject({ 'filter-a': wrong, 'filter-b': JSON_RULE });
  });

  it('ignores the field of an account that is not there', async () => {
    await saved('/endpoints/key-a', { ...(await open('/endpoints/key-a')), 'filter-gone': '{' });
    expect(endpoint('key-a')?.ownFilters.size).toBe(0);
  });

  it('names the filter of the account too', async () => {
    store(JSON_RULE);
    const page = await get('/endpoints/key-a');
    expect(page).toContain(t.accountFilterNote);
    expect(page).toContain('a feladó x@example.com');
    // The state is only that of its own filter.
    expect(test.filters.states).toEqual([]);
    store(BROKEN_JSON);
    expect(await get('/endpoints/key-a')).toContain(t.filterUnreadable);
  });
});

describe('the overview', () => {
  const cell = (page: string, part: string): string =>
    new RegExp(`<td[^>]*data-part="${part}"[\\s\\S]*?</td>`).exec(page)?.[0] ?? '';

  it('marks the cells and the /mcp row where a filter counts', async () => {
    expect(await get('/')).not.toContain('class="filtered');
    store(null, JSON_RULE);
    let page = await get('/');
    const own = cell(page, 'cell-key-a:a');
    const text = `${t.filterOf('a', 'a')}: Csak ez látszik: a feladó x@example.com.`;
    expect(own).toContain(`title="${text}"`);
    expect(own).toContain(`<span class="sr">${text}</span`);
    expect(own).toContain('href="/endpoints/key-a#filter-a"');
    expect(cell(page, 'all-a')).not.toContain('filtered');

    store(OTHER, JSON_RULE);
    page = await get('/');
    for (const part of ['all-a', 'cell-key-a:a']) {
      expect(cell(page, part)).toContain('a feladó y@example.com');
    }
    expect(cell(page, 'cell-key-b:b')).not.toContain('filtered');
  });

  it('warns about an unreadable filter, and has no mark without access', async () => {
    store(null, BROKEN_JSON);
    expect(cell(await get('/'), 'cell-key-a:a')).toContain(t.filterUnreadable);
    test.main.registry.setAccess('key-a', 'a', null);
    expect(cell(await get('/'), 'cell-key-a:a')).not.toContain('filtered');
  });
});

describe('the overview and a filter that closes the account', () => {
  const LABELLED = stringify(hiding(labelled('is', 'Bank')));
  const part = (page: string, name: string): string =>
    new RegExp(`<t[dh][^>]*data-part="${name}"[\\s\\S]*?</t[dh]>`).exec(page)?.[0] ?? '';
  const see = (names: string[] | null): void => {
    const mail = test.main.registry.current().mailAccounts.get('a');
    if (mail === undefined) throw new Error('no account a');
    test.seenLabels.note(mail, names);
  };
  const link = (href: string): string => `<a href="${href}">${t.filterBroken}</a>`;

  it('warns at the account and in every cell, until the name is there again', async () => {
    store(LABELLED);
    // Nobody asked the mail server yet.
    expect(await get('/')).not.toContain(t.filterBroken);
    see(['INBOX', 'Money']);
    let page = await get('/');
    expect(part(page, 'head-a')).toContain(link('/accounts/a#filter'));
    for (const name of ['all-a', 'cell-key-a:a']) {
      expect(part(page, name)).toContain('class="filtered warned"');
      expect(part(page, name)).toContain(t.gone('mappa'));
    }
    expect(part(page, 'head-b')).not.toContain(t.filterBroken);
    see(['INBOX', 'Bank']);
    page = await get('/');
    expect(page).not.toContain(t.filterBroken);
    expect(page).not.toContain('filtered warned');
  });

  it('leads to the filter that is broken, not to a good one', async () => {
    see(['INBOX']);
    store(JSON_RULE, LABELLED);
    let page = await get('/');
    expect(part(page, 'head-a')).toContain(link('/endpoints/key-a#filter-a'));
    expect(part(page, 'cell-key-a:a')).toContain('href="/endpoints/key-a#filter-a"');
    expect(part(page, 'all-a')).not.toContain('warned');
    store(LABELLED, JSON_RULE);
    page = await get('/');
    expect(part(page, 'head-a')).toContain(link('/accounts/a#filter'));
    expect(part(page, 'cell-key-a:a')).toContain('href="/accounts/a#filter"');
  });

  it('warns about an unreadable filter and a Gmail account of another kind', async () => {
    store(BROKEN_JSON);
    expect(part(await get('/'), 'head-a')).toContain(t.filterBroken);
    store(LABELLED);
    see(null);
    const page = await get('/');
    expect(part(page, 'head-a')).toContain(t.filterBroken);
    expect(part(page, 'all-a')).toContain(t.filterNeedsGmail);
    // A rule about no folder works there.
    store(JSON_RULE);
    expect(await get('/')).not.toContain(t.filterBroken);
  });

  it('says nothing about the filter of an endpoint without access', async () => {
    see(['INBOX']);
    store(null, LABELLED);
    test.main.registry.setAccess('key-a', 'a', null);
    expect(await get('/')).not.toContain(t.filterBroken);
  });
});

describe('the preview', () => {
  const ask = async (form: Form): Promise<object> => {
    const response = await post('/filter/preview', form);
    expect(response.status).toBe(200);
    return (await response.json()) as object;
  };
  const NAMES = ['INBOX', 'Bank', 'Munka/Ügyfelek'];

  it('answers in the language of the browser and writes nothing', async () => {
    const before = test.main.registry.current();
    const filter = typed({ field: 'date', rel: 'newer', days: '7' });
    expect(await ask({ filter, account: 'a' })).toEqual({
      sentence: 'Minden látszik, kivéve: 7 napnál újabb.',
      outline: [{ lead: 'Minden látszik, kivéve:', items: [{ text: '7 napnál újabb' }] }],
      tidied: {},
      errors: {},
      warnings: {},
    });
    cookie += '; lang=en';
    expect(await ask({ filter, account: 'a' })).toMatchObject({
      sentence: 'Everything is visible except: newer than 7 days.',
    });
    expect(test.main.registry.current()).toBe(before);
    expect(test.records).toEqual([]);
    expect(test.filters.listed).toEqual([]);
  });

  it('needs a session, the right Origin and a whole rule', async () => {
    const form = { filter: JSON_RULE, account: 'a' };
    const signedOut = await test.post('/filter/preview', form);
    expect(signedOut.status).toBe(303);
    expect(await signedOut.text()).toBe('');
    for (const origin of [undefined, 'https://evil.example', 'null']) {
      const options = { form, cookie, headers: { origin } };
      expect((await test.request('/filter/preview', options)).status).toBe(403);
    }
    for (const filter of ['{', 'null', 'keep']) {
      expect((await post('/filter/preview', { ...form, filter })).status).toBe(400);
    }
    expect((await post('/filter/preview', { account: 'a' })).status).toBe(400);
  });

  it('tells which name is gone and which pattern fits nothing, once the names are known', async () => {
    const filter = typed(labelled('is', 'bank'), labelled('isnot', 'Eltűnt'), {
      op: 'and',
      items: [labelled('has', 'xyz'), labelled('hasnot', 'munka')],
    });
    const form = { filter, account: 'a' };
    expect(await ask(form)).toMatchObject({ warnings: {} });

    test.filters.labels = () => NAMES;
    expect(await (await test.request('/accounts/a/labels', { cookie })).json()).toEqual({
      labels: NAMES,
    });
    const warnings = { 'hide-1': t.gone('mappa'), 'hide-2-0': t.noMatch('mappa') };
    expect(await ask(form)).toMatchObject({ warnings });
    // Another kind of server has other names, and another account too.
    expect(await ask({ ...form, kind: 'gmail' })).toMatchObject({ warnings: {} });
    expect(await ask({ ...form, account: 'b' })).toMatchObject({ warnings: {} });
    // After a failed list the old one does not count.
    test.filters.labels = () => null;
    await test.request('/accounts/a/labels', { cookie });
    expect(await ask(form)).toMatchObject({ warnings: {} });
  });

  it('works for an account that is not there yet, in the words of its kind', async () => {
    const filter = typed(labelled('is', 'Bank'));
    expect(await ask({ filter, account: '', kind: 'gmail' })).toMatchObject({
      sentence: 'Minden látszik, kivéve: a címke „Bank”.',
    });
    expect(await ask({ filter, account: '', kind: 'server' })).toMatchObject({
      sentence: 'Minden látszik, kivéve: a mappa „Bank”.',
    });
  });
});

describe('the list of labels', () => {
  const PATH = '/accounts/a/labels';

  it('asks for the stored account object, and is null when there is no list', async () => {
    expect(await (await test.request(PATH, { cookie })).json()).toEqual({ labels: null });
    expect(test.filters.listed).toHaveLength(1);
    expect(test.filters.listed[0]).toBe(test.main.registry.current().mailAccounts.get('a'));
    expect(test.records).toEqual([]);
    expect((await test.request('/accounts/gone/labels', { cookie })).status).toBe(404);
  });

  it('answers only a page of this server with a session', async () => {
    expect((await test.request(PATH)).status).toBe(303);
    for (const headers of [
      { origin: 'https://evil.example' },
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      expect((await test.request(PATH, { cookie, headers })).status).toBe(403);
    }
    expect(test.filters.listed).toEqual([]);
    const own = { 'sec-fetch-site': 'same-origin' };
    expect((await test.request(PATH, { cookie, headers: own })).status).toBe(200);
  });

  it('gives no name to a browser that was signed out meanwhile', async () => {
    test.filters.labels = async () => {
      await post('/sign-out', {});
      return ['Bank'];
    };
    const response = await test.request(PATH, { cookie });
    expect(response.status).toBe(303);
    expect(await response.text()).not.toContain('Bank');
  });

  it('has the names a rule is matched with, without folders that hold no mail', async () => {
    const folder = (path: string, ...flags: string[]): Partial<ListResponse> => ({
      path,
      flags: new Set(flags),
    });
    const seen = new SeenLabels();
    const client: Partial<ImapClient> = {
      usable: true,
      capabilities: new Map(),
      on: () => undefined,
      logout: () => Promise.resolve(),
      list: () =>
        Promise.resolve([
          folder('INBOX'),
          folder('[Gmail]', '\\Noselect'),
          folder('[Gmail]/Sent Mail'),
          folder('Bank'),
        ] as ListResponse[]),
    };
    const list = labelLister(new ImapPool(() => Promise.resolve(client as ImapClient)), seen);
    expect(await list(testAccount({ key: 's', connectionKey: 's' }))).toEqual([
      'INBOX',
      '[Gmail]/Sent Mail',
      'Bank',
    ]);
    const gmail = await list(testAccount({ key: 'g', connectionKey: 'g', provider: 'gmail' }));
    expect(gmail).toEqual(expect.arrayContaining(['INBOX', 'SENT', 'TRASH', 'Bank']));
    expect(gmail?.filter((name) => name === 'INBOX')).toHaveLength(1);
    expect(gmail?.some((name) => name.startsWith('['))).toBe(false);
    expect(seen.of(testAccount({ key: 's', connectionKey: 's' }))).toContain('Bank');
  });

  it('is null when the login fails or the server does not answer in time', async () => {
    const seen = new SeenLabels();
    const failing = labelLister(new ImapPool(() => Promise.reject(new Error('invented'))), seen);
    expect(await failing(testAccount())).toBeNull();
    vi.useFakeTimers();
    const silent = labelLister(
      new ImapPool(() => new Promise<ImapClient>(() => undefined)),
      seen,
      1000,
    );
    const answer = silent(testAccount());
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answer).toBeNull();
    // An answer that did not come says nothing about the names.
    expect(seen.of(testAccount())).toBeUndefined();
  });
});

describe('reading and wording a typed filter', () => {
  const notesOf = (rule: FilterRule | string, gmail = false, known: string[] | null = null) => {
    const read = readFilter(typeof rule === 'string' ? rule : stringify(rule));
    if (read.kind !== 'typed') throw new Error('not a typed filter');
    return filterNotes(t, gmail, read.draft, known);
  };

  it.each([
    [{ field: 'from', rel: 'is', value: '@bank.example' }, t.eAddrDomain('bank.example')],
    [
      { field: 'from', rel: 'is', value: 'a@x.example, bank.example' },
      t.eAddrDomain('bank.example'),
    ],
    [{ field: 'to', rel: 'isnot', value: 'anna' }, t.eAddrOdd('anna')],
    [{ field: 'to', rel: 'is', value: '' }, t.eAddrList],
    [{ field: 'subject', rel: 'has', value: ' , ' }, t.eTextList],
    [{ field: 'label', rel: 'is', value: '' }, t.eTextList],
    [{ field: 'subject', rel: 'is', value: 'x, **' }, t.eOnlyStar],
    [{ field: 'subject', rel: 'is', value: 'x'.repeat(501) }, t.eLong],
    [{ field: 'date', rel: 'older', days: '' }, t.eDays],
    [{ field: 'date', rel: 'older', days: '0' }, t.eDays],
    [{ field: 'date', rel: 'older', days: '10000' }, t.eDays],
    [{ field: 'date', rel: 'older', days: '1.5' }, t.eDays],
  ])('refuses %o', (condition, text) => {
    expect(notesOf(typed(condition)).errors).toEqual({ 'hide-0': text });
    expect(filterInput(typed(condition))).toBeUndefined();
  });

  it('reads the days that were typed, and only the text of an empty field means no filter', () => {
    expect(filterInput(typed({ field: 'date', rel: 'older', days: ' 30 ' }))).toEqual(
      hiding({ field: 'date', rel: 'older', days: 30 }),
    );
    expect(filterInput('')).toBeNull();
    expect(filterInput(undefined)).toBe('keep');
    expect(filterInput('keep')).toBe('keep');
    expect(filterInput('null')).toBeUndefined();
  });

  it('says a rule with groups in one sentence', () => {
    const rule: FilterRule = {
      show: {
        op: 'or',
        items: [
          {
            op: 'and',
            items: [
              { field: 'from', rel: 'is', value: '*@billing.example, tax@office.example' },
              { field: 'attach', rel: 'yes' },
            ],
          },
          labelled('is', 'Számlák, régi'),
        ],
      },
      hide: { op: 'or', items: [{ field: 'subject', rel: 'has', value: 'bér, $& jegyzék' }] },
    };
    expect(notesOf(rule).sentence).toBe(
      'Csak ez látszik: (a feladó *@billing.example / tax@office.example és van melléklete) vagy a mappa „Számlák, régi”. Ebből is rejtve marad: a tárgyban szerepel: „bér” / „$& jegyzék”.',
    );
  });

  it('gives the same as a list with the joins apart, for the open editor', () => {
    const rule: FilterRule = {
      show: {
        op: 'or',
        items: [
          { field: 'from', rel: 'is', value: 'a@x.example, b@x.example,c@x.example' },
          {
            op: 'and',
            items: [
              { field: 'attach', rel: 'yes' },
              { field: 'subject', rel: 'has', value: 'x' },
            ],
          },
        ],
      },
      hide: { op: 'or', items: [{ field: 'subject', rel: 'has', value: 'y, z' }] },
    };
    expect(notesOf(rule).outline).toEqual([
      {
        lead: 'Csak ez látszik:',
        items: [
          { text: 'a feladó a@x.example, b@x.example vagy c@x.example' },
          {
            join: 'VAGY',
            text: 'mindegyik igaz:',
            items: [{ text: 'van melléklete' }, { join: 'ÉS', text: 'a tárgyban szerepel: „x”' }],
          },
        ],
      },
      { lead: 'Ebből is rejtve marad:', items: [{ text: 'a tárgyban szerepel: „y” vagy „z”' }] },
    ]);
    expect(notesOf('').outline).toEqual([{ lead: t.words.neither, items: [] }]);
    expect(notesOf(hiding(labelled('is', 'x'))).outline).toMatchObject([{ lead: t.words.allBut }]);
  });

  it('writes a list evenly, but leaves an exact label alone', () => {
    const uneven = typed(
      { field: 'from', rel: 'is', value: '   *@x.example ,b@x.example;c@x.example' },
      { field: 'subject', rel: 'has', value: ' a b ,, c' },
      labelled('is', ' Work,  old '),
    );
    const even = ['*@x.example, b@x.example, c@x.example', 'a b, c', ' Work,  old '];
    expect(notesOf(uneven).tidied).toEqual({ 'hide-0': even[0], 'hide-1': even[1] });
    const saved = filterInput(uneven);
    if (saved === null || saved === undefined || saved === 'keep') throw new Error('not a rule');
    expect(saved.hide.items.map((item) => ('value' in item ? item.value : ''))).toEqual(even);
    // 500 characters with the commas alone, more with the spaces.
    const long = Array.from({ length: 250 }, () => 'x').join(',');
    expect(filterInput(typed({ field: 'subject', rel: 'has', value: `${long},` }))).toEqual(
      hiding({ field: 'subject', rel: 'has', value: `${long},` }),
    );
  });

  it('warns about a list of negations that hides nearly everything', () => {
    const no: Condition = { field: 'from', rel: 'isnot', value: 'a@example.com' };
    expect(notesOf(hiding(no, no)).warnings).toEqual({ hide: t.nearlyAll });
    expect(notesOf(hiding(no)).warnings).toEqual({});
  });

  it('decides about a missing Gmail name as the server does', () => {
    // A system name always exists there, whatever the list says.
    expect(notesOf(hiding(labelled('is', 'TRASH')), true, ['TRASH', 'Bank']).warnings).toEqual({});
    expect(notesOf(hiding(labelled('is', 'Ban')), true, ['TRASH', 'Bank']).warnings).toEqual({
      'hide-0': t.gone('címke'),
    });
    expect(notesOf(hiding(labelled('is', 'Ban*')), true, ['TRASH', 'Bank']).warnings).toEqual({});
    expect(notesOf(hiding(labelled('isnot', 'X*')), true, ['Bank']).warnings).toEqual({
      'hide-0': t.noMatch('címke'),
    });
  });

  it('has the texts of the brief', () => {
    expect(t.filterAiReads).toBe('Amit ide írsz, azt az AI is olvassa.');
    expect(t.filterPreparing(42)).toBe(
      'A szűrő készül (42%). Addig a keresés nem működik ezen a fiókon.',
    );
    expect(t.gone('címke')).toBe(
      'Ez a címke már nem létezik. Amíg nem javítod, a fiók levelei itt nem érhetők el.',
    );
    expect(t.noMatch('mappa')).toBe('Most egyetlen mappa sem illik erre.');
  });
});
