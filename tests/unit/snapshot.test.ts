import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_ENDPOINT_KEY,
  buildSnapshot,
  goneConnectionKeys,
  signedOutConnectionKeys,
} from '../../src/config/snapshot.js';
import type { Account } from '../../src/config/types.js';
import { connectionKeyOf } from '../../src/store/secret-box.js';
import {
  accountRow,
  BROKEN_JSON,
  EMPTY_RULE,
  endpointRow,
  ruleFrom,
  storedFilter,
  storedRule,
} from './config-row-fixture.js';

const PUBLIC_URL = new URL('https://mail.example.com');

const levels = (accounts: readonly Account[] | undefined): string[] | undefined =>
  accounts?.map((a) => `${a.key}:${a.level}`);

describe('goneConnectionKeys', () => {
  it('names the connections of deleted accounts and changed passwords only', () => {
    const sealed = (first: number): Uint8Array => Uint8Array.from({ length: 40 }, () => first);
    const row = (key: string, first: number) => accountRow(key, { sealedSecret: sealed(first) });
    const previous = buildSnapshot(
      [row('kept', 1), row('changed', 2), row('gone', 3)],
      [],
      PUBLIC_URL,
    );
    const current = buildSnapshot(
      [{ ...row('kept', 1), name: 'New name', limit: 'send' }, row('changed', 4), row('new', 5)],
      [],
      PUBLIC_URL,
    );
    expect(goneConnectionKeys(previous, current)).toEqual([
      connectionKeyOf(sealed(2)),
      connectionKeyOf(sealed(3)),
    ]);
    expect(goneConnectionKeys(current, current)).toEqual([]);
  });
});

describe('signedOutConnectionKeys', () => {
  it('names the connections that need a sign-in since the change', () => {
    const sealed = (first: number): Uint8Array => Uint8Array.from({ length: 40 }, () => first);
    const row = (key: string, first: number, signInNeeded: boolean) =>
      accountRow(key, { sealedSecret: sealed(first), signInNeeded });
    const previous = buildSnapshot(
      [
        row('fine', 1, false),
        row('marked', 2, false),
        row('before', 3, true),
        row('back', 4, true),
      ],
      [],
      PUBLIC_URL,
    );
    const current = buildSnapshot(
      [
        row('fine', 1, false),
        row('marked', 2, true),
        row('before', 3, true),
        row('back', 5, false),
      ],
      [],
      PUBLIC_URL,
    );
    expect(signedOutConnectionKeys(previous, current)).toEqual([connectionKeyOf(sealed(2))]);
    expect(signedOutConnectionKeys(current, current)).toEqual([]);
  });
});

describe('buildSnapshot', () => {
  it('the built-in endpoint reaches every account at its limit', () => {
    const { endpoints } = buildSnapshot(
      [accountRow('a', { limit: 'send' }), accountRow('b', { limit: 'read' })],
      [endpointRow('x')],
      PUBLIC_URL,
    );
    expect(endpoints.map((e) => e.key)).toEqual([BUILT_IN_ENDPOINT_KEY, 'key-x']);
    expect(endpoints[0]).toMatchObject({ slug: null, path: '/mcp' });
    expect(levels(endpoints[0]?.accounts)).toEqual(['a:send', 'b:read']);
    expect(endpoints[0]?.own.size).toBe(0);
  });

  it('an endpoint reaches an account at the lower of the two levels and remembers its own', () => {
    const snapshot = buildSnapshot(
      [
        accountRow('a', { limit: 'draft' }),
        accountRow('b', { limit: 'send' }),
        accountRow('c', { limit: 'send' }),
      ],
      // The order of the accounts decides, not the order of the access rows.
      [endpointRow('x', { b: 'read', a: 'send' })],
      PUBLIC_URL,
    );
    const endpoint = snapshot.byPath.get('/mcp/x');
    expect(levels(endpoint?.accounts)).toEqual(['a:draft', 'b:read']);
    expect(endpoint?.own).toEqual(
      new Map([
        ['b', 'read'],
        ['a', 'send'],
      ]),
    );
  });

  it('an endpoint without accounts is still served', () => {
    const snapshot = buildSnapshot([], [endpointRow('x')], PUBLIC_URL);
    expect(snapshot.byPath.get('/mcp')?.accounts).toEqual([]);
    expect(snapshot.byPath.get('/mcp/x')?.accounts).toEqual([]);
  });

  it('resources come from the public URL', () => {
    const { byPath, byResource, endpoints } = buildSnapshot([], [endpointRow('x')], PUBLIC_URL);
    expect([...byResource.keys()]).toEqual([
      'https://mail.example.com/mcp',
      'https://mail.example.com/mcp/x',
    ]);
    expect(endpoints.map((e) => e.resource)).toEqual([...byResource.keys()]);
    // One endpoint object, however it is looked up.
    expect([...byPath.values()]).toEqual(endpoints);
    for (const endpoint of endpoints) {
      expect(byPath.get(endpoint.path)).toBe(endpoint);
      expect(byResource.get(endpoint.resource)).toBe(endpoint);
    }
  });

  it('gives the mail layer its own objects, at the limit', () => {
    const row = accountRow('a', { limit: 'send', id: 'shop', mailboxes: { sent: 'Sent' } });
    const snapshot = buildSnapshot([row], [endpointRow('x', { a: 'read' })], PUBLIC_URL);
    const { sealedSecret, signInNeeded, limit, test, filter, ...shared } = row;
    const account = snapshot.mailAccounts.get('a');
    expect({ test, signInNeeded, filter }).toEqual({
      test: null,
      signInNeeded: false,
      filter: null,
    });
    // Strict: the sealed secret must not travel with the account.
    expect(account).toStrictEqual({
      ...shared,
      level: limit,
      connectionKey: connectionKeyOf(sealedSecret),
    });
    for (const endpoint of snapshot.endpoints) {
      expect(endpoint.accounts).toHaveLength(1);
      expect(endpoint.accounts[0]).not.toBe(account);
      expect(endpoint.accounts[0]).toStrictEqual({
        ...account,
        level: endpoint.accounts[0]?.level,
      });
    }
  });

  it('does not follow a later change of its input', () => {
    const accounts = [accountRow('a')];
    const access = new Map([['a', 'read'] as const]);
    const snapshot = buildSnapshot(accounts, [{ ...endpointRow('x'), access }], PUBLIC_URL);
    accounts.pop();
    access.clear();
    expect(snapshot.accounts).toHaveLength(1);
    expect(snapshot.byPath.get('/mcp/x')?.own.size).toBe(1);
  });
});

describe('buildSnapshot filters', () => {
  const NONE = { kind: 'none' };
  const BROKEN = { kind: 'broken' };
  const rules = (...senders: string[]): object => ({ kind: 'rules', rules: senders.map(ruleFrom) });
  const by = (sender: string) => storedRule(ruleFrom(sender));

  it('puts the filter of the account before the one of the endpoint; /mcp has only the first', () => {
    const { byPath, allFilters } = buildSnapshot(
      [accountRow('both', { filter: by('account') }), accountRow('one'), accountRow('none')],
      [endpointRow('x', { both: 'read', one: 'read' }, { one: by('x1'), both: by('x') })],
      PUBLIC_URL,
    );
    expect(Object.fromEntries(byPath.get('/mcp')?.filters ?? [])).toEqual({
      both: rules('account'),
      one: NONE,
      none: NONE,
    });
    // An entry for every account, so a missing one is never read as "no filter".
    expect(Object.fromEntries(byPath.get('/mcp/x')?.filters ?? [])).toEqual({
      both: rules('account', 'x'),
      one: rules('x1'),
      none: NONE,
    });
    expect(Object.fromEntries(allFilters)).toEqual({
      both: rules('account', 'x'),
      one: rules('x1'),
      none: NONE,
    });
  });

  it('allFilters holds the filters of every endpoint, also where the account has no level', () => {
    const { allFilters } = buildSnapshot(
      [accountRow('a', { filter: by('account') })],
      [endpointRow('x', { a: 'read' }, { a: by('x') }), endpointRow('y', {}, { a: by('y') })],
      PUBLIC_URL,
    );
    expect(allFilters.get('a')).toEqual(rules('account', 'x', 'y'));
  });

  it('one unreadable filter breaks what it is part of, and nothing else', () => {
    const broken = storedFilter(BROKEN_JSON);
    const { byPath, allFilters } = buildSnapshot(
      [accountRow('a', { filter: broken }), accountRow('b', { filter: by('b') }), accountRow('c')],
      [
        endpointRow('x', { a: 'read', b: 'read' }, { a: by('x'), b: broken }),
        endpointRow('y', { b: 'read' }, { c: broken }),
      ],
      PUBLIC_URL,
    );
    const at = (path: string): object => Object.fromEntries(byPath.get(path)?.filters ?? []);
    expect(at('/mcp')).toEqual({ a: BROKEN, b: rules('b'), c: NONE });
    expect(at('/mcp/x')).toEqual({ a: BROKEN, b: BROKEN, c: NONE });
    expect(at('/mcp/y')).toEqual({ a: BROKEN, b: rules('b'), c: BROKEN });
    expect(Object.fromEntries(allFilters)).toEqual({ a: BROKEN, b: BROKEN, c: BROKEN });
  });

  it('leaves out a stored rule without a condition', () => {
    const empty = storedRule(EMPTY_RULE);
    const { byPath } = buildSnapshot(
      [accountRow('a', { filter: empty }), accountRow('b', { filter: empty })],
      [endpointRow('x', {}, { a: empty, b: by('x') })],
      PUBLIC_URL,
    );
    const filters = byPath.get('/mcp/x')?.filters;
    expect([filters?.get('a'), filters?.get('b')]).toEqual([NONE, rules('x')]);
  });

  it('keeps the own filters of an endpoint for the admin, and does not follow the input', () => {
    const row = endpointRow('x', {}, { a: by('x') });
    const filters = new Map(row.filters);
    const { byPath } = buildSnapshot([accountRow('a')], [{ ...row, filters }], PUBLIC_URL);
    filters.clear();
    expect(byPath.get('/mcp/x')?.ownFilters).toEqual(new Map([['a', by('x')]]));
    expect(byPath.get('/mcp')?.ownFilters.size).toBe(0);
  });
});
