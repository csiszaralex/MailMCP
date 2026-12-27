import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSnapshot, type Snapshot } from '../../src/config/snapshot.js';
import { FilterIndex, indexPath, type SearchIndex } from '../../src/filter/index-builder.js';
import type { Condition, FilterRule } from '../../src/filter/rule.js';
import { withMailbox } from '../../src/imap/mailbox-lock.js';
import { ImapPool } from '../../src/imap/pool.js';
import type { FilterRecord } from '../../src/log.js';
import type { AccountRow } from '../../src/store/config-store.js';
import { accountRow, endpointRow, storedRule } from './config-row-fixture.js';
import type { FakeMailbox } from './fake-mailbox.js';

const unused = () =>
  Promise.reject(new Error('this test has no filter, so nothing asks the index'));

/** For tests without a filter. */
export const noIndex: SearchIndex = { isReady: () => false, ready: unused, allowed: unused };

export const hiding = (...items: Condition[]): FilterRule => ({
  show: { op: 'and', items: [] },
  hide: { op: 'or', items },
});
export const showing = (...items: Condition[]): FilterRule => ({
  show: { op: 'or', items },
  hide: { op: 'or', items: [] },
});
export const labelled = (
  rel: 'is' | 'isnot' | 'has' | 'hasnot',
  value: string,
): Condition & { field: 'label' } => ({ field: 'label', rel, value });
export const FROM_BANK: Condition = { field: 'from', rel: 'is', value: 'bank@example.com' };

/** The account "a" with its own rule, and an endpoint /mcp/e0, /mcp/e1... for each further rule. */
export function snapshotWith(
  own: FilterRule | null,
  onEndpoints: FilterRule[] = [],
  row: Partial<AccountRow> = {},
): Snapshot {
  return buildSnapshot(
    [accountRow('a', { filter: own === null ? null : storedRule(own), ...row })],
    onEndpoints.map((rule, i) =>
      endpointRow(`e${String(i)}`, { a: 'send' }, { a: storedRule(rule) }),
    ),
    new URL('https://mail.example.com'),
  );
}

export const NOW = Date.parse('2026-12-20T10:00:00Z');

/** An index in a directory of its own over the fake server. */
export function indexOver(box: FakeMailbox, dir = mkdtempSync(join(tmpdir(), 'mailmcp-index-'))) {
  box.waitForLock = true;
  const log: FilterRecord[] = [];
  const pool = new ImapPool(() => Promise.resolve(box.client));
  const index = new FilterIndex({
    path: indexPath(dir),
    pool,
    clock: () => NOW,
    log: (record) => log.push(record),
  });
  const account = (snapshot: Snapshot) => {
    const found = snapshot.mailAccounts.get('a');
    if (found === undefined) throw new Error('no account a');
    return found;
  };
  return {
    dir,
    pool,
    index,
    log,
    account,
    /** The UIDs of a folder that the rules let through, as a search asks for them. */
    allowed: async (snapshot: Snapshot, rules: readonly FilterRule[], path = 'INBOX') => {
      const found = await pool.use(account(snapshot), (client) =>
        withMailbox(client, path, { access: 'read', from: 'query' }, (mailbox) =>
          index.allowed(client, account(snapshot), rules, mailbox),
        ),
      );
      return [...found].sort((a, b) => a - b);
    },
    ready: (snapshot: Snapshot, rules: readonly FilterRule[], path = 'INBOX', waitMs = 5000) =>
      index.ready(account(snapshot), rules, path, waitMs),
    state: (snapshot: Snapshot, rule: FilterRule) => index.state(account(snapshot), rule),
    /** All bytes of the index, with what SQLite keeps next to it. */
    bytes: () =>
      readdirSync(dir)
        .map((name) => readFileSync(join(dir, name), 'latin1'))
        .join(),
    remove: async () => {
      await index.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
