import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { clientName } from '../../src/admin/client-names.js';
import { overviewPage } from '../../src/admin/pages/overview.js';
import type { PageContext } from '../../src/admin/pages/layout.js';
import { texts } from '../../src/admin/texts/index.js';
import { buildSnapshot } from '../../src/config/snapshot.js';
import { ConfigStore, type AccountRow, type EndpointRow } from '../../src/store/config-store.js';
import type { GrantRow } from '../../src/store/grant-store.js';
import { cookieOf, createAdminTest, type AdminTest } from './admin-fixture.js';
import {
  accessTokenFor,
  CLAUDE_CODE_ID,
  CLIENT_IP,
  PUBLIC_URL,
  type TestApp,
} from './auth-fixture.js';
import { accountRow, BROKEN_JSON, endpointRow } from './config-row-fixture.js';

const CONNECTOR_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const open: TestApp[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const { db } of open.splice(0)) db.close();
});

/** Accounts a and b with limit read, endpoints /mcp/a and /mcp/b with their own account at read. */
async function setup(): Promise<{ test: AdminTest; cookie: string }> {
  const test = createAdminTest();
  open.push(test.main);
  return { test, cookie: await test.signIn() };
}

async function overview(test: AdminTest, cookie: string): Promise<string> {
  const response = await test.request('/', { cookie });
  expect(response.status).toBe(200);
  return response.text();
}

/** The markup of one swappable part, up to the next part or the end of the table. */
function part(page: string, name: string): string {
  const from = page.indexOf(`data-part="${name}"`);
  expect(from, `part ${name}`).toBeGreaterThan(-1);
  const rest = page.slice(from);
  const end = rest.slice(1).search(/data-part="|<\/table>/);
  return rest.slice(0, end + 1);
}

/** The data attributes of the reach bar on the button of a part. */
function reach(page: string, name: string): string {
  const match = /class="reach"[^>]*?data-own="(\d)"\s+data-limit="(\d)"\s+data-eff="(\d)"/.exec(
    part(page, name),
  );
  return match === null ? '' : match.slice(1).join(' ');
}

const toast = (page: string): string =>
  /<div class="toasts" role="status">([\s\S]*?)<\/div>\s*<div id="say"/.exec(page)?.[1] ?? '';
const undoToken = (page: string): string => /name="token" value="([^"]+)"/.exec(page)?.[1] ?? '';

const own = (test: AdminTest, endpoint: string, account: string): string | undefined =>
  test.main.registry
    .current()
    .endpoints.find(({ key }) => key === endpoint)
    ?.own.get(account);
const limitOf = (test: AdminTest, account: string): string | undefined =>
  test.main.registry.current().accounts.find(({ key }) => key === account)?.limit;

const setCell = (test: AdminTest, cookie: string, path: string, level: string) =>
  test.post(path, { level }, cookie);

/** The account ids list_accounts gives over a real MCP connection. */
async function listAccounts(test: AdminTest, path: string, token: string): Promise<string[]> {
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, PUBLIC_URL), {
      fetch: test.main.fetch,
      authProvider: { token: () => Promise.resolve(token) },
    }),
  );
  clients.push(client);
  const result = await client.callTool({ name: 'list_accounts', arguments: {} });
  const content = z.array(z.object({ text: z.string() })).parse(result.content);
  const accounts = z.array(z.object({ id: z.string() }));
  return accounts.parse(JSON.parse(content[0]?.text ?? '')).map(({ id }) => id);
}

/** A grant of another client than Claude Code, with a live refresh token. */
function grantFor(test: AdminTest, clientId: string, path: string): string {
  const id = test.main.tokens.createGrant({
    clientId,
    resource: `${PUBLIC_URL.origin}${path}`,
    scope: '',
  });
  test.main.tokens.issue(id, CLIENT_IP);
  return id;
}

const context = (overrides: Partial<PageContext> = {}): PageContext => ({
  t: texts.en,
  language: 'en',
  theme: null,
  path: '/',
  flash: null,
  ...overrides,
});

const render = (
  accounts: AccountRow[],
  endpoints: EndpointRow[] = [],
  grants: ReadonlyMap<string, GrantRow[]> = new Map(),
  now = 0,
): string =>
  overviewPage(context(), {
    snapshot: buildSnapshot(accounts, endpoints, PUBLIC_URL),
    clients: grants,
    now,
    google: false,
    seenNames: new Map(),
  });

const grant = (overrides: Partial<GrantRow> = {}): GrantRow => ({
  id: 'g1',
  clientId: CLAUDE_CODE_ID,
  resource: `${PUBLIC_URL.origin}/mcp`,
  scope: '',
  createdAt: 0,
  lastUsedAt: 0,
  revokedAt: null,
  ...overrides,
});

describe('admin overview', () => {
  it('shows the effective level and marks what the limit holds back', async () => {
    const { test, cookie } = await setup();
    test.main.registry.setAccess('key-a', 'a', 'send');

    const page = await overview(test, cookie);

    // Set to send (3), the limit allows read (1).
    expect(reach(page, 'cell-key-a:a')).toBe('3 1 1');
    expect(part(page, 'cell-key-a:a')).toContain('Olvasás, a beállítás Küldés');
    expect(reach(page, 'cell-key-a:b')).toBe('0 1 0');
    expect(page).toMatch(/data-part="cell-key-a:b"\s+class="off"/);
    expect(page).toContain('<table role="table" class="accounts-2">');
    expect(page).not.toContain('style=');
  });

  it('the /mcp row follows the limits', async () => {
    const { test, cookie } = await setup();
    test.main.registry.setLimit('a', 'send');

    const page = await overview(test, cookie);

    expect(reach(page, 'all-a')).toBe('3 3 3');
    expect(reach(page, 'all-b')).toBe('1 3 1');
    expect(reach(page, 'limit-a')).toBe('3 3 3');
    expect(part(page, 'limit-a')).toContain('küldés előtt kérdez');
    expect(part(page, 'limit-b')).not.toContain('küldés előtt kérdez');
  });

  it('changing a cell applies to the next MCP call', async () => {
    const { test, cookie } = await setup();
    const token = accessTokenFor(test.main.tokens, `${PUBLIC_URL.origin}/mcp/a`);
    expect(await listAccounts(test, '/mcp/a', token)).toEqual(['a']);

    const response = await setCell(test, cookie, '/endpoints/key-a/access/b', 'read');

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(await listAccounts(test, '/mcp/a', token)).toEqual(['a', 'b']);
    const page = await overview(test, cookie);
    expect(toast(page)).toContain(texts.hu.tAccess('a', 'b', 'Olvasás'));
  });

  it('says what a change did, marks the cell and shows the message once', async () => {
    const { test, cookie } = await setup();
    grantFor(test, CONNECTOR_ID, '/mcp/a');
    await setCell(test, cookie, '/endpoints/key-a/access/a', 'none');
    expect(own(test, 'key-a', 'a')).toBeUndefined();

    const page = await overview(test, cookie);

    expect(toast(page)).toContain(texts.hu.tNothing('a'));
    expect(toast(page)).toContain(texts.hu.tApplies(['Claude']));
    expect(undoToken(page)).not.toBe('');
    expect(part(page, 'cell-key-a:a')).toContain('class="cell changed"');
    const again = await overview(test, cookie);
    expect(toast(again).trim()).toBe('');
    expect(again).not.toContain('cell changed');
  });

  it('a limit change marks every endpoint it moves', async () => {
    const { test, cookie } = await setup();
    test.main.registry.setAccess('key-b', 'a', 'send');

    await setCell(test, cookie, '/accounts/a/limit', 'draft');

    expect(limitOf(test, 'a')).toBe('draft');
    const page = await overview(test, cookie);
    // /mcp and /mcp/b move; /mcp/a stays at its own read.
    expect(toast(page)).toContain(texts.hu.tLimit('a', 'Piszkozat', 2));
    expect(part(page, 'limit-a')).toContain('class="cell changed"');
    expect(part(page, 'cell-key-b:a')).toContain('class="cell changed"');
    expect(part(page, 'cell-key-a:a')).not.toContain('cell changed');
  });

  it('setting the level it already has is not a change', async () => {
    const { test, cookie } = await setup();
    for (const [path, level] of [
      ['/endpoints/key-a/access/a', 'read'],
      ['/endpoints/key-a/access/b', 'none'],
      ['/accounts/a/limit', 'read'],
    ] as const) {
      const response = await setCell(test, cookie, path, level);
      expect(response.status).toBe(303);
    }

    const page = await overview(test, cookie);
    expect(toast(page).trim()).toBe('');
    expect(test.records.filter(({ event }) => event === 'admin_change')).toEqual([]);
  });

  it('undo restores the level once, and not over a later change', async () => {
    const { test, cookie } = await setup();
    const undo = (token: string) => test.post('/undo', { token }, cookie);
    const refused = async (): Promise<boolean> =>
      toast(await overview(test, cookie)).includes(texts.hu.tUndoRefused);

    new ConfigStore(test.main.db).setEndpointFilter('key-a', 'a', BROKEN_JSON);
    await setCell(test, cookie, '/endpoints/key-a/access/a', 'none');
    const first = undoToken(await overview(test, cookie));
    expect((await undo(first)).status).toBe(303);
    expect(own(test, 'key-a', 'a')).toBe('read');
    // The filter outlives both changes (D95).
    const filters = test.main.registry.current().byPath.get('/mcp/a')?.ownFilters;
    expect(filters?.get('a')?.json).toBe(BROKEN_JSON);
    const restored = await overview(test, cookie);
    expect(toast(restored)).toContain(texts.hu.tAccess('a', 'a', 'Olvasás'));
    expect(undoToken(restored)).toBe('');

    test.main.registry.setAccess('key-a', 'a', null);
    await undo(first);
    expect(await refused()).toBe(true);
    expect(own(test, 'key-a', 'a')).toBeUndefined();

    // A cell changed again elsewhere.
    await setCell(test, cookie, '/endpoints/key-a/access/a', 'draft');
    const second = undoToken(await overview(test, cookie));
    test.main.registry.setAccess('key-a', 'a', 'send');
    await undo(second);
    expect(await refused()).toBe(true);
    expect(own(test, 'key-a', 'a')).toBe('send');

    // The same for a limit, and an older token does not use up the newer one.
    await setCell(test, cookie, '/accounts/a/limit', 'send');
    const third = undoToken(await overview(test, cookie));
    await undo(second);
    expect(await refused()).toBe(true);
    await undo(third);
    expect(limitOf(test, 'a')).toBe('read');

    await setCell(test, cookie, '/accounts/a/limit', 'draft');
    const fourth = undoToken(await overview(test, cookie));
    test.main.registry.setLimit('a', 'send');
    await undo(fourth);
    expect(await refused()).toBe(true);
    expect(limitOf(test, 'a')).toBe('send');
  });

  it('refuses to undo a change of something that was deleted', async () => {
    const { test, cookie } = await setup();
    await setCell(test, cookie, '/endpoints/key-a/access/a', 'none');
    const token = undoToken(await overview(test, cookie));
    test.main.registry.deleteEndpoint('key-a');

    expect((await test.post('/undo', { token }, cookie)).status).toBe(303);
    expect(toast(await overview(test, cookie))).toContain(texts.hu.tUndoRefused);
  });

  it('an unknown level, account or endpoint answers 404 and changes nothing', async () => {
    const { test, cookie } = await setup();
    const before = test.main.registry.current();
    for (const [path, level] of [
      ['/endpoints/key-a/access/a', 'admin'],
      ['/endpoints/key-a/access/nobody', 'read'],
      ['/endpoints/nothing/access/a', 'read'],
      // The built-in /mcp has no level of its own.
      ['/endpoints/mcp/access/a', 'none'],
      ['/accounts/a/limit', 'none'],
      ['/accounts/nobody/limit', 'read'],
      ['/clients/nothing/revoke', ''],
    ] as const) {
      expect((await setCell(test, cookie, path, level)).status, path).toBe(404);
    }
    expect((await test.post('/endpoints/key-a/access/a', {}, cookie)).status).toBe(404);
    expect(test.main.registry.current()).toBe(before);
    expect(test.records.filter(({ event }) => event === 'admin_change')).toEqual([]);
  });

  it('revoking a client ends its access', async () => {
    const { test, cookie } = await setup();
    const token = accessTokenFor(test.main.tokens, `${PUBLIC_URL.origin}/mcp/a`);
    const [live] = test.main.registry.liveGrants('key-a');
    const id = live?.id ?? '';
    const before = await overview(test, cookie);
    expect(part(before, 'signed-key-a')).toContain(`action="/clients/${id}/revoke"`);
    expect(part(before, 'signed-key-a')).toContain('Claude Code');

    const response = await test.post(`/clients/${id}/revoke`, { back: '/' }, cookie);

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    await expect(test.main.tokens.verifyAccessToken(token)).rejects.toThrow();
    const after = await overview(test, cookie);
    expect(toast(after)).toContain(texts.hu.tRevoked('Claude Code', '/mcp/a'));
    expect(after).not.toContain(id);
    expect((await test.post(`/clients/${id}/revoke`, {}, cookie)).status).toBe(404);
  });

  it('revoking returns to the page it came from, and never elsewhere', async () => {
    const { test, cookie } = await setup();
    const first = grantFor(test, CONNECTOR_ID, '/mcp');
    const second = grantFor(test, CONNECTOR_ID, '/mcp/b');

    const back = await test.post(`/clients/${first}/revoke`, { back: '/endpoints/key-b' }, cookie);
    const away = await test.post(`/clients/${second}/revoke`, { back: '//example.org' }, cookie);

    expect(back.headers.get('location')).toBe('/endpoints/key-b');
    expect(away.headers.get('location')).toBe('/');
  });

  it('names the two Claude clients and shows the host of any other', () => {
    expect(clientName(CONNECTOR_ID)).toBe('Claude');
    expect(clientName(CLAUDE_CODE_ID)).toBe('Claude Code');
    expect(clientName('https://client.example.com/metadata')).toBe('client.example.com');
    expect(clientName('not a url')).toBe('not a url');
  });

  it('says "in the last hour" under an hour', () => {
    const at = (now: number) => render([accountRow('a')], [], new Map([['mcp', [grant()]]]), now);
    expect(at(59 * 60_000)).toContain('used in the last hour');
    expect(at(120 * 60_000)).toContain('used 2 h ago');
  });

  it('without accounts it leads to adding one', () => {
    const page = render([]);
    expect(page).toContain('No account yet');
    expect(page).toContain('href="/accounts/new"');
    expect(page).not.toContain('<table');
  });

  it('sizes the board by the number of accounts and keeps the ids apart', () => {
    const accounts = Array.from({ length: 13 }, (_, i) => accountRow(`n${String(i)}`));
    const page = render(accounts, [endpointRow('a'), endpointRow('a-b')]);
    expect(page).toContain('class="accounts-many"');
    expect(page).toContain('Reaches no account');
    const ids = [...page.matchAll(/ id="([^"]*)"/g)].map((match) => match[1] ?? '');
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => /[\s"']/.test(id))).toEqual([]);
  });

  it('keeps ids and addresses valid for an odd key', () => {
    const key = 'a b"c';
    const page = render([accountRow(key, { id: 'odd', name: 'Odd' })], [endpointRow('e')]);
    expect(page).toContain('id="cell-key-e:a%20b%22c"');
    expect(page).toContain('action="/accounts/a%20b%22c/limit"');
  });

  it('marks an account whose last test failed', () => {
    const failed = render([accountRow('a', { test: { result: 'rejected', at: 0 } })]);
    const fine = render([accountRow('a', { test: { result: 'ok', at: 0 } })]);
    expect(failed).toContain('not connected');
    expect(fine).not.toContain('not connected');
  });

  it('logs the change without values', async () => {
    const { test, cookie } = await setup();
    const id = grantFor(test, CONNECTOR_ID, '/mcp');
    await setCell(test, cookie, '/accounts/a/limit', 'send');
    await setCell(test, cookie, '/endpoints/key-a/access/a', 'none');
    const token = undoToken(await overview(test, cookie));
    await test.post('/undo', { token }, cookie);
    await test.post(`/clients/${id}/revoke`, {}, cookie);

    expect(test.records.filter(({ event }) => event === 'admin_change')).toEqual([
      { event: 'admin_change', action: 'limit_set', target: 'a', fields: ['limit'] },
      { event: 'admin_change', action: 'access_set', target: 'key-a', fields: ['access'] },
      { event: 'admin_change', action: 'access_undone', target: 'key-a', fields: ['access'] },
      { event: 'admin_change', action: 'client_revoked', target: 'mcp', fields: [] },
    ]);
  });

  it('answers in the language of the cookie', async () => {
    const { test, cookie } = await setup();
    const english = `${cookie}; ${cookieOf(await test.post('/language', { lang: 'en' }))}`;
    await setCell(test, english, '/endpoints/key-a/access/a', 'none');
    expect(toast(await overview(test, english))).toContain(texts.en.tNothing('a'));
  });

  it('escapes names, addresses and client ids', () => {
    const hostile = '<img src=x onerror="a()">';
    const page = render(
      [accountRow('a', { name: hostile, address: `"><script>@example.org` })],
      [{ ...endpointRow('e', { a: 'read' }), name: hostile }],
      new Map([['key-e', [grant({ clientId: hostile })]]]),
    );
    expect(page).not.toContain('<img');
    expect(page).not.toContain('"><script>');
    expect(page).toContain('&lt;img src=x onerror=&quot;a()&quot;&gt;');
  });
});
