import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_ENDPOINT_KEY,
  buildSnapshot,
  goneConnectionKeys,
  signedOutConnectionKeys,
} from '../../src/config/snapshot.js';
import type { Account } from '../../src/config/types.js';
import { connectionKeyOf } from '../../src/store/secret-box.js';
import { accountRow, endpointRow } from './config-row-fixture.js';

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
    const { sealedSecret, signInNeeded, limit, test, ...shared } = row;
    const account = snapshot.mailAccounts.get('a');
    expect({ test, signInNeeded }).toEqual({ test: null, signInNeeded: false });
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
