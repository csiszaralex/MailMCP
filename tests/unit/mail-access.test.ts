import { describe, expect, it, vi } from 'vitest';
import { buildSnapshot, type Snapshot } from '../../src/config/snapshot.js';
import type { Account } from '../../src/config/types.js';
import type { ImapClientFactory } from '../../src/imap/client.js';
import { ImapPool } from '../../src/imap/pool.js';
import { mailAccess } from '../../src/mail/access.js';
import { accountRow, endpointRow } from './config-row-fixture.js';

const snapshotOf = (host: string): Snapshot =>
  buildSnapshot(
    [accountRow('a', { imap: { host, port: 993 }, limit: 'send' })],
    [endpointRow('x', { a: 'read' })],
    new URL('https://mail.example.com'),
  );

/** `connected` gets every account object the mail layer hands to the pool. */
function setup() {
  const connected: Account[] = [];
  const connect: ImapClientFactory = (account) => {
    connected.push(account);
    return Promise.reject(new Error('no server in this test'));
  };
  const smtp = vi.fn(() => Promise.resolve({ rejected: [] }));
  const depsFor = mailAccess(new ImapPool(connect), smtp, () => undefined);
  return { connected, depsFor };
}

describe('mailAccess', () => {
  it('reads and writes with the account objects of the snapshot, which passwords need', async () => {
    const { connected, depsFor } = setup();
    const snapshot = snapshotOf('imap.example.org');
    const deps = depsFor(snapshot);
    await expect(deps.providerFor('a').listLabels()).rejects.toThrow('no server in this test');
    await expect(
      deps.writerFor('a').manageLabel({ action: 'create', name: 'Work' }),
    ).rejects.toThrow('no server in this test');
    expect(connected).toHaveLength(2);
    for (const account of connected) expect(account).toBe(snapshot.mailAccounts.get('a'));
  });

  it('builds the access of a snapshot once and keeps the snapshots apart', () => {
    const { depsFor } = setup();
    const old = snapshotOf('old.example.org');
    const next = snapshotOf('new.example.org');
    const deps = depsFor(old);
    expect(depsFor(next).providerFor('a').account.imap.host).toBe('new.example.org');
    expect(depsFor(old)).toBe(deps);
    expect(deps.providerFor('a').account.imap.host).toBe('old.example.org');
  });

  it('refuses an account the snapshot does not have', () => {
    const { depsFor } = setup();
    const deps = depsFor(snapshotOf('imap.example.org'));
    const refused = expect.objectContaining({ code: 'unknown_account' }) as Error;
    expect(() => deps.providerFor('b')).toThrow(refused);
    expect(() => deps.writerFor('b')).toThrow(refused);
  });
});
