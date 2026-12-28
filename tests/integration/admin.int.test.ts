import { SeenLabels } from '../../src/filter/seen-labels.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { goneConnectionKeys } from '../../src/config/snapshot.js';
import type { ImapClient } from '../../src/imap/client.js';
import { ImapPool } from '../../src/imap/pool.js';
import { mailAccess } from '../../src/mail/access.js';
import { ConnectionTester } from '../../src/mail/connection-test.js';
import { createAdminTest, formOf, type AdminTest } from '../unit/admin-fixture.js';
import { accessTokenFor, createTestApp, PUBLIC_URL } from '../unit/auth-fixture.js';
import { GREENMAIL_PASSWORD, plainConnector, plainLogins } from './greenmail-client.js';
import { seed, startGreenMail, type GreenMail } from './greenmail.js';
import { OwnDrafts } from '../../src/store/own-drafts.js';
import type { AppOptions } from '../../src/http/app.js';
import { noIndex } from '../unit/index-fixture.js';

/**
 * The admin interface and the MCP side on one registry, against a mail server: the parts wired as in
 * main.ts, with plaintext logins in place of the TLS ones.
 */

/** Not the AI id, so an id that carried the AI id would not survive a rename. */
const KEY = 'acct-alice';
const ACCOUNT_PATH = `/accounts/${KEY}`;
/** The endpoint createTestApp makes for the account, with the key and the slug from its AI id. */
const ENDPOINT_PATH = '/mcp/test';
const CELL_PATH = `/endpoints/key-test/access/${KEY}`;
const WRONG_PASSWORD = 'wrong password';

let gm: GreenMail;

beforeAll(async () => {
  gm = await startGreenMail();
  await seed(gm);
});

afterAll(async () => {
  await gm.container.stop();
});

let admin: AdminTest;
let cookie: string;
let pool: ImapPool;
let tester: ConnectionTester;
let client: Client;
/** Every IMAP connection the pool opened. */
let connections: ImapClient[];

beforeEach(async () => {
  connections = [];
  // The pool needs the registry's passwords and the app needs the pool: hence the late binding.
  const late: { depsFor?: AppOptions['depsFor'] } = {};
  const main = createTestApp(
    PUBLIC_URL,
    [{ ...gm.account, key: KEY, connectionKey: KEY, level: 'draft' }],
    (snapshot, endpoint) => {
      if (late.depsFor === undefined) throw new Error('not wired yet');
      return late.depsFor(snapshot, endpoint);
    },
  );
  const connect = plainConnector((account) =>
    Promise.resolve({ password: main.registry.secretFor(account).value }),
  );
  pool = new ImapPool(async (account) => {
    const connection = await connect(account);
    connections.push(connection);
    return connection;
  });
  late.depsFor = mailAccess(
    pool,
    gm.send,
    () => undefined,
    new OwnDrafts(main.db, main.now),
    main.now,
    noIndex,
    new SeenLabels(),
  );
  main.registry.onChange((change) => {
    for (const key of goneConnectionKeys(change.previous, change.current)) pool.retire(key);
  });
  tester = new ConnectionTester({ ...plainLogins, clock: main.now });
  admin = createAdminTest(undefined, false, { main, tester });
  cookie = await admin.signIn();
  // The fixture's password is not GreenMail's.
  await savePassword(GREENMAIL_PASSWORD);

  const token = accessTokenFor(main.tokens, `${PUBLIC_URL.origin}${ENDPOINT_PATH}`);
  client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(ENDPOINT_PATH, PUBLIC_URL), {
      fetch: main.fetch,
      authProvider: { token: () => Promise.resolve(token) },
    }),
  );
});

afterEach(async () => {
  await client.close();
  await pool.closeAll();
  admin.main.db.close();
});

/** The account form as the admin shows it now. */
async function accountForm(): Promise<Record<string, string>> {
  const response = await admin.request(ACCOUNT_PATH, { cookie });
  expect(response.status).toBe(200);
  return formOf(await response.text());
}

/** Posts the account form, which has to save it. */
async function save(form: Record<string, string>): Promise<void> {
  const response = await admin.post(ACCOUNT_PATH, form, cookie);
  expect(response.status, await response.text()).toBe(303);
}

async function savePassword(password: string): Promise<void> {
  await save({ ...(await accountForm()), password });
  expect(admin.main.registry.current().accounts[0]?.test?.result).toBe('ok');
}

/** A password the server refuses is only saved with "Save anyway", after the failed test. */
async function saveWrongPassword(): Promise<void> {
  const refused = await admin.post(
    ACCOUNT_PATH,
    { ...(await accountForm()), password: WRONG_PASSWORD },
    cookie,
  );
  expect(refused.status).toBe(422);
  await save({ ...formOf(await refused.text()), anyway: '1' });
  expect(admin.main.registry.current().accounts[0]?.test?.result).toBe('rejected');
}

async function call(
  name: string,
  args: Record<string, string> = {},
): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  const content = z.array(z.object({ text: z.string() })).parse(result.content);
  return { isError: result.isError === true, text: content[0]?.text ?? '' };
}

const searchResult = z.object({
  messages: z.array(z.object({ id: z.string(), subject: z.string() })),
  errors: z.array(z.object({ code: z.string(), message: z.string() })),
});

const search = async (): Promise<z.infer<typeof searchResult>> =>
  searchResult.parse(JSON.parse((await call('search')).text));

const toolNames = async (): Promise<string[]> =>
  (await client.listTools()).tools.map(({ name }) => name);

describe('admin changes against a mail server', () => {
  it('tests a connection with the right and the wrong password', async () => {
    const account = admin.main.registry.current().mailAccounts.get(KEY);
    if (account === undefined) throw new Error('no such account');

    expect(await tester.test(account, { password: GREENMAIL_PASSWORD })).toEqual({ result: 'ok' });
    expect(await tester.test(account, { password: WRONG_PASSWORD })).toEqual({
      result: 'rejected',
      server: 'imap',
    });
  });

  it('a change in the interface is seen by the next MCP call', async () => {
    expect(await toolNames()).toContain('create_draft');

    expect((await admin.post(CELL_PATH, { level: 'read' }, cookie)).status).toBe(303);
    expect(await toolNames()).not.toContain('create_draft');

    expect((await admin.post(CELL_PATH, { level: 'draft' }, cookie)).status).toBe(303);
    expect(await toolNames()).toContain('create_draft');
  });

  it('reads a message by its old id after the account was renamed', async () => {
    const [newest] = (await search()).messages;
    if (newest === undefined) throw new Error('seed missing');

    await save({ ...(await accountForm()), id: 'renamed' });
    expect((await call('list_accounts')).text).toContain('"renamed"');

    const read = await call('get_message', { messageId: newest.id });
    expect(read.isError, read.text).toBe(false);
    expect(read.text).toContain(newest.subject);
  });

  it('a corrected password works at once after a refused login', async () => {
    expect((await search()).messages).not.toEqual([]);
    const [first] = connections;

    await saveWrongPassword();
    // The connection of the old password does not stay open.
    await vi.waitFor(() => {
      expect(first?.usable).toBe(false);
    });
    expect((await search()).errors).toMatchObject([{ code: 'connection_failed' }]);
    // The pool now waits before it tries this password again.
    expect((await search()).errors[0]?.message).toContain('not retrying');

    await savePassword(GREENMAIL_PASSWORD);
    const after = await search();
    expect(after.errors).toEqual([]);
    expect(after.messages).not.toEqual([]);
  });
});
