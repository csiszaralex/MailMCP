import { SeenLabels } from '../../src/filter/seen-labels.js';
import { describe, expect, it, vi } from 'vitest';
import { buildSnapshot, type Endpoint, type Snapshot } from '../../src/config/snapshot.js';
import type { Account } from '../../src/config/types.js';
import type { ImapClient, ImapClientFactory } from '../../src/imap/client.js';
import { ImapPool } from '../../src/imap/pool.js';
import { mailAccess } from '../../src/mail/access.js';
import { accountRow, endpointRow, ruleFrom, storedRule } from './config-row-fixture.js';
import { FakeMailbox, fakeMail, UID_VALIDITY } from './fake-mailbox.js';
import { OwnDrafts } from '../../src/store/own-drafts.js';
import { noIndex } from './index-fixture.js';
import { openCurrent } from './store-fixture.js';

const snapshotOf = (host: string): Snapshot =>
  buildSnapshot(
    [accountRow('a', { imap: { host, port: 993 }, limit: 'send' })],
    [endpointRow('x', { a: 'read' })],
    new URL('https://mail.example.com'),
  );

function endpointOf(snapshot: Snapshot, path: string): Endpoint {
  const endpoint = snapshot.byPath.get(path);
  if (endpoint === undefined) throw new Error('no such endpoint');
  return endpoint;
}

/** `connected` gets every account object the mail layer hands to the pool. */
function setup(
  open: () => Promise<ImapClient> = () => Promise.reject(new Error('no server in this test')),
) {
  const connected: Account[] = [];
  const connect: ImapClientFactory = (account) => {
    connected.push(account);
    return open();
  };
  const smtp = vi.fn(() => Promise.resolve({ rejected: [] }));
  const depsFor = mailAccess(
    new ImapPool(connect),
    smtp,
    () => undefined,
    new OwnDrafts(openCurrent(), Date.now),
    Date.now,
    noIndex,
    new SeenLabels(),
  );
  /** The access of the built-in endpoint. */
  const depsOf = (snapshot: Snapshot) => depsFor(snapshot, endpointOf(snapshot, '/mcp'));
  return { connected, depsFor, depsOf };
}

describe('mailAccess', () => {
  it('reads and writes with the account objects of the snapshot, which passwords need', async () => {
    const { connected, depsOf } = setup();
    const snapshot = snapshotOf('imap.example.org');
    const deps = depsOf(snapshot);
    await expect(deps.providerFor('a').listLabels()).rejects.toThrow('no server in this test');
    await expect(
      deps.writerFor('a').manageLabel({ action: 'create', name: 'Work' }),
    ).rejects.toThrow('no server in this test');
    expect(connected).toHaveLength(2);
    for (const account of connected) expect(account).toBe(snapshot.mailAccounts.get('a'));
  });

  it('builds the access of a snapshot once and keeps the snapshots apart', () => {
    const { depsOf } = setup();
    const old = snapshotOf('old.example.org');
    const next = snapshotOf('new.example.org');
    const deps = depsOf(old);
    expect(depsOf(next).providerFor('a').account.imap.host).toBe('new.example.org');
    expect(depsOf(old)).toBe(deps);
    expect(deps.providerFor('a').account.imap.host).toBe('old.example.org');
  });

  it('refuses an account the snapshot does not have', () => {
    const { depsOf } = setup();
    const deps = depsOf(snapshotOf('imap.example.org'));
    const refused = expect.objectContaining({ code: 'unknown_account' }) as Error;
    expect(() => deps.providerFor('b')).toThrow(refused);
    expect(() => deps.writerFor('b')).toThrow(refused);
  });

  it('gives every endpoint its own filter, and none to one that is missing its entry', async () => {
    const snapshot = buildSnapshot(
      [accountRow('a', { limit: 'send' })],
      [
        endpointRow('x', { a: 'send' }, { a: storedRule(ruleFrom('friend')) }),
        endpointRow('y', { a: 'send' }),
      ],
      new URL('https://mail.example.com'),
    );
    const box = new FakeMailbox(false).folder('INBOX');
    const { depsFor } = setup(() => Promise.resolve(box.client));
    box.put('INBOX', 1, fakeMail({ from: 'other@example.com' }));
    const ref = { account: 'a', mailbox: 'INBOX', uidValidity: UID_VALIDITY, uid: 1 };
    const read = (endpoint: Endpoint) =>
      depsFor(snapshot, endpoint).providerFor('a').getMessage(ref, 'metadata');
    const [x, y] = [endpointOf(snapshot, '/mcp/x'), endpointOf(snapshot, '/mcp/y')];
    await expect(read(x)).rejects.toMatchObject({ code: 'hidden_by_filter' });
    await expect(read(y)).resolves.toMatchObject({ mailbox: 'INBOX' });
    await expect(read({ ...y, filters: new Map() })).rejects.toMatchObject({
      code: 'filter_broken',
    });
  });
});
