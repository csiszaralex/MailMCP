import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigStore } from '../../src/store/config-store.js';
import {
  accountRow,
  BROKEN_JSON,
  endpointRow,
  ruleFrom,
  storedFilter,
  storedRule,
} from './config-row-fixture.js';
import { openCurrent } from './store-fixture.js';

let db: DatabaseSync;
let store: ConfigStore;

beforeEach(() => {
  db = openCurrent();
  store = new ConfigStore(db);
});

afterEach(() => {
  db.close();
});

const accountKeys = (): string[] => store.accounts().map((a) => a.key);
const endpointKeys = (): string[] => store.endpoints().map((e) => e.key);

describe('ConfigStore', () => {
  it('round-trips an account and an endpoint', () => {
    // Every field differs from the others, so a swapped column shows.
    const full = accountRow('k1', {
      id: 'shop',
      name: 'Shop',
      address: 'shop@example.com',
      username: 'login',
      provider: 'gmail',
      auth: 'google',
      signInNeeded: true,
      limit: 'send',
      askBeforeSend: false,
      signature: 'Best,\nAlex',
      description: 'Orders',
      imap: { host: 'in.example.com', port: 1993 },
      smtp: { host: 'out.example.com', port: 1465 },
      mailboxes: { drafts: 'Vázlatok', all: 'Everything' },
      filter: storedRule(ruleFrom('k1')),
      test: { result: 'rejected', at: 1234 },
    });
    const plain = accountRow('k2');
    store.insertAccount(full);
    store.insertAccount(plain);
    const endpoint = endpointRow(
      'office',
      { k1: 'draft', k2: 'send' },
      { k2: storedRule(ruleFrom('office')) },
    );
    const empty = endpointRow('empty');
    store.insertEndpoint(endpoint);
    store.insertEndpoint(empty);

    expect(store.accounts()).toStrictEqual([full, plain]);
    expect(store.endpoints()).toStrictEqual([endpoint, empty]);
  });

  it('updates every field but the position', () => {
    store.insertAccount(accountRow('k1'));
    store.insertAccount(accountRow('k2'));
    const changed = accountRow('k1', {
      id: 'new',
      name: 'New',
      address: 'new@example.com',
      username: 'new-login',
      provider: 'gmail',
      auth: 'google',
      signInNeeded: true,
      limit: 'draft',
      askBeforeSend: false,
      signature: 'S',
      description: 'D',
      imap: { host: 'in.example.com', port: 1 },
      smtp: { host: 'out.example.com', port: 2 },
      mailboxes: { sent: 'Sent' },
      sealedSecret: Uint8Array.of(9, 8, 7),
      test: { result: 'unreachable', at: 5 },
    });
    store.updateAccount(changed);
    expect(store.accounts()).toStrictEqual([changed, accountRow('k2')]);

    store.insertEndpoint(endpointRow('a', { k1: 'read' }));
    store.insertEndpoint(endpointRow('b', { k1: 'read' }));
    const moved = { ...endpointRow('a', { k2: 'send' }), slug: 'c', name: 'C' };
    store.updateEndpoint(moved);
    expect(store.endpoints()).toStrictEqual([moved, endpointRow('b', { k1: 'read' })]);
  });

  it('refuses to update what is not there', () => {
    expect(() => {
      store.updateAccount(accountRow('gone'));
    }).toThrow('No stored account has this key.');
    expect(() => {
      store.updateEndpoint(endpointRow('gone'));
    }).toThrow('No stored endpoint has this key.');
  });

  it('puts new rows last, also after a deletion', () => {
    // Not in alphabetical order, so neither the key nor its index can give the right answer.
    for (const key of ['c', 'a', 'b']) {
      store.insertAccount(accountRow(key));
      store.insertEndpoint(endpointRow(key));
    }
    store.deleteAccount('a');
    store.deleteEndpoint('key-a');
    store.insertAccount(accountRow('a'));
    store.insertEndpoint(endpointRow('a'));
    expect(accountKeys()).toEqual(['c', 'b', 'a']);
    expect(endpointKeys()).toEqual(['key-c', 'key-b', 'key-a']);
  });

  it('deleting an account keeps the endpoints and removes its access', () => {
    store.insertAccount(accountRow('k1'));
    store.insertAccount(accountRow('k2'));
    store.insertEndpoint(endpointRow('both', { k1: 'read', k2: 'send' }));
    store.insertEndpoint(endpointRow('one', { k1: 'read' }));
    expect(store.deleteAccount('k1')).toBe(true);
    expect(store.deleteAccount('k1')).toBe(false);
    expect(accountKeys()).toEqual(['k2']);
    expect(store.endpoints()).toEqual([endpointRow('both', { k2: 'send' }), endpointRow('one')]);
  });

  it('deleting an endpoint keeps the accounts and the other endpoints', () => {
    store.insertAccount(accountRow('k1'));
    store.insertEndpoint(endpointRow('a', { k1: 'read' }));
    store.insertEndpoint(endpointRow('b', { k1: 'read' }));
    expect(store.deleteEndpoint('key-a')).toBe(true);
    expect(store.deleteEndpoint('key-a')).toBe(false);
    expect(accountKeys()).toEqual(['k1']);
    expect(store.endpoints()).toEqual([endpointRow('b', { k1: 'read' })]);
  });

  it('sets, changes and removes the access to one account', () => {
    store.insertAccount(accountRow('k1'));
    store.insertAccount(accountRow('k2'));
    store.insertEndpoint(endpointRow('a', { k2: 'read' }));
    const access = (): object => Object.fromEntries(store.endpoints()[0]?.access ?? []);
    store.setAccess('key-a', 'k1', 'read');
    expect(access()).toEqual({ k1: 'read', k2: 'read' });
    store.setAccess('key-a', 'k1', 'send');
    expect(access()).toEqual({ k1: 'send', k2: 'read' });
    store.setAccess('key-a', 'k1', null);
    store.setAccess('key-a', 'k1', null);
    expect(access()).toEqual({ k2: 'read' });
  });

  it('refuses access to or from what is not there', () => {
    store.insertAccount(accountRow('k1'));
    store.insertEndpoint(endpointRow('a'));
    expect(() => {
      store.setAccess('key-a', 'gone', 'read');
    }).toThrow(/FOREIGN KEY/);
    expect(() => {
      store.setAccess('gone', 'k1', 'read');
    }).toThrow(/FOREIGN KEY/);
  });

  it.each(['{"drafts":"Secret folder"', '{"inbox":"Secret folder"}', '{"drafts":""}', '[]'])(
    'refuses stored mailboxes that are not valid, without quoting them: %s',
    (json) => {
      store.insertAccount(accountRow('k1'));
      db.prepare('UPDATE accounts SET mailboxes = ?').run(json);
      expect(() => store.accounts()).toThrow(/^Store column mailboxes is not valid\.$/);
    },
  );

  it('sets, replaces and removes a filter without touching anything else', () => {
    store.insertAccount(accountRow('k1'));
    store.insertAccount(accountRow('k2'));
    // Without a level for k1: the two live apart.
    store.insertEndpoint(endpointRow('a', { k2: 'read' }));
    store.insertEndpoint(endpointRow('b'));
    const [one, two] = [storedRule(ruleFrom('one')), storedRule(ruleFrom('two'))];
    for (const filter of [one, two, null, null]) {
      store.setAccountFilter('k1', filter?.json ?? null);
      store.setEndpointFilter('key-a', 'k1', filter?.json ?? null);
      expect(store.accounts()).toEqual([accountRow('k1', { filter }), accountRow('k2')]);
      expect(store.endpoints()).toEqual([
        endpointRow('a', { k2: 'read' }, filter === null ? {} : { k1: filter }),
        endpointRow('b'),
      ]);
    }
  });

  it.each([BROKEN_JSON, '{', '', 'null'])(
    'keeps an unreadable filter as it is, whatever else is saved: %s',
    (json) => {
      const filter = storedFilter(json);
      expect(filter.rule).toBeNull();
      store.insertAccount(accountRow('k1'));
      store.insertEndpoint(endpointRow('a', { k1: 'read' }));
      store.setAccountFilter('k1', json);
      store.setEndpointFilter('key-a', 'k1', json);
      store.updateAccount(accountRow('k1', { name: 'New' }));
      store.setAccess('key-a', 'k1', null);
      store.updateEndpoint({ ...endpointRow('a'), name: 'New' });
      expect(store.accounts()).toEqual([accountRow('k1', { name: 'New', filter })]);
      expect(store.endpoints()).toEqual([{ ...endpointRow('a', {}, { k1: filter }), name: 'New' }]);
    },
  );

  it('a filter goes away with its account and with its endpoint', () => {
    const filter = storedRule(ruleFrom('x'));
    store.insertAccount(accountRow('k1'));
    store.insertAccount(accountRow('k2'));
    store.insertEndpoint(endpointRow('a', {}, { k1: filter, k2: filter }));
    store.insertEndpoint(endpointRow('b', {}, { k1: filter }));
    const rows = (): object[] =>
      db.prepare('SELECT endpoint_key, account_key FROM endpoint_filters').all();
    store.deleteAccount('k1');
    expect(rows()).toEqual([{ endpoint_key: 'key-a', account_key: 'k2' }]);
    store.deleteEndpoint('key-a');
    expect(rows()).toEqual([]);
  });

  it('keeps settings by name and replaces them', () => {
    expect(store.setting('key_check')).toBeUndefined();
    store.setSetting('key_check', Uint8Array.of(1, 2));
    store.setSetting('import_done', Uint8Array.of());
    store.setSetting('key_check', Uint8Array.of(3));
    expect(store.setting('key_check')).toEqual(Uint8Array.of(3));
    expect(store.setting('import_done')).toEqual(Uint8Array.of());
  });
});
