import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { texts } from '../../src/admin/texts/index.js';
import { endpointRevision } from '../../src/config/registry.js';
import type { Endpoint } from '../../src/config/snapshot.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { BROKEN_JSON, ruleFrom, storedFilter, storedRule } from './config-row-fixture.js';
import { createAdminTest, type AdminTest } from './admin-fixture.js';
import { accessTokenFor, CLAUDE_CODE_ID, CLIENT_IP, PUBLIC_URL } from './auth-fixture.js';

const t = texts.hu;

type Form = Record<string, string>;

let test: AdminTest;
let cookie: string;

/** The fixture has the accounts a and b, each with its endpoint key-a and key-b at level read. */
beforeEach(async () => {
  test = createAdminTest();
  cookie = await test.signIn();
  test.records.length = 0;
});

afterEach(() => {
  test.main.db.close();
});

const endpoint = (key: string): Endpoint | undefined =>
  test.main.registry.current().endpoints.find((row) => row.key === key);
const bySlug = (slug: string): Endpoint | undefined =>
  test.main.registry.current().endpoints.find((row) => row.slug === slug);
const own = (key: string): Record<string, string> => Object.fromEntries(endpoint(key)?.own ?? []);
const changes = () => test.records.filter(({ event }) => event === 'admin_change');

const unescape = (text: string): string =>
  text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
const attribute = (tag: string, name: string): string | undefined => {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? undefined : unescape(value);
};

const inputs = (page: string): string[] => {
  const editor = /<form[^>]*\sid="editor"[\s\S]*?<\/form>/.exec(page)?.[0] ?? '';
  expect(editor, 'the page has an endpoint form').not.toBe('');
  return [...editor.matchAll(/<input[^>]*>/g)].map(([tag]) => tag);
};

/** The fields a browser would send from the form of a page, read-only ones included. */
function formOf(page: string): Form {
  const form: Form = {};
  for (const tag of inputs(page)) {
    const name = attribute(tag, 'name');
    if (name === undefined) continue;
    if (attribute(tag, 'type') === 'radio' && !/\schecked[\s/>]/.test(tag)) continue;
    form[name] = attribute(tag, 'value') ?? '';
  }
  return form;
}

const without = (form: Form, field: string): Form =>
  Object.fromEntries(Object.entries(form).filter(([name]) => name !== field));

const slugInput = (page: string): string =>
  inputs(page).find((tag) => attribute(tag, 'name') === 'slug') ?? '';
const readOnly = (page: string): boolean => /\sreadonly[\s/>]/.test(slugInput(page));

async function get(path: string): Promise<string> {
  const response = await test.request(path, { cookie });
  expect(response.status).toBe(200);
  return response.text();
}
const open = async (path: string): Promise<Form> => formOf(await get(path));
const post = (path: string, form: Form): Promise<Response> => test.post(path, form, cookie);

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

/** Signs a client in on a path and gives its access token. */
const signInClient = (path: string): string =>
  accessTokenFor(test.main.tokens, `${PUBLIC_URL.origin}${path}`);

const addAccount = (id: string): string => {
  const result = test.main.registry.saveAccount(
    null,
    {
      id,
      name: id,
      address: `${id}@example.org`,
      username: '',
      provider: 'gmail',
      imap: { host: '', port: 993 },
      smtp: { host: '', port: 465 },
      description: undefined,
      signature: undefined,
      limit: 'send',
      askBeforeSend: true,
      filter: 'keep',
    },
    { auth: 'password', value: 'invented password' },
    null,
    undefined,
  );
  if (!result.ok) throw new Error('The account was not added.');
  return result.value;
};

/** What a page sends for the filters nobody touched. */
const KEPT: Form = { 'filter-a': 'keep', 'filter-b': 'keep' };
const NEW: Form = { name: 'Munka', slug: 'munka', 'access-a': 'send', 'access-b': 'none' };

describe('the new endpoint page', () => {
  it('starts empty, with no access and no revision', async () => {
    const page = await get('/endpoints/new');

    expect(formOf(page)).toEqual({
      name: '',
      slug: '',
      'access-a': 'none',
      'access-b': 'none',
      ...KEPT,
    });
    expect(readOnly(page)).toBe(false);
    expect(page).toContain(t.slugNewHint);
    expect(page).toContain(`>${PUBLIC_URL.origin}/mcp/</span`);
    expect(page).not.toContain('data-was');
    expect(page).not.toContain('style=');
  });

  it('works without any account and leads to adding one', async () => {
    test.main.registry.deleteAccount('a');
    test.main.registry.deleteAccount('b');

    const page = await get('/endpoints/new');

    expect(page).toContain(t.emptyText);
    expect(formOf(page)).toEqual({ name: '', slug: '' });
    await saved('/endpoints/new', { name: 'Üres', slug: 'ures' });
    expect(bySlug('ures')?.accounts).toEqual([]);
  });

  it('creates an endpoint and shows its public URL', async () => {
    await saved('/endpoints/new', { ...NEW, name: ' Munka ', slug: ' munka ' });

    const added = bySlug('munka');
    expect(added?.name).toBe('Munka');
    expect(own(added?.key ?? '')).toEqual({ a: 'send' });
    const page = await get('/');
    expect(toast(page)).toBe(t.tCreated('Munka'));
    expect(page).toContain(`data-copy="${added?.resource ?? ''}"`);
    expect(added?.resource).toBe(`${PUBLIC_URL.origin}/mcp/munka`);
    expect(changes()).toEqual([
      {
        event: 'admin_change',
        action: 'endpoint_added',
        target: added?.key,
        fields: ['slug', 'name', 'access'],
      },
    ]);
  });

  it('refuses a taken or malformed slug and keeps the rest of the form', async () => {
    for (const [slug, text] of [
      ['a', t.errors.taken.slug],
      ['Nem jó', t.errors.invalid.slug],
      ['', t.errors.invalid.slug],
    ] as const) {
      const page = await refused('/endpoints/new', { ...NEW, slug });
      expect(errorOf(page, 'slug')).toBe(text);
      expect(problem(page)).toBe(text);
      expect(formOf(page)).toEqual({ ...NEW, ...KEPT, slug });
      expect(page).toMatch(/<form[^>]*\sdata-unsaved/);
    }
    const nameless = await refused('/endpoints/new', { ...NEW, name: ' ' });
    expect(errorOf(nameless, 'name')).toBe(t.errors.invalid.name);
    expect(formOf(nameless).slug).toBe('munka');
    expect(test.main.registry.current().endpoints).toHaveLength(3);
    expect(changes()).toEqual([]);
  });

  it('ignores an account key that does not exist', async () => {
    await saved('/endpoints/new', { ...NEW, 'access-gone': 'send', 'access-b': 'read' });

    expect(own(bySlug('munka')?.key ?? '')).toEqual({ a: 'send', b: 'read' });
  });

  it.each(['admin', '', 'Send'])('refuses the level "%s"', async (level) => {
    const page = await refused('/endpoints/new', { ...NEW, 'access-b': level });

    expect(problem(page)).toBe(t.chooseLevel);
    expect(formOf(page)).toEqual({ ...NEW, ...KEPT });
    expect(bySlug('munka')).toBeUndefined();
  });

  it('gives no access to an account the form has no field for', async () => {
    const form = { ...(await open('/endpoints/new')), name: 'Munka', slug: 'munka' };
    const added = addAccount('later');

    await saved('/endpoints/new', form);

    expect(endpoint(bySlug('munka')?.key ?? '')?.own.has(added)).toBe(false);
  });
});

describe('editing an endpoint', () => {
  it('shows what is stored, with the URL to copy and what a change reaches', async () => {
    test.main.registry.setAccess('key-a', 'a', 'send');

    const page = await get('/endpoints/key-a');

    expect(formOf(page)).toEqual({
      revision: endpointRevision(
        endpoint('key-a') ?? { slug: '', name: '', own: new Map(), ownFilters: new Map() },
      ),
      name: 'a',
      slug: 'a',
      'access-a': 'send',
      'access-b': 'none',
      ...KEPT,
    });
    expect(slugInput(page)).toContain('data-was="a"');
    expect(readOnly(page)).toBe(false);
    expect(page).toContain(t.slugFree);
    expect(page).toContain(t.noClients);
    expect(page).toContain(`data-copy="${PUBLIC_URL.origin}/mcp/a"`);
    // Set to send, the limit of the account allows read.
    expect(page).toMatch(/data-own="3"\s+data-limit="1"\s+data-eff="1"/);
    expect(page).toContain(t.heldNote('a', 'Olvasás'));
    expect(page).toContain(t.delEndpointNoOut);
    expect(page).not.toContain(t.appliesTo(['Claude Code']));
    expect(page).not.toContain('style=');
  });

  it('keeps the stored filters, whatever else is saved, and is stale if one changed', async () => {
    const filters = new Map([
      ['a', storedRule(ruleFrom('x'))],
      ['b', storedFilter(BROKEN_JSON)],
    ]);
    const old = await open('/endpoints/key-a');
    const store = new ConfigStore(test.main.db);
    for (const [key, { json }] of filters) store.setEndpointFilter('key-a', key, json);
    // The registry reads them on its next change.
    test.main.registry.setLimit('b', 'read');
    await refused('/endpoints/key-a', old);

    const levels = [
      { 'access-a': 'none', 'access-b': 'read' },
      { 'access-a': 'send', 'access-b': 'none' },
    ];
    for (const level of levels) {
      await saved('/endpoints/key-a', { ...(await open('/endpoints/key-a')), ...level });
      expect(endpoint('key-a')?.ownFilters).toEqual(filters);
    }
    expect(changes().map((record) => 'fields' in record && record.fields)).toEqual([
      ['access'],
      ['access'],
    ]);
  });

  it('saves the name, the slug and the levels, and logs only the field names', async () => {
    const form = await open('/endpoints/key-a');

    await saved('/endpoints/key-a', {
      ...form,
      name: 'Új név',
      slug: 'uj',
      'access-a': 'none',
      'access-b': 'draft',
    });

    expect(endpoint('key-a')).toMatchObject({ name: 'Új név', path: '/mcp/uj' });
    expect(own('key-a')).toEqual({ b: 'draft' });
    const page = await get('/');
    expect(toast(page)).toBe(`${t.tEndpointSaved('Új név', [])} ${t.tMoved('/mcp/uj')}`);
    expect(page).toMatch(/class="cell changed"\s+popovertarget="cell-key-a:a"/);
    expect(changes()).toEqual([
      {
        event: 'admin_change',
        action: 'endpoint_saved',
        target: 'key-a',
        fields: ['slug', 'name', 'access'],
      },
    ]);
  });

  it('logs nothing when nothing changed', async () => {
    await saved('/endpoints/key-a', await open('/endpoints/key-a'));

    expect(toast(await get('/'))).toBe(t.tEndpointSaved('a', []));
    expect(changes()).toEqual([]);
  });

  it('keeps the slug of a signed-in endpoint read-only, but saves the rest', async () => {
    const token = signInClient('/mcp/a');
    const page = await get('/endpoints/key-a');

    expect(readOnly(page)).toBe(true);
    expect(page).toContain(t.slugLocked);
    expect(page).toContain(t.appliesTo(['Claude Code']));
    expect(page).toContain(t.delEndpointOut(['Claude Code']));
    await saved('/endpoints/key-a', { ...formOf(page), name: 'Más' });
    expect(toast(await get('/'))).toBe(t.tEndpointSaved('Más', ['Claude Code']));
    await expect(test.main.tokens.verifyAccessToken(token)).resolves.toBeDefined();
  });

  it('refuses a slug change when a client signed in after the form was opened', async () => {
    const form = await open('/endpoints/key-a');
    signInClient('/mcp/a');

    const page = await refused('/endpoints/key-a', { ...form, slug: 'uj', name: 'Új név' });

    expect(errorOf(page, 'slug')).toBe(t.errors.locked.slug(['Claude Code']));
    expect(readOnly(page)).toBe(true);
    // The read-only field shows the URL that stays; the other edits are kept.
    expect(formOf(page)).toMatchObject({ slug: 'a', name: 'Új név' });
    expect(endpoint('key-a')).toMatchObject({ slug: 'a', name: 'a' });
    expect(changes()).toEqual([]);
  });

  it('shows the stored values after a change made meanwhile, and drops the edits', async () => {
    const form = await open('/endpoints/key-a');
    test.main.registry.setAccess('key-a', 'b', 'read');

    const page = await refused('/endpoints/key-a', { ...form, name: 'Elveszik' });

    expect(problem(page)).toBe(t.errors.stale.key);
    expect(formOf(page)).toMatchObject({ name: 'a', 'access-b': 'read' });
    expect(formOf(page).revision).not.toBe(form.revision);
    expect(page).not.toMatch(/<form[^>]*\sdata-unsaved/);
    expect(own('key-a')).toEqual({ a: 'read', b: 'read' });
    await saved('/endpoints/key-a', { ...formOf(page), name: 'Megmarad' });
    expect(endpoint('key-a')?.name).toBe('Megmarad');
  });

  it.each([undefined, '', 'x'])('takes the revision "%s" as stale', async (revision) => {
    const form = without(await open('/endpoints/key-a'), 'revision');

    const page = await refused('/endpoints/key-a', {
      ...form,
      name: 'Elveszik',
      ...(revision !== undefined && { revision }),
    });

    expect(problem(page)).toBe(t.errors.stale.key);
    expect(endpoint('key-a')?.name).toBe('a');
  });

  it('an account added later has no access here', async () => {
    const form = await open('/endpoints/key-a');
    const added = addAccount('later');

    expect(endpoint('key-a')?.accounts.map(({ key }) => key)).toEqual(['a']);
    expect((await open('/endpoints/key-a'))[`access-${added}`]).toBe('none');
    // The form that was opened before still saves, without giving it any.
    await saved('/endpoints/key-a', { ...form, name: 'Más' });
    expect(own('key-a')).toEqual({ a: 'read' });
  });

  it('does not lose the level of an account that was added and granted meanwhile', async () => {
    const form = await open('/endpoints/key-a');
    const added = addAccount('later');
    test.main.registry.setAccess('key-a', added, 'draft');

    const page = await refused('/endpoints/key-a', form);

    expect(problem(page)).toBe(t.errors.stale.key);
    expect(own('key-a')).toEqual({ a: 'read', [added]: 'draft' });
  });

  it('refuses a form that lacks the field of an account with a level', async () => {
    const form = without(await open('/endpoints/key-a'), 'access-a');

    const page = await refused('/endpoints/key-a', { ...form, name: 'Más' });

    expect(problem(page)).toBe(t.chooseLevel);
    expect(formOf(page)).toMatchObject({ name: 'Más', 'access-a': 'read' });
    expect(endpoint('key-a')?.name).toBe('a');
    expect(own('key-a')).toEqual({ a: 'read' });
  });

  it('reads a missing field of an account without a level as no access', async () => {
    const form = without(await open('/endpoints/key-a'), 'access-b');

    await saved('/endpoints/key-a', form);

    expect(own('key-a')).toEqual({ a: 'read' });
  });

  it('calls a form with a bad level stale if something changed meanwhile', async () => {
    const form = await open('/endpoints/key-a');
    test.main.registry.setAccess('key-a', 'b', 'read');

    const page = await refused('/endpoints/key-a', { ...form, 'access-a': 'admin' });

    expect(problem(page)).toBe(t.errors.stale.key);
  });

  it('saves a form that was opened before an account was deleted', async () => {
    const form = await open('/endpoints/key-a');
    test.main.registry.deleteAccount('b');

    await saved('/endpoints/key-a', { ...form, 'access-b': 'send' });

    expect(own('key-a')).toEqual({ a: 'read' });
  });

  it('answers 404 for an endpoint that is gone', async () => {
    const form = await open('/endpoints/key-a');
    test.main.registry.deleteEndpoint('key-a');

    expect((await test.request('/endpoints/key-a', { cookie })).status).toBe(404);
    expect((await post('/endpoints/key-a', form)).status).toBe(404);
    expect((await post('/endpoints/key-a', { ...form, 'access-a': 'x' })).status).toBe(404);
    expect((await post('/endpoints/key-a/delete', {})).status).toBe(404);
  });

  it('lists the signed-in clients, and revoking one returns here and frees the URL', async () => {
    const token = signInClient('/mcp/a');
    const [live] = test.main.registry.liveGrants('key-a');
    const id = live?.id ?? '';
    const before = await get('/endpoints/key-a');
    expect(before).toContain(`action="/clients/${id}/revoke"`);
    // What a revocation changes is what site.js swaps.
    for (const part of ['slug', 'applies', 'clients', 'delete']) {
      expect(before).toContain(`data-part="${part}"`);
    }

    const response = await post(`/clients/${id}/revoke`, { back: '/endpoints/key-a' });

    expect(response.headers.get('location')).toBe('/endpoints/key-a');
    await expect(test.main.tokens.verifyAccessToken(token)).rejects.toThrow();
    const after = await get('/endpoints/key-a');
    expect(readOnly(after)).toBe(false);
    expect(after).toContain(t.noClients);
    expect(after).toContain(t.delEndpointNoOut);
    expect(after).not.toContain(t.appliesTo(['Claude Code']));
  });
});

describe('deleting an endpoint', () => {
  it('deleting it signs its clients out', async () => {
    const grantId = test.main.tokens.createGrant({
      clientId: CLAUDE_CODE_ID,
      resource: `${PUBLIC_URL.origin}/mcp/a`,
      scope: 'offline_access',
    });
    const token = test.main.tokens.issue(grantId, CLIENT_IP).access_token;

    const response = await post('/endpoints/key-a/delete', { back: '/' });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(endpoint('key-a')).toBeUndefined();
    await expect(test.main.tokens.verifyAccessToken(token)).rejects.toThrow();
    expect(test.main.registry.current().accounts).toHaveLength(2);
    expect(toast(await get('/'))).toBe(t.tDeletedEndpoint('a', ['Claude Code']));
    expect(changes()).toEqual([
      { event: 'admin_change', action: 'endpoint_deleted', target: 'key-a', fields: [] },
    ]);
  });
});

describe('the built-in endpoint', () => {
  it('the built-in endpoint cannot be edited or deleted', async () => {
    const before = test.main.registry.current();

    expect((await test.request('/endpoints/mcp', { cookie })).status).toBe(404);
    expect((await post('/endpoints/mcp', { name: 'x', slug: 'x' })).status).toBe(404);
    expect((await post('/endpoints/mcp/delete', {})).status).toBe(404);
    expect(test.main.registry.current()).toBe(before);
    expect(changes()).toEqual([]);
  });
});
