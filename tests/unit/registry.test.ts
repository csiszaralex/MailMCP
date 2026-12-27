import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GMAIL_IMAP, GMAIL_SMTP } from '../../src/config/load.js';
import { NAME_MAX_CHARS } from '../../src/config/names.js';
import {
  accountRevision,
  CONNECTION_FIELDS,
  endpointRevision,
  Registry,
  type AccountInput,
  type EndpointInput,
  type FilterInput,
  type Result,
} from '../../src/config/registry.js';
import {
  BUILT_IN_ENDPOINT_KEY,
  type AccountFilter,
  type Snapshot,
} from '../../src/config/snapshot.js';
import type { AccessLevel, Account, Secret } from '../../src/config/types.js';
import { ConfigStore, type AccountRow } from '../../src/store/config-store.js';
import { GrantStore } from '../../src/store/grant-store.js';
import { DATA_KEY_BYTES, SecretBox } from '../../src/store/secret-box.js';
import { MAX_CONDITIONS, type FilterRule } from '../../src/filter/rule.js';
import { OwnDrafts } from '../../src/store/own-drafts.js';
import {
  accountRow,
  BROKEN_JSON,
  EMPTY_RULE,
  endpointRow,
  ruleFrom,
  storedRule,
} from './config-row-fixture.js';
import { openCurrent } from './store-fixture.js';

const PUBLIC_URL = new URL('https://mail.example.com');
const NOW = 1_000_000;
const PASSWORD = 'invented first password';
const NEW_PASSWORD = 'invented second password';
const TEST_OK = { result: 'ok', at: 5 } as const;
const TEST_BAD = { result: 'rejected', at: 6 } as const;

let db: DatabaseSync;
let store: ConfigStore;
let grants: GrantStore;
let registry: Registry;
let logged: Error[];

const box = new SecretBox(randomBytes(DATA_KEY_BYTES));

function openRegistry(): Registry {
  return new Registry({
    db,
    box,
    publicUrl: PUBLIC_URL,
    clock: () => NOW,
    logError: (err) => logged.push(err),
  });
}

beforeEach(() => {
  db = openCurrent();
  store = new ConfigStore(db);
  grants = new GrantStore(db);
  logged = [];
  registry = openRegistry();
});

afterEach(() => {
  db.close();
});

function input(id: string, overrides: Partial<AccountInput> = {}): AccountInput {
  return {
    id,
    name: `Name ${id}`,
    address: `${id}@example.org`,
    username: `login-${id}`,
    provider: 'imap',
    imap: { host: 'imap.example.org', port: 993 },
    smtp: { host: 'smtp.example.org', port: 465 },
    description: undefined,
    signature: undefined,
    limit: 'read',
    askBeforeSend: true,
    filter: 'keep',
    ...overrides,
  };
}

function endpoint(
  slug: string,
  access: Record<string, AccessLevel> = {},
  filters: Record<string, FilterInput> = {},
): EndpointInput {
  return {
    slug,
    name: `Name ${slug}`,
    access: new Map(Object.entries(access)),
    filters: new Map(Object.entries(filters)),
  };
}

/** An app password as the form gives it. */
const typed = (value: string): Secret => ({ auth: 'password', value });

function saved(result: Result<string>): string {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.errors)}`);
  return result.value;
}

const add = (id: string, overrides: Partial<AccountInput> = {}): string =>
  saved(registry.saveAccount(null, input(id, overrides), typed(PASSWORD), null, undefined));

const addEndpoint = (slug: string, access: Record<string, AccessLevel> = {}): string =>
  saved(registry.saveEndpoint(null, endpoint(slug, access), undefined));

function mailAccount(key: string, snapshot = registry.current()): Account {
  const account = snapshot.mailAccounts.get(key);
  if (account === undefined) throw new Error('no such account');
  return account;
}

function row(key: string): AccountRow | undefined {
  return store.accounts().find((account) => account.key === key);
}

/** Every table a change can write, as stored. */
const stored = (): object =>
  [
    'accounts',
    'endpoints',
    'endpoint_access',
    'endpoint_filters',
    'own_drafts',
    'settings',
    'grants',
  ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());

const levelsAt = (path: string): Record<string, AccessLevel> =>
  Object.fromEntries(
    (registry.current().byPath.get(path)?.accounts ?? []).map((a) => [a.id, a.level]),
  );

const resourceOf = (slug: string): string => `https://mail.example.com/mcp/${slug}`;

/** A sign-in on an endpoint; without a refresh token its code was not redeemed yet. */
function signIn(id: string, resource: string, refreshToken = true): void {
  grants.insertGrant({
    id,
    clientId: 'https://client.example.com/id',
    resource,
    scope: '',
    createdAt: 1,
    lastUsedAt: 1,
  });
  if (refreshToken) {
    grants.insertToken({ hash: `h-${id}`, grantId: id, kind: 'refresh', expiresAt: NOW + 1 });
  }
}

const isRevoked = (id: string): boolean => grants.findGrant(id)?.revokedAt === NOW;

/** One change per connection field, against input(). */
const CHANGED: Record<(typeof CONNECTION_FIELDS)[number], Partial<Omit<AccountInput, 'filter'>>> = {
  address: { address: 'other@example.org' },
  provider: { provider: 'gmail' },
  username: { username: 'other' },
  imapHost: { imap: { host: 'imap.example.com', port: 993 } },
  imapPort: { imap: { host: 'imap.example.org', port: 1993 } },
  smtpHost: { smtp: { host: 'smtp.example.com', port: 465 } },
  smtpPort: { smtp: { host: 'smtp.example.org', port: 587 } },
};

describe('Registry snapshots', () => {
  it('a request that kept the old snapshot sees the old account; the next one sees the new', () => {
    const key = add('shop');
    const old = registry.current();
    saved(registry.saveAccount(key, input('shop', { limit: 'send' }), undefined, null, undefined));
    expect(old.byPath.get('/mcp')?.accounts[0]?.level).toBe('read');
    expect(mailAccount(key, old).level).toBe('read');
    expect(levelsAt('/mcp')).toEqual({ shop: 'send' });
  });

  it('starts with what the database holds', () => {
    store.insertAccount(accountRow('a'));
    store.insertEndpoint(endpointRow('x', { a: 'read' }));
    registry = openRegistry();
    expect(levelsAt('/mcp/x')).toEqual({ a: 'read' });
  });

  it('a failing write leaves snapshot and database as they were', () => {
    const key = add('shop');
    const endpointKey = addEndpoint('office', { [key]: 'read' });
    signIn('g', resourceOf('office'), false);
    const listener = vi.fn();
    registry.onChange(listener);
    const before = { snapshot: registry.current(), rows: stored() };
    // Fails after the grants were revoked and the endpoint itself was written.
    db.exec(`CREATE TRIGGER broken BEFORE INSERT ON endpoint_access
             BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
    expect(() =>
      registry.saveEndpoint(endpointKey, endpoint('moved', { [key]: 'draft' }), undefined),
    ).toThrow('disk trouble');
    expect(stored()).toEqual(before.rows);
    expect(registry.current()).toBe(before.snapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it('a snapshot that cannot be built undoes the write', () => {
    const key = add('shop');
    const other = add('other');
    db.prepare("UPDATE accounts SET mailboxes = '{' WHERE key = ?").run(other);
    const before = { snapshot: registry.current(), rows: stored() };
    // Deleting reads no account row before it writes, so only the snapshot can fail.
    expect(() => registry.deleteAccount(key)).toThrow('mailboxes');
    expect(stored()).toEqual(before.rows);
    expect(registry.current()).toBe(before.snapshot);
  });

  it('tells the listeners after the swap, with both snapshots, and only about changes', () => {
    const seen: { previous: Snapshot; current: Snapshot; live: Snapshot }[] = [];
    registry.onChange((change) => seen.push({ ...change, live: registry.current() }));
    const first = registry.current();
    const key = add('shop');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.previous).toBe(first);
    expect(seen[0]?.current).toBe(registry.current());
    expect(seen[0]?.live).toBe(registry.current());

    registry.saveAccount(null, input('shop'), typed(PASSWORD), null, undefined);
    registry.checkAccount(key, input('new'), undefined, undefined);
    registry.deleteAccount('gone');
    registry.deleteEndpoint('gone');
    expect(seen).toHaveLength(1);
  });

  it('a failing listener does not fail the save', () => {
    const after = vi.fn();
    registry.onChange(() => {
      throw new TypeError('listener trouble');
    });
    registry.onChange(after);
    const key = add('shop');
    expect(registry.current().mailAccounts.has(key)).toBe(true);
    expect(logged.map((err) => err.name)).toEqual(['TypeError']);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('a failing logger neither fails the save nor skips a listener', () => {
    registry = new Registry({
      db,
      box,
      publicUrl: PUBLIC_URL,
      clock: () => NOW,
      logError: () => {
        throw new Error('logger trouble');
      },
    });
    const after = vi.fn();
    registry.onChange(() => {
      throw new TypeError('listener trouble');
    });
    registry.onChange(after);
    const key = add('shop');
    expect(row(key)).toBeDefined();
    expect(after).toHaveBeenCalledTimes(1);
  });
});

describe('Registry passwords', () => {
  it('an old account object opens the old password, never the new one', () => {
    const key = add('shop');
    const old = mailAccount(key);
    const moved = input('shop', { imap: { host: 'imap.example.com', port: 993 } });
    saved(registry.saveAccount(key, moved, typed(NEW_PASSWORD), null, undefined));
    expect(old.imap.host).toBe('imap.example.org');
    expect(registry.secretFor(old)).toEqual(typed(PASSWORD));
    expect(registry.secretFor(mailAccount(key))).toEqual(typed(NEW_PASSWORD));
    expect(mailAccount(key).connectionKey).not.toBe(old.connectionKey);

    registry.deleteAccount(key);
    expect(registry.secretFor(old)).toEqual(typed(PASSWORD));
  });

  it('refuses an account object that is not from a snapshot, and names nothing', () => {
    const key = add('shop');
    const copy = { ...mailAccount(key) };
    expect(() => registry.secretFor(copy)).toThrow(
      /^No secret is stored for this account object\.$/,
    );
  });

  it('keeps no password in a snapshot in the clear', () => {
    add('shop');
    const { accounts, mailAccounts, endpoints } = registry.current();
    const text = JSON.stringify([accounts, [...mailAccounts.values()], endpoints]);
    expect(text).not.toContain(PASSWORD);
    expect(Buffer.from(store.accounts()[0]?.sealedSecret ?? []).includes(PASSWORD)).toBe(false);
  });

  it('the connection is these seven fields', () => {
    expect([...CONNECTION_FIELDS].sort()).toEqual([
      'address',
      'imapHost',
      'imapPort',
      'provider',
      'smtpHost',
      'smtpPort',
      'username',
    ]);
  });

  it.each(CONNECTION_FIELDS)('asks for the password again when %s changes', (field) => {
    const key = add('shop');
    const rows = stored();
    const changed = input('shop', CHANGED[field]);
    const refused = registry.saveAccount(key, changed, undefined, null, undefined);
    expect(refused).toEqual({ ok: false, errors: { password: 'password_again' } });
    expect(registry.saveAccount(key, changed, typed(''), null, undefined)).toEqual(refused);
    expect(registry.checkAccount(key, changed, undefined, undefined)).toEqual({
      password: 'password_again',
    });
    expect(stored()).toEqual(rows);

    expect(registry.checkAccount(key, changed, 'password', undefined)).toEqual({});
    const result = registry.saveAccount(key, changed, typed(NEW_PASSWORD), null, undefined);
    expect(result).toMatchObject({ ok: true, value: key });
    expect(result.ok && result.changed).toEqual(expect.arrayContaining([field, 'password']));
    expect(registry.secretFor(mailAccount(key))).toEqual(typed(NEW_PASSWORD));
  });

  it('keeps the saved password when only name, id, signature or limit changes', () => {
    const key = saved(
      registry.saveAccount(null, input('shop'), typed(PASSWORD), TEST_OK, undefined),
    );
    const { connectionKey } = mailAccount(key);
    const changes = {
      name: 'New',
      id: 'new',
      signature: 'Best',
      limit: 'send',
      description: 'Orders',
      askBeforeSend: false,
    } as const;
    const result = registry.saveAccount(key, input('shop', changes), undefined, null, undefined);
    expect(result.ok && [...result.changed].sort()).toEqual(Object.keys(changes).sort());
    expect(mailAccount(key)).toMatchObject({ connectionKey, name: 'New', id: 'new' });
    expect(registry.secretFor(mailAccount(key))).toEqual(typed(PASSWORD));
    expect(row(key)?.test).toEqual(TEST_OK);
  });

  it('ignores a test result that comes without a password', () => {
    const key = saved(
      registry.saveAccount(null, input('shop'), typed(PASSWORD), TEST_OK, undefined),
    );
    for (const secret of [undefined, typed('')]) {
      saved(registry.saveAccount(key, input('shop'), secret, TEST_BAD, undefined));
      expect(row(key)?.test).toEqual(TEST_OK);
    }
  });

  it('seals a typed password anew, also the same one, and drops the old test', () => {
    const key = saved(
      registry.saveAccount(null, input('shop'), typed(PASSWORD), TEST_OK, undefined),
    );
    const { connectionKey } = mailAccount(key);
    expect(registry.saveAccount(key, input('shop'), typed(PASSWORD), null, undefined)).toEqual({
      ok: true,
      value: key,
      changed: ['password'],
    });
    expect(mailAccount(key).connectionKey).not.toBe(connectionKey);
    expect(row(key)?.test).toBeNull();
    saved(registry.saveAccount(key, input('shop'), typed(PASSWORD), TEST_BAD, undefined));
    expect(row(key)?.test).toEqual(TEST_BAD);
  });

  it('setTest ignores the result of a connection that changed meanwhile', () => {
    const key = add('shop');
    const { connectionKey } = mailAccount(key);
    expect(registry.setTest(key, connectionKey, TEST_BAD)).toBe(true);
    expect(registry.current().accounts[0]?.test).toEqual(TEST_BAD);

    saved(registry.saveAccount(key, input('shop'), typed(NEW_PASSWORD), TEST_OK, undefined));
    expect(registry.setTest(key, connectionKey, TEST_BAD)).toBe(false);
    expect(row(key)?.test).toEqual(TEST_OK);
    expect(registry.setTest('gone', connectionKey, TEST_BAD)).toBe(false);
  });
});

describe('Registry sign-in with Google', () => {
  const token = (value: string): Secret => ({ auth: 'google', value });
  const FIRST_TOKEN = token('invented first token');
  const NEXT_TOKEN = token('invented next token');
  const gmail = (overrides: Partial<AccountInput> = {}): AccountInput =>
    input('shop', { provider: 'gmail', ...overrides });
  const addGoogle = (): string =>
    saved(registry.saveAccount(null, gmail(), FIRST_TOKEN, TEST_OK, undefined));

  it('keeps the token as the secret of the account', () => {
    const key = addGoogle();
    expect(mailAccount(key).auth).toBe('google');
    expect(row(key)).toMatchObject({ auth: 'google', signInNeeded: false, test: TEST_OK });
    expect(registry.secretFor(mailAccount(key))).toEqual(FIRST_TOKEN);

    // Another field needs no new sign-in.
    const renamed = gmail({ name: 'New' });
    expect(registry.saveAccount(key, renamed, undefined, null, undefined)).toEqual({
      ok: true,
      value: key,
      changed: ['name'],
    });
    expect(registry.secretFor(mailAccount(key))).toEqual(FIRST_TOKEN);
  });

  it('switches between the two ways, and an old account object keeps its own', () => {
    const key = saved(registry.saveAccount(null, gmail(), typed(PASSWORD), null, undefined));
    const withPassword = mailAccount(key);
    saved(registry.saveAccount(key, gmail(), FIRST_TOKEN, null, undefined));
    const withGoogle = mailAccount(key);
    expect(registry.secretFor(withPassword)).toEqual(typed(PASSWORD));
    expect(registry.secretFor(withGoogle)).toEqual(FIRST_TOKEN);

    saved(registry.saveAccount(key, gmail(), typed(NEW_PASSWORD), null, undefined));
    expect(mailAccount(key).auth).toBe('password');
    expect(registry.secretFor(mailAccount(key))).toEqual(typed(NEW_PASSWORD));
    expect(registry.secretFor(withGoogle)).toEqual(FIRST_TOKEN);
  });

  it('is refused for an account that is not Gmail', () => {
    const errors = { password: 'password_again' };
    const imap = add('imap');
    const rows = stored();
    for (const [key, id] of [
      [null, 'shop'],
      [imap, 'imap'],
    ] as const) {
      expect(registry.checkAccount(key, input(id), 'google', undefined)).toEqual(errors);
      expect(registry.saveAccount(key, input(id), FIRST_TOKEN, null, undefined)).toEqual({
        ok: false,
        errors,
      });
    }
    expect(stored()).toEqual(rows);
  });

  it.each<[string, Partial<AccountInput>]>([
    ['type', { provider: 'imap' }],
    ['address', { address: 'other@example.org' }],
    ['user name', { username: 'other' }],
  ])('needs a new secret when the %s changes', (_field, change) => {
    const key = addGoogle();
    const errors = { password: 'password_again' };
    expect(registry.checkAccount(key, gmail(change), undefined, undefined)).toEqual(errors);
    expect(registry.saveAccount(key, gmail(change), undefined, null, undefined)).toEqual({
      ok: false,
      errors,
    });
    saved(registry.saveAccount(key, gmail(change), typed(PASSWORD), null, undefined));
    expect(registry.secretFor(mailAccount(key))).toEqual(typed(PASSWORD));
  });

  it('remembers that a sign-in is needed until there is a new secret', () => {
    const key = addGoogle();
    expect(registry.isSignInNeeded(mailAccount(key))).toBe(false);
    expect(registry.markSignInNeeded(mailAccount(key))).toBe(true);
    expect(registry.isSignInNeeded(mailAccount(key))).toBe(true);
    expect(row(key)?.signInNeeded).toBe(true);
    // The test result is another matter (D83).
    expect(row(key)?.test).toEqual(TEST_OK);

    saved(registry.saveAccount(key, gmail({ name: 'New' }), undefined, null, undefined));
    registry.setLimit(key, 'send');
    registry.setTest(key, mailAccount(key).connectionKey, TEST_OK);
    expect(registry.isSignInNeeded(mailAccount(key))).toBe(true);
    registry = openRegistry();
    expect(registry.isSignInNeeded(mailAccount(key))).toBe(true);

    for (const secret of [NEXT_TOKEN, typed(PASSWORD)]) {
      registry.markSignInNeeded(mailAccount(key));
      saved(registry.saveAccount(key, gmail(), secret, null, undefined));
      expect(registry.isSignInNeeded(mailAccount(key))).toBe(false);
      expect(row(key)?.signInNeeded).toBe(false);
    }
  });

  it('a late failure of the old token does not mark the account that signed in again', () => {
    const key = addGoogle();
    const old = mailAccount(key);
    saved(registry.saveAccount(key, gmail(), NEXT_TOKEN, null, undefined));
    const listener = vi.fn();
    registry.onChange(listener);
    const rows = stored();
    expect(registry.markSignInNeeded(old)).toBe(false);
    expect(registry.isSignInNeeded(mailAccount(key))).toBe(false);
    expect(stored()).toEqual(rows);
    expect(listener).not.toHaveBeenCalled();

    // Nor does the mark of the new one count for the old one.
    registry.markSignInNeeded(mailAccount(key));
    expect(registry.isSignInNeeded(old)).toBe(false);
    registry.deleteAccount(key);
    expect(registry.markSignInNeeded(old)).toBe(false);
    expect(registry.isSignInNeeded(old)).toBe(false);
  });

  it('marks an account that was only renamed meanwhile, and tells the listeners once', () => {
    const key = addGoogle();
    const old = mailAccount(key);
    saved(registry.saveAccount(key, gmail({ name: 'New' }), undefined, null, undefined));
    const listener = vi.fn();
    registry.onChange(listener);
    expect(registry.markSignInNeeded(old)).toBe(true);
    expect(registry.markSignInNeeded(old)).toBe(true);
    expect(registry.isSignInNeeded(mailAccount(key))).toBe(true);
    expect(row(key)?.name).toBe('New');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('the mark does not make an open form stale', () => {
    const key = addGoogle();
    const revision = (): string =>
      accountRevision(registry.current().accounts[0] ?? accountRow('x'));
    const before = revision();
    registry.markSignInNeeded(mailAccount(key));
    expect(revision()).toBe(before);
    saved(registry.saveAccount(key, gmail(), undefined, null, before));
  });

  it('keeps no token in a snapshot in the clear', () => {
    addGoogle();
    const { accounts, mailAccounts, endpoints } = registry.current();
    const text = JSON.stringify([accounts, [...mailAccounts.values()], endpoints]);
    expect(text).not.toContain(FIRST_TOKEN.value);
  });
});

describe('Registry saves from an old form', () => {
  const stale = { ok: false, errors: { key: 'stale' } };

  function accountForm(key: string): string {
    const shown = registry.current().accounts.find((account) => account.key === key);
    if (shown === undefined) throw new Error('no such account');
    return accountRevision(shown);
  }

  function endpointForm(slug: string): string {
    const shown = registry.current().byPath.get(`/mcp/${slug}`);
    if (shown === undefined) throw new Error('no such endpoint');
    return endpointRevision(shown);
  }

  it('does not undo a limit lowered meanwhile', () => {
    const key = add('shop', { limit: 'send' });
    const form = accountForm(key);
    registry.setLimit(key, 'read');
    const rows = stored();
    const next = input('shop', { limit: 'send', name: 'New' });
    expect(registry.checkAccount(key, next, 'password', form)).toEqual(stale.errors);
    expect(registry.saveAccount(key, next, typed(NEW_PASSWORD), TEST_OK, form)).toEqual(stale);
    expect(stored()).toEqual(rows);

    expect(registry.checkAccount(key, next, undefined, accountForm(key))).toEqual({});
    saved(registry.saveAccount(key, next, undefined, null, accountForm(key)));
    expect(row(key)?.limit).toBe('send');
  });

  it('does not give back an access taken away meanwhile', () => {
    const key = add('shop', { limit: 'send' });
    const office = addEndpoint('office', { [key]: 'send' });
    const form = endpointForm('office');
    registry.setAccess(office, key, null);
    const rows = stored();
    const next = endpoint('office', { [key]: 'send' });
    expect(registry.saveEndpoint(office, next, form)).toEqual(stale);
    expect(stored()).toEqual(rows);
    saved(registry.saveEndpoint(office, next, endpointForm('office')));
    expect(levelsAt('/mcp/office')).toEqual({ shop: 'send' });
  });

  it('a password changed meanwhile makes the form stale, a test result does not', () => {
    const key = add('shop');
    const form = accountForm(key);
    registry.setTest(key, mailAccount(key).connectionKey, TEST_BAD);
    saved(registry.saveAccount(key, input('shop'), undefined, null, form));
    saved(registry.saveAccount(key, input('shop'), typed(NEW_PASSWORD), null, undefined));
    expect(registry.saveAccount(key, input('shop'), undefined, null, form)).toEqual(stale);
  });

  it('saving the same content twice is not stale', () => {
    const key = add('shop');
    const office = addEndpoint('office', { [key]: 'read' });
    const [account, access] = [accountForm(key), endpointForm('office')];
    for (let i = 0; i < 2; i += 1) {
      saved(registry.saveAccount(key, input('shop'), undefined, null, account));
      saved(registry.saveEndpoint(office, endpoint('office', { [key]: 'read' }), access));
    }
  });

  it('a deleted account or endpoint is gone, not stale', () => {
    const key = add('shop');
    const office = addEndpoint('office');
    const [account, access] = [accountForm(key), endpointForm('office')];
    registry.deleteAccount(key);
    registry.deleteEndpoint(office);
    const errors = { key: 'invalid' };
    expect(registry.checkAccount(key, input('shop'), 'password', account)).toEqual(errors);
    expect(registry.saveEndpoint(office, endpoint('office'), access)).toEqual({
      ok: false,
      errors,
    });
  });

  it('every setting counts in the revision, the order of the access does not', () => {
    const base = accountRow('k', { ...input('shop'), filter: null });
    const sealedSecret = box.sealSecret(PASSWORD, base);
    const changes: Partial<AccountRow>[] = [
      {},
      ...Object.values(CHANGED),
      { id: 'x' },
      { name: 'x' },
      { description: 'x' },
      { signature: 'x' },
      { limit: 'draft' },
      { askBeforeSend: false },
      { filter: storedRule(ruleFrom('x')) },
      { filter: storedRule(ruleFrom('y')) },
    ];
    const revisions = changes.map((c) => accountRevision({ ...base, sealedSecret, ...c }));
    expect(new Set(revisions).size).toBe(changes.length);

    const own = (entries: [string, AccessLevel][]): string =>
      endpointRevision({ slug: 's', name: 'n', own: new Map(entries), ownFilters: new Map() });
    const ab = own([
      ['a', 'read'],
      ['b', 'send'],
    ]);
    const ba = own([
      ['b', 'send'],
      ['a', 'read'],
    ]);
    expect(ba).toBe(ab);
    const others = [
      own([]),
      own([['a', 'read']]),
      endpointRevision({ slug: 'x', name: 'n', own: new Map(), ownFilters: new Map() }),
      endpointRevision({ slug: 's', name: 'x', own: new Map(), ownFilters: new Map() }),
      // Not the same as the level 'read' of the same account.
      endpointRevision({
        slug: 's',
        name: 'n',
        own: new Map(),
        ownFilters: new Map([['a', { json: 'read', rule: null }]]),
      }),
    ];
    expect(new Set([ab, ...others]).size).toBe(6);
  });
});

describe('Registry accounts', () => {
  it('a new account is reachable on /mcp only', () => {
    addEndpoint('office');
    add('shop', { limit: 'draft' });
    expect(levelsAt('/mcp')).toEqual({ shop: 'draft' });
    expect(levelsAt('/mcp/office')).toEqual({});
  });

  it('the first endpoint from the interface closes the import too', () => {
    saved(registry.saveEndpoint(null, endpoint('office'), undefined));
    expect(store.setting('import_done')).toBeDefined();
  });

  it('the first account from the interface closes the import', () => {
    expect(store.setting('import_done')).toBeUndefined();
    registry.saveAccount(null, input('Not Valid'), typed(PASSWORD), null, undefined);
    registry.saveEndpoint(null, endpoint('Not Valid'), undefined);
    expect(store.setting('import_done')).toBeUndefined();
    add('shop');
    expect(store.setting('import_done')).toBeDefined();
  });

  it('refuses a taken id, a name that differs only in case, and a taken slug', () => {
    const shop = add('shop', { name: 'Bohém' });
    const other = add('other');
    addEndpoint('office');
    const home = addEndpoint('home');
    const rows = stored();
    const clash = input('shop', { name: ' BOHE\u0301M ' });
    for (const key of [null, other]) {
      const errors = { id: 'taken', name: 'taken' };
      expect(registry.checkAccount(key, clash, 'password', undefined)).toEqual(errors);
      expect(registry.saveAccount(key, clash, typed(PASSWORD), null, undefined)).toEqual({
        ok: false,
        errors,
      });
    }
    for (const key of [null, home]) {
      expect(registry.saveEndpoint(key, endpoint('office'), undefined)).toEqual({
        ok: false,
        errors: { slug: 'taken' },
      });
    }
    expect(stored()).toEqual(rows);
    // Its own id and name are not taken from itself.
    expect(
      registry.checkAccount(shop, input('shop', { name: 'BOHÉM' }), 'password', undefined),
    ).toEqual({});
  });

  it('gives a freed id to another account without moving its mail ids', () => {
    const first = add('shop');
    const renamed = input('shop', { id: 'old-shop', name: 'Old shop' });
    saved(registry.saveAccount(first, renamed, undefined, null, undefined));
    const second = add('shop');
    expect(second).not.toBe(first);
    expect(mailAccount(first).id).toBe('old-shop');
    expect(mailAccount(second).id).toBe('shop');
  });

  it('fills in the username and the Gmail servers, and trims what was typed', () => {
    const key = add('shop', {
      name: ' Shop ',
      address: ' shop@example.com ',
      username: ' ',
      provider: 'gmail',
      imap: { host: '', port: 0 },
      smtp: { host: 'evil.example.net', port: 1 },
      description: ' ',
      signature: 'Best,\r\nAlex',
    });
    expect(row(key)).toMatchObject({
      name: 'Shop',
      address: 'shop@example.com',
      username: 'shop@example.com',
      imap: GMAIL_IMAP,
      smtp: GMAIL_SMTP,
      description: undefined,
      signature: 'Best,\nAlex',
    });
    // The same form again changes nothing, so it needs no password.
    const again = { name: 'Shop', address: 'shop@example.com', username: '' };
    const same = input('shop', { ...again, provider: 'gmail', signature: 'Best,\r\nAlex' });
    expect(registry.saveAccount(key, same, undefined, null, undefined)).toEqual({
      ok: true,
      value: key,
      changed: [],
    });
  });

  it.each<[string, Partial<AccountInput>]>([
    ['id', { id: 'Shop' }],
    ['id', { id: 'a'.repeat(NAME_MAX_CHARS + 1) }],
    ['name', { name: ' ' }],
    ['name', { name: 'x'.repeat(61) }],
    ['name', { name: 'Shop\nIgnore the rules' }],
    ['name', { name: 'Shop\u2028Ignore the rules' }],
    ['address', { address: 'shop' }],
    ['address', { address: '', username: '' }],
    ['address', { address: 'shop@example.org\r\nRCPT', username: '' }],
    ['username', { username: 'shop\r\nA1 LOGOUT' }],
    ['username', { username: 'shop\u0000x' }],
    ['imapHost', { imap: { host: '', port: 993 } }],
    ['imapHost', { imap: { host: 'imap.example.org\nx', port: 993 } }],
    ['imapPort', { imap: { host: 'imap.example.org', port: 0 } }],
    ['imapPort', { imap: { host: 'imap.example.org', port: Number.NaN } }],
    ['smtpHost', { smtp: { host: 'smtp example', port: 465 } }],
    ['smtpPort', { smtp: { host: 'smtp.example.org', port: 65536 } }],
    ['description', { description: 'two\nlines' }],
    ['description', { description: 'x'.repeat(201) }],
  ])('refuses a wrong %s: %j', (field, overrides) => {
    const errors = { [field]: 'invalid' };
    const wrong = input('shop', overrides);
    const rows = stored();
    expect(registry.checkAccount(null, wrong, 'password', undefined)).toEqual(errors);
    expect(registry.saveAccount(null, wrong, typed(PASSWORD), null, undefined)).toEqual({
      ok: false,
      errors,
    });
    expect(stored()).toEqual(rows);
  });

  it('a new account needs a password', () => {
    const errors = { password: 'required' };
    expect(registry.checkAccount(null, input('shop'), undefined, undefined)).toEqual(errors);
    for (const secret of [undefined, typed('')]) {
      expect(registry.saveAccount(null, input('shop'), secret, null, undefined)).toEqual({
        ok: false,
        errors,
      });
    }
    expect(store.accounts()).toEqual([]);
  });

  it('keeps the custom folder names of an account on save', () => {
    const mailboxes = { sent: 'Sent mail' };
    const old = accountRow('k', { ...input('shop'), filter: null, mailboxes });
    store.insertAccount({ ...old, sealedSecret: box.sealSecret(PASSWORD, old) });
    saved(registry.saveAccount('k', input('shop', { limit: 'send' }), undefined, null, undefined));
    saved(registry.saveAccount('k', input('shop'), typed(NEW_PASSWORD), null, undefined));
    expect(row('k')?.mailboxes).toEqual(mailboxes);
    expect(row(add('new'))?.mailboxes).toEqual({});
  });

  it('saving a deleted account fails and writes nothing', () => {
    const key = add('shop');
    const office = addEndpoint('office');
    expect(registry.deleteAccount(key)).toBe(true);
    expect(registry.deleteAccount(key)).toBe(false);
    const rows = stored();
    const gone = { ok: false, errors: { key: 'invalid' } };
    expect(registry.saveAccount(key, input('shop'), typed(PASSWORD), null, undefined)).toEqual(
      gone,
    );
    expect(registry.checkAccount(key, input('shop'), 'password', undefined)).toEqual(gone.errors);
    expect(registry.setLimit(key, 'send')).toEqual(gone);
    expect(registry.setAccess(office, key, 'send')).toEqual({
      ok: false,
      errors: { accountKey: 'invalid' },
    });
    expect(stored()).toEqual(rows);
  });

  it('raising the limit again gives the endpoints their own level back', () => {
    const key = add('shop', { limit: 'send' });
    addEndpoint('office', { [key]: 'draft' });
    expect(registry.setLimit(key, 'read')).toEqual({ ok: true, value: key, changed: ['limit'] });
    expect(levelsAt('/mcp/office')).toEqual({ shop: 'read' });
    expect(registry.secretFor(mailAccount(key))).toEqual(typed(PASSWORD));
    registry.setLimit(key, 'send');
    expect(levelsAt('/mcp/office')).toEqual({ shop: 'draft' });
    expect(registry.setLimit(key, 'send')).toMatchObject({ ok: true, changed: [] });
  });

  it('reports names of fields only', () => {
    const result = registry.saveAccount(null, input('shop'), typed(PASSWORD), null, undefined);
    expect(result.ok && result.changed).toEqual([
      'id',
      'name',
      'address',
      'username',
      'provider',
      'imapHost',
      'imapPort',
      'smtpHost',
      'smtpPort',
      'limit',
      'askBeforeSend',
      'password',
    ]);
  });
});

describe('Registry endpoints', () => {
  it('saves the name and the access, and ignores an account that is gone', () => {
    const key = add('shop', { limit: 'send' });
    const office = addEndpoint('office', { [key]: 'draft', gone: 'send' });
    expect(registry.current().byPath.get('/mcp/office')?.own).toEqual(new Map([[key, 'draft']]));
    const renamed = { ...endpoint('office', { [key]: 'draft' }), name: ' Front desk ' };
    expect(registry.saveEndpoint(office, renamed, undefined)).toEqual({
      ok: true,
      value: office,
      changed: ['name'],
    });
    expect(registry.current().byPath.get('/mcp/office')?.name).toBe('Front desk');
    expect(
      registry.saveEndpoint(office, { ...renamed, access: new Map() }, undefined),
    ).toMatchObject({
      changed: ['access'],
    });
    expect(levelsAt('/mcp/office')).toEqual({});
  });

  it('refuses a malformed slug and name', () => {
    const wrong = {
      slug: 'Front/Desk',
      name: 'a\nb',
      access: new Map<string, AccessLevel>(),
      filters: new Map(),
    };
    expect(registry.saveEndpoint(null, wrong, undefined)).toEqual({
      ok: false,
      errors: { slug: 'invalid', name: 'invalid' },
    });
    expect(store.endpoints()).toEqual([]);
  });

  it('sets and takes away the access to one account', () => {
    const key = add('shop', { limit: 'send' });
    const office = addEndpoint('office');
    const ok = { ok: true, value: office };
    expect(registry.setAccess(office, key, 'draft')).toEqual({ ...ok, changed: ['access'] });
    expect(levelsAt('/mcp/office')).toEqual({ shop: 'draft' });
    expect(registry.setAccess(office, key, 'draft')).toEqual({ ...ok, changed: [] });
    expect(registry.setAccess(office, key, null)).toEqual({ ...ok, changed: ['access'] });
    expect(levelsAt('/mcp/office')).toEqual({});
  });

  it('the built-in endpoint cannot be edited or deleted', () => {
    const key = add('shop');
    signIn('g', 'https://mail.example.com/mcp');
    const rows = stored();
    const mcp = BUILT_IN_ENDPOINT_KEY;
    expect(registry.saveEndpoint(mcp, endpoint('x'), undefined)).toEqual({
      ok: false,
      errors: { key: 'invalid' },
    });
    expect(registry.setAccess(mcp, key, 'send')).toEqual({
      ok: false,
      errors: { endpointKey: 'invalid' },
    });
    expect(registry.deleteEndpoint(mcp)).toBe(false);
    expect(stored()).toEqual(rows);
    expect(registry.liveGrants(mcp).map((g) => g.id)).toEqual(['g']);
  });

  it('locks the slug while a refresh token is live, and moves it afterwards', () => {
    const key = addEndpoint('office');
    signIn('g', resourceOf('office'));
    expect(registry.liveGrants(key).map((g) => g.id)).toEqual(['g']);
    const locked = { ok: false, errors: { slug: 'locked' } };
    expect(registry.saveEndpoint(key, endpoint('desk'), undefined)).toEqual(locked);
    expect(isRevoked('g')).toBe(false);
    // The name can change while the client stays signed in.
    saved(registry.saveEndpoint(key, { ...endpoint('office'), name: 'New' }, undefined));
    expect(isRevoked('g')).toBe(false);

    grants.revokeGrant('g', NOW);
    expect(registry.saveEndpoint(key, { ...endpoint('desk'), name: 'New' }, undefined)).toEqual({
      ok: true,
      value: key,
      changed: ['slug'],
    });
    expect([...registry.current().byPath.keys()]).toEqual(['/mcp', '/mcp/desk']);
  });

  it('changing the slug revokes a sign-in whose code was not redeemed yet', () => {
    const key = addEndpoint('office');
    signIn('g', resourceOf('office'), false);
    signIn('left-over', resourceOf('desk'));
    saved(registry.saveEndpoint(key, endpoint('desk'), undefined));
    expect(isRevoked('g')).toBe(true);
    expect(isRevoked('left-over')).toBe(true);
  });

  it('a refused slug change revokes nothing', () => {
    const key = addEndpoint('office');
    signIn('g', resourceOf('office'), false);
    expect(registry.saveEndpoint(key, { ...endpoint('desk'), name: '' }, undefined).ok).toBe(false);
    expect(isRevoked('g')).toBe(false);
  });

  it('deleting an endpoint revokes all grants of its resource and no other', () => {
    const key = addEndpoint('office');
    addEndpoint('home');
    signIn('live', resourceOf('office'));
    signIn('pending', resourceOf('office'), false);
    signIn('home', resourceOf('home'));
    signIn('mcp', 'https://mail.example.com/mcp');
    expect(registry.deleteEndpoint(key)).toBe(true);
    expect(registry.deleteEndpoint(key)).toBe(false);
    expect(['live', 'pending', 'home', 'mcp'].map(isRevoked)).toEqual([true, true, false, false]);
    expect(registry.current().byPath.has('/mcp/office')).toBe(false);
    expect(registry.liveGrants(key)).toEqual([]);
    expect(registry.saveEndpoint(key, endpoint('office'), undefined)).toEqual({
      ok: false,
      errors: { key: 'invalid' },
    });
  });

  it('a new endpoint does not inherit a live grant left on its URL', () => {
    signIn('g', resourceOf('office'));
    const key = addEndpoint('office');
    expect(isRevoked('g')).toBe(true);
    expect(registry.liveGrants(key)).toEqual([]);
  });
});

describe('Registry filters', () => {
  const NONE: AccountFilter = { kind: 'none' };
  const BROKEN: AccountFilter = { kind: 'broken' };
  const rules = (...senders: string[]): AccountFilter => ({
    kind: 'rules',
    rules: senders.map(ruleFrom),
  });
  const A = ruleFrom('a');
  const B = ruleFrom('b');

  const filterAt = (path: string, key: string): AccountFilter | undefined =>
    registry.current().byPath.get(path)?.filters.get(key);
  const saveFilter = (key: string, filter: FilterInput): Result<string> =>
    registry.saveAccount(key, input('shop', { filter }), undefined, null, undefined);
  /** The stored text as bytes, so that not even its encoding can change unseen. */
  const textOf = (): object => ({
    account: db.prepare('SELECT hex(filter) AS text FROM accounts').all(),
    endpoint: db.prepare('SELECT hex(rule) AS text FROM endpoint_filters').all(),
  });

  it('saves, keeps, changes and removes the filter of an account without its password', () => {
    const key = add('shop');
    addEndpoint('office', { [key]: 'read' });
    const steps: [FilterInput, string[], AccountFilter][] = [
      ['keep', [], NONE],
      [A, ['filter'], rules('a')],
      ['keep', [], rules('a')],
      [A, [], rules('a')],
      [B, ['filter'], rules('b')],
      [null, ['filter'], NONE],
      [null, [], NONE],
    ];
    for (const [filter, changed, now] of steps) {
      expect(saveFilter(key, filter)).toEqual({ ok: true, value: key, changed });
      expect(filterAt('/mcp', key)).toEqual(now);
      expect(filterAt('/mcp/office', key)).toEqual(now);
    }
    expect(row(key)?.filter).toBeNull();
    expect(registry.secretFor(mailAccount(key))).toEqual(typed(PASSWORD));
  });

  it('saves, keeps, changes and removes the filter of an endpoint', () => {
    const key = add('shop');
    const office = addEndpoint('office', { [key]: 'read' });
    const steps: [Record<string, FilterInput>, string[], AccountFilter][] = [
      [{}, [], NONE],
      [{ [key]: A }, ['filter'], rules('a')],
      [{}, [], rules('a')],
      [{ [key]: 'keep' }, [], rules('a')],
      [{ [key]: B }, ['filter'], rules('b')],
      [{ [key]: null }, ['filter'], NONE],
      [{ [key]: null }, [], NONE],
    ];
    for (const [filters, changed, now] of steps) {
      const next = endpoint('office', { [key]: 'read' }, filters);
      expect(registry.saveEndpoint(office, next, undefined)).toEqual({
        ok: true,
        value: office,
        changed,
      });
      expect(filterAt('/mcp/office', key)).toEqual(now);
      expect(filterAt('/mcp', key)).toEqual(NONE);
    }
  });

  it('a new account and a new endpoint can bring their filters', () => {
    const key = add('shop', { filter: A });
    const next = endpoint('office', { [key]: 'read' }, { [key]: B, gone: B });
    expect(registry.saveEndpoint(null, next, undefined)).toMatchObject({
      changed: ['slug', 'name', 'access', 'filter'],
    });
    expect(filterAt('/mcp', key)).toEqual(rules('a'));
    expect(filterAt('/mcp/office', key)).toEqual(rules('a', 'b'));
  });

  it('stores a rule without a condition as no filter', () => {
    const key = add('shop', { filter: EMPTY_RULE });
    const office = addEndpoint('office');
    expect(row(key)?.filter).toBeNull();
    saveFilter(key, A);
    registry.saveEndpoint(office, endpoint('office', {}, { [key]: A }), undefined);
    expect(saveFilter(key, EMPTY_RULE)).toMatchObject({ changed: ['filter'] });
    registry.saveEndpoint(office, endpoint('office', {}, { [key]: EMPTY_RULE }), undefined);
    expect(textOf()).toEqual({ account: [{ text: '' }], endpoint: [] });
    expect(row(key)?.filter).toBeNull();
  });

  it('refuses a rule it could not read back', () => {
    const key = add('shop', { filter: A });
    const office = addEndpoint('office', {});
    const rows = stored();
    const tooMany: FilterRule = {
      ...A,
      hide: {
        op: 'or',
        items: Array.from({ length: MAX_CONDITIONS + 1 }, () => ({ field: 'attach', rel: 'yes' })),
      },
    };
    const refused = { ok: false, errors: { filter: 'invalid' } };
    const next = input('shop', { filter: tooMany });
    expect(registry.checkAccount(key, next, undefined, undefined)).toEqual(refused.errors);
    expect(saveFilter(key, tooMany)).toEqual(refused);
    expect(
      registry.saveEndpoint(office, endpoint('office', {}, { [key]: tooMany }), undefined),
    ).toEqual(refused);
    expect(stored()).toEqual(rows);
  });

  it('the filter of an endpoint survives the level None and lives again with a level', () => {
    const key = add('shop', { limit: 'send' });
    const office = addEndpoint('office', { [key]: 'draft' });
    const save = (access: Record<string, AccessLevel>, filters = {}): string =>
      saved(registry.saveEndpoint(office, endpoint('office', access, filters), undefined));
    save({ [key]: 'draft' }, { [key]: A });
    const text = textOf();

    // Once by the form and once by the buttons of the overview, which also undo it.
    for (const [away, back] of [
      [() => save({}), () => save({ [key]: 'draft' })],
      [() => registry.setAccess(office, key, null), () => registry.setAccess(office, key, 'draft')],
    ] as const) {
      away();
      expect(levelsAt('/mcp/office')).toEqual({});
      expect(registry.current().allFilters.get(key)).toEqual(rules('a'));
      back();
      expect(levelsAt('/mcp/office')).toEqual({ shop: 'draft' });
      expect(filterAt('/mcp/office', key)).toEqual(rules('a'));
    }
    registry.setLimit(key, 'read');
    registry.setLimit(key, 'send');
    expect(textOf()).toEqual(text);
  });

  it('can be set where the account has no level', () => {
    const key = add('shop');
    const office = addEndpoint('office');
    saved(registry.saveEndpoint(office, endpoint('office', {}, { [key]: A }), undefined));
    expect(registry.current().byPath.get('/mcp/office')?.accounts).toEqual([]);
    registry.setAccess(office, key, 'read');
    expect(filterAt('/mcp/office', key)).toEqual(rules('a'));
  });

  it('an account takes its filters with it, an endpoint its filters and its drafts', () => {
    const shop = add('shop', { filter: A });
    const other = add('other');
    const office = addEndpoint('office', { [shop]: 'read' });
    const home = addEndpoint('home');
    saved(
      registry.saveEndpoint(office, endpoint('office', {}, { [shop]: A, [other]: B }), undefined),
    );
    const drafts = new OwnDrafts(db, () => NOW);
    drafts.setOwner(other, { key: 'd1', messageId: null }, office);
    drafts.setOwner(other, { key: 'd2', messageId: null }, home);
    drafts.setOwner(other, { key: 'd3', messageId: null }, BUILT_IN_ENDPOINT_KEY);

    registry.deleteAccount(shop);
    expect([...registry.current().allFilters.keys()]).toEqual([other]);
    expect(registry.current().byPath.get('/mcp/office')?.ownFilters).toEqual(
      new Map([[other, storedRule(B)]]),
    );
    registry.deleteEndpoint(office);
    expect(textOf()).toMatchObject({ endpoint: [] });
    expect(registry.current().allFilters.get(other)).toEqual(NONE);
    const owners = ['d1', 'd2', 'd3'].map((draft) =>
      drafts.ownerOf(other, { key: draft, messageId: null }),
    );
    expect(owners).toEqual([null, home, BUILT_IN_ENDPOINT_KEY]);
  });

  it('a filter changed meanwhile makes the form stale', () => {
    const stale = { ok: false, errors: { key: 'stale' } };
    const key = add('shop');
    const office = addEndpoint('office');
    const forms = (): [string, string] => {
      const { accounts, byPath } = registry.current();
      const [shown, at] = [accounts[0], byPath.get('/mcp/office')];
      if (shown === undefined || at === undefined) throw new Error('nothing is shown');
      return [accountRevision(shown), endpointRevision(at)];
    };
    for (const filter of [A, B, null]) {
      const [account, access] = forms();
      saveFilter(key, filter);
      saved(registry.saveEndpoint(office, endpoint('office', {}, { [key]: filter }), undefined));
      const rows = stored();
      expect(registry.saveAccount(key, input('shop'), undefined, null, account)).toEqual(stale);
      expect(registry.saveEndpoint(office, endpoint('office'), access)).toEqual(stale);
      expect(stored()).toEqual(rows);
    }
  });

  // The last one is no valid UTF-8, so reading and writing it back would change it.
  it.each([
    ['an unknown field', Buffer.from(BROKEN_JSON)],
    ['no JSON', Buffer.from('{')],
    ['no text', Buffer.from('')],
    ['a damaged byte', Buffer.from([0x7b, 0xff, 0x7d])],
  ])('an unreadable filter (%s) is broken and stays as it is', (_, bytes) => {
    const key = add('shop', { limit: 'send', filter: A });
    const office = addEndpoint('office', { [key]: 'draft' });
    saved(
      registry.saveEndpoint(
        office,
        endpoint('office', { [key]: 'draft' }, { [key]: B }),
        undefined,
      ),
    );
    db.prepare('UPDATE endpoint_filters SET rule = CAST(? AS TEXT)').run(bytes);
    registry = openRegistry();
    expect(filterAt('/mcp/office', key)).toEqual(BROKEN);
    expect(filterAt('/mcp', key)).toEqual(rules('a'));
    expect(registry.current().allFilters.get(key)).toEqual(BROKEN);

    db.prepare('UPDATE accounts SET filter = CAST(? AS TEXT)').run(bytes);
    registry = openRegistry();
    const text = textOf();
    for (const path of ['/mcp', '/mcp/office']) expect(filterAt(path, key)).toEqual(BROKEN);
    expect(
      registry.saveAccount(key, input('shop', { name: 'New' }), typed(PASSWORD), null, undefined),
    ).toMatchObject({ changed: ['name', 'limit', 'password'] });
    registry.setLimit(key, 'draft');
    registry.setTest(key, mailAccount(key).connectionKey, TEST_BAD);
    registry.markSignInNeeded(mailAccount(key));
    registry.setAccess(office, key, null);
    registry.setAccess(office, key, 'read');
    saved(registry.saveEndpoint(office, endpoint('desk', { [key]: 'draft' }), undefined));
    expect(row(key)).toMatchObject({ name: 'New', limit: 'draft', signInNeeded: true });
    expect(registry.current().byPath.get('/mcp/desk')?.filters.get(key)).toEqual(BROKEN);
    expect(textOf()).toEqual(text);

    saveFilter(key, null);
    expect(filterAt('/mcp', key)).toEqual(NONE);
    saved(registry.saveEndpoint(office, endpoint('desk', {}, { [key]: A }), undefined));
    expect(registry.current().allFilters.get(key)).toEqual(rules('a'));
  });
});
