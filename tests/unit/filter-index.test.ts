import { SeenLabels } from '../../src/filter/seen-labels.js';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FetchMessageObject } from 'imapflow';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountFilter } from '../../src/config/snapshot.js';
import { indexPath } from '../../src/filter/index-builder.js';
import { IndexStore } from '../../src/filter/index-store.js';
import type { Condition, FilterRule } from '../../src/filter/rule.js';
import { withMailbox } from '../../src/imap/mailbox-lock.js';
import { visibilityFor } from '../../src/mail/visibility.js';
import { accountNamed } from './account-fixture.js';
import { noDraftOwners } from './draft-owners-fixture.js';
import { FakeMailbox, fakeMail, type FakeMail } from './fake-mailbox.js';
import { FROM_BANK, hiding, indexOver, labelled, NOW, snapshotWith } from './index-fixture.js';

type Setup = ReturnType<typeof indexOver>;
const opened: Setup[] = [];
const over = (...args: Parameters<typeof indexOver>): Setup => {
  const made = indexOver(...args);
  opened.push(made);
  return made;
};

afterEach(async () => {
  vi.useRealTimers();
  const all = opened.splice(0);
  // Two of them may share a directory.
  for (const made of all) await made.index.close();
  for (const made of all) await made.remove();
});

const bank = (fields: Partial<FakeMail> = {}) => fakeMail({ from: 'bank@example.com', ...fields });
const inbox = () => new FakeMailbox(false).folder('INBOX');
const RULE = hiding(FROM_BANK);
const PREPARING = { code: 'filter_preparing' };

/** INBOX with this many mails; every third is hidden by RULE. */
function filled(count: number): FakeMailbox {
  const box = inbox();
  for (let uid = 1; uid <= count; uid += 1) {
    box.put('INBOX', uid, uid % 3 === 0 ? bank() : fakeMail());
  }
  return box;
}
const visibleOf = (count: number): number[] =>
  Array.from({ length: count }, (_, i) => i + 1).filter((uid) => uid % 3 !== 0);

const fetched = (box: FakeMailbox): string[] =>
  box.commands.filter((line) => line.startsWith('FETCH'));
/** The first UID and the number of UIDs of every FETCH. */
const batches = (box: FakeMailbox): [number, number][] =>
  fetched(box).map((line) => {
    const uids = (line.split(' ')[1] ?? '').split(',');
    return [Number(uids[0]), uids.length];
  });

/** Holds back the server's answer to the nth command that fits, until `go` is called. */
function gate(box: FakeMailbox, fits: string, nth = 1) {
  let open: () => void = () => undefined;
  const opening = new Promise<void>((resolve) => {
    open = resolve;
  });
  let arrived: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let count = 0;
  box.onCommand = async (line) => {
    if (!line.startsWith(fits)) return;
    count += 1;
    if (count !== nth) return;
    arrived();
    await opening;
  };
  return { reached, go: open };
}

describe('building an index', () => {
  it('goes through the folder 500 mails at a time and stores numbers only', async () => {
    const box = filled(1200);
    for (const uid of [1, 2, 3]) {
      const mail = box.mail('INBOX', uid);
      if (mail !== undefined) mail.subject = 'Zanzibar trip';
    }
    const s = over(box);
    const snapshot = snapshotWith(RULE);
    s.index.sync(snapshot);
    await s.ready(snapshot, [RULE]);
    expect(batches(box)).toEqual([
      [1, 500],
      [501, 500],
      [1001, 200],
    ]);
    expect(s.state(snapshot, RULE)).toEqual({ kind: 'ready' });
    expect(await s.allowed(snapshot, [RULE])).toEqual(visibleOf(1200));
    expect(s.log).toEqual([
      { event: 'filter_index_ready', account: 'a', messages: 1200, durationMs: 0 },
    ]);
    const bytes = s.bytes();
    expect(bytes).toContain('CREATE TABLE');
    for (const word of ['example', 'Zanzibar', 'friend', 'bank', 'Subject ', 'imap.', 'INBOX']) {
      expect(bytes, word).not.toContain(word);
    }
  });

  it('asks for the structure and the arrival time only when the rule needs them', async () => {
    for (const [rule, fields] of [
      [RULE, 'uid envelope'],
      [hiding({ field: 'attach', rel: 'yes' }), 'uid envelope bodyStructure'],
      [hiding({ field: 'date', rel: 'older', days: 3 }), 'uid envelope internalDate'],
    ] as const) {
      const box = filled(1);
      const s = over(box);
      const snapshot = snapshotWith(rule);
      s.index.sync(snapshot);
      await s.ready(snapshot, [rule]);
      expect(fetched(box)).toEqual([`FETCH 1 ${fields}`]);
    }
  });

  it('keeps no row of a mail that nothing can show or that lacks an answer', async () => {
    const box = inbox();
    box.put('INBOX', 1, fakeMail());
    box.put('INBOX', 2, bank());
    box.put('INBOX', 3, fakeMail({ receivedAt: undefined }));
    box.put('INBOX', 4, fakeMail({ omit: ['envelope'] }));
    box.put('INBOX', 5, fakeMail({ omit: ['bodyStructure'] }));
    const rule = hiding(
      FROM_BANK,
      { field: 'date', rel: 'older', days: 9999 },
      { field: 'attach', rel: 'yes' },
    );
    const s = over(box);
    const snapshot = snapshotWith(rule);
    s.index.sync(snapshot);
    await s.ready(snapshot, [rule]);
    const db = new DatabaseSync(indexPath(s.dir));
    const rows = db.prepare('SELECT uid FROM rows').all();
    db.close();
    expect(rows).toEqual([{ uid: 1 }]);
  });

  it('gives the lock to others between two batches', async () => {
    const box = filled(1200);
    const held = gate(box, 'FETCH');
    const s = over(box);
    const snapshot = snapshotWith(RULE);
    s.index.sync(snapshot);
    await held.reached;
    const other = withMailbox(box.client, 'INBOX', { access: 'read', from: 'id' }, () => {
      box.commands.push('OTHER');
      return Promise.resolve();
    });
    held.go();
    await other;
    await s.ready(snapshot, [RULE]);
    const lines = box.commands.map((line) => line.split(' ')[0]);
    expect(lines.filter((line) => line === 'FETCH' || line === 'OTHER')).toEqual([
      'FETCH',
      'OTHER',
      'FETCH',
      'FETCH',
    ]);
  });

  it('goes on where it stopped, also after a restart', async () => {
    const box = filled(1200);
    let count = 0;
    box.onCommand = (line) => {
      if (line.startsWith('FETCH') && ++count === 2) throw new Error('ECONNRESET');
    };
    const first = over(box);
    const snapshot = snapshotWith(RULE);
    first.index.sync(snapshot);
    await expect(first.ready(snapshot, [RULE])).rejects.toThrow('ECONNRESET');
    expect(first.state(snapshot, RULE)).toEqual({ kind: 'failed' });
    expect(first.log).toEqual([
      {
        event: 'filter_index_failed',
        account: 'a',
        error: { name: 'Error', code: null, responseStatus: null, serverResponseCode: null },
      },
    ]);
    await first.index.close();

    box.commands.length = 0;
    const second = over(box, first.dir);
    second.index.sync(snapshot);
    await second.ready(snapshot, [RULE]);
    expect(batches(box)).toEqual([
      [501, 500],
      [1001, 200],
    ]);
    expect(await second.allowed(snapshot, [RULE])).toEqual(visibleOf(1200));
  });

  it('tells how far it is', async () => {
    const box = filled(1200);
    const held = gate(box, 'FETCH', 2);
    const s = over(box);
    const snapshot = snapshotWith(RULE);
    expect(s.state(snapshot, RULE)).toEqual({ kind: 'preparing', percent: 0 });
    s.index.sync(snapshot);
    await held.reached;
    expect(s.state(snapshot, RULE)).toEqual({ kind: 'preparing', percent: 41 });
    await expect(s.ready(snapshot, [RULE], 'INBOX', 1)).rejects.toMatchObject({
      ...PREPARING,
      message: expect.stringContaining('(41%)') as string,
    });
    // It gets the lock between the last two batches, when a part of the answer is there.
    const early = s.allowed(snapshot, [RULE]);
    held.go();
    await expect(early).rejects.toMatchObject(PREPARING);
    await s.ready(snapshot, [RULE]);
  });

  it('builds the folder of all mail on Gmail, one index of an account at a time', async () => {
    const box = new FakeMailbox(true).folder('INBOX').folder('[Gmail]/All', '\\All');
    box.put('[Gmail]/All', 1, fakeMail());
    const other = hiding({ field: 'subject', rel: 'is', value: 'x' });
    const snapshot = snapshotWith(RULE, [other], { provider: 'gmail' });
    const held = gate(box, 'FETCH');
    const s = over(box);
    s.index.sync(snapshot);
    await held.reached;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(box.commands.filter((line) => line.startsWith('OPEN'))).toEqual(['OPEN [Gmail]/All']);
    held.go();
    await s.ready(snapshot, [RULE, other], '[Gmail]/All');
    expect(s.state(snapshot, other)).toEqual({ kind: 'ready' });
    expect(fetched(box)).toHaveLength(2);
    expect(await s.allowed(snapshot, [RULE, other], '[Gmail]/All')).toEqual([1]);
  });

  it('builds one index for two endpoints with the same rule', async () => {
    const box = filled(3);
    const s = over(box);
    const snapshot = snapshotWith(null, [RULE, hiding(FROM_BANK)]);
    s.index.sync(snapshot);
    await s.ready(snapshot, [RULE]);
    expect(fetched(box)).toHaveLength(1);
    expect(s.log).toHaveLength(1);
  });

  it('tries again after 1, 5 and 15 minutes, then waits for a search', async () => {
    vi.useFakeTimers();
    const box = filled(3);
    box.onCommand = (line) => {
      if (line.startsWith('FETCH')) throw new Error('ECONNRESET');
    };
    const s = over(box);
    const snapshot = snapshotWith(RULE);
    s.index.sync(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.log).toHaveLength(1);
    for (const [minutes, failures] of [
      [1, 2],
      [5, 3],
      [15, 4],
    ] as const) {
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(s.log).toHaveLength(failures - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(s.log).toHaveLength(failures);
    }
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(s.log).toHaveLength(4);
    box.onCommand = undefined;
    await s.ready(snapshot, [RULE]);
    expect(s.state(snapshot, RULE)).toEqual({ kind: 'ready' });
  });

  it('is tried again at once by a search, and the timer finds nothing more to do', async () => {
    vi.useFakeTimers();
    const box = filled(3);
    box.onCommand = (line) => {
      if (line.startsWith('FETCH')) throw new Error('ECONNRESET');
    };
    const s = over(box);
    const snapshot = snapshotWith(RULE);
    s.index.sync(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    box.onCommand = undefined;
    await s.ready(snapshot, [RULE]);
    const before = box.commands.length;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(box.commands).toHaveLength(before);
  });

  it('waits for the running batch when it is closed, and builds nothing after', async () => {
    const box = filled(1200);
    const held = gate(box, 'FETCH');
    const s = over(box);
    const snapshot = snapshotWith(RULE);
    s.index.sync(snapshot);
    await held.reached;
    let closed = false;
    const closing = s.index.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    held.go();
    await closing;
    expect(fetched(box)).toHaveLength(1);
    await expect(s.ready(snapshot, [RULE])).rejects.toMatchObject(PREPARING);
    // The batch it waited for is kept.
    box.commands.length = 0;
    const next = over(box, s.dir);
    next.index.sync(snapshot);
    await next.ready(snapshot, [RULE]);
    expect(batches(box)[0]).toEqual([501, 500]);
  });
});

describe('an index that is ready', () => {
  async function built(box: FakeMailbox, rule = RULE, dir?: string) {
    const s = over(box, dir);
    const snapshot = snapshotWith(rule);
    s.index.sync(snapshot);
    await s.ready(snapshot, [rule]);
    box.commands.length = 0;
    return { ...s, snapshot };
  }

  it('takes up new mail first, and asks for nothing when there is none', async () => {
    const box = filled(3);
    const s = await built(box);
    expect(await s.allowed(s.snapshot, [RULE])).toEqual([1, 2]);
    // The range after the last UID finds the last mail again; it must not be read twice.
    expect(box.commands).toEqual(['OPEN INBOX', 'SEARCH {"uid":"4:*"}']);
    box.put('INBOX', 4, fakeMail());
    box.put('INBOX', 5, bank());
    expect(await s.allowed(s.snapshot, [RULE])).toEqual([1, 2, 4]);
    expect(fetched(box)).toEqual(['FETCH 4,5 uid envelope']);
    await s.allowed(s.snapshot, [RULE]);
    expect(fetched(box)).toHaveLength(1);
  });

  it('is built on when there are more than 500 new mails', async () => {
    const box = filled(3);
    const s = await built(box);
    for (let uid = 4; uid <= 504; uid += 1) box.put('INBOX', uid, fakeMail());
    await expect(s.allowed(s.snapshot, [RULE])).rejects.toMatchObject(PREPARING);
    await s.ready(s.snapshot, [RULE]);
    expect(batches(box)).toEqual([
      [4, 500],
      [504, 1],
    ]);
    expect(await s.allowed(s.snapshot, [RULE])).toHaveLength(503);
  });

  it('is known as ready after a search, although the start could not reach Gmail', async () => {
    const box = new FakeMailbox(true).folder('INBOX').folder('[Gmail]/All', '\\All');
    box.put('[Gmail]/All', 1, fakeMail());
    const snapshot = snapshotWith(RULE, [], { provider: 'gmail' });
    const first = over(box);
    first.index.sync(snapshot);
    await first.ready(snapshot, [RULE], '[Gmail]/All');
    await first.index.close();

    box.onCommand = () => {
      throw new Error('ECONNRESET');
    };
    const second = over(box, first.dir);
    second.index.sync(snapshot);
    await vi.waitFor(() => {
      expect(second.state(snapshot, RULE)).toEqual({ kind: 'failed' });
    });
    box.onCommand = undefined;
    expect(await second.allowed(snapshot, [RULE], '[Gmail]/All')).toEqual([1]);
    expect(second.state(snapshot, RULE)).toEqual({ kind: 'ready' });
  });

  it('is thrown away when UIDVALIDITY changed, so a reused UID gets no old answer', async () => {
    const box = filled(2);
    const s = await built(box);
    const folder = box.folders.get('INBOX');
    if (folder === undefined) throw new Error('no INBOX');
    folder.uidValidity = '8';
    box.put('INBOX', 1, bank());
    await expect(s.allowed(s.snapshot, [RULE])).rejects.toMatchObject(PREPARING);
    await s.ready(s.snapshot, [RULE]);
    expect(await s.allowed(s.snapshot, [RULE])).toEqual([2]);
  });

  it('fails when UIDVALIDITY is another one at every look', async () => {
    const box = filled(2);
    let next = 100;
    box.onCommand = () => {
      const folder = box.folders.get('INBOX');
      if (folder !== undefined) folder.uidValidity = String(++next);
    };
    const s = over(box);
    const snapshot = snapshotWith(RULE);
    s.index.sync(snapshot);
    await expect(s.ready(snapshot, [RULE])).rejects.toThrow('UIDVALIDITY');
  });

  it('is kept when only labels and days change, and not when an address does', async () => {
    const box = filled(3);
    const dated = (days: number): FilterRule =>
      hiding(FROM_BANK, { field: 'date', rel: 'older', days });
    const s = await built(box, dated(3));
    const later = snapshotWith(dated(300));
    s.index.sync(later);
    expect(s.index.isReady(s.account(later), [dated(300)], 'INBOX')).toBe(true);
    expect(await s.allowed(later, [dated(300)])).toEqual([1, 2]);
    expect(fetched(box)).toEqual([]);

    const other = hiding({ field: 'from', rel: 'is', value: 'friend@example.com' });
    const changed = snapshotWith(other);
    s.index.sync(changed);
    // A request that still has the old rule gets no answer from the new index.
    await expect(s.allowed(later, [dated(300)])).rejects.toMatchObject(PREPARING);
    await expect(s.ready(later, [dated(300)], 'INBOX', 1)).rejects.toMatchObject(PREPARING);
    await s.ready(changed, [other]);
    expect(await s.allowed(changed, [other])).toEqual([3]);
  });

  it('goes away with the filter, and with the server of the account', async () => {
    const box = filled(3);
    const s = await built(box);
    const rows = () => {
      const db = new DatabaseSync(indexPath(s.dir));
      const count = db.prepare('SELECT count(*) AS n FROM rows').get();
      db.close();
      return count?.n;
    };
    expect(rows()).toBe(2);
    const moved = snapshotWith(RULE, [], { imap: { host: 'other.example.org', port: 993 } });
    s.index.sync(moved);
    expect(s.index.isReady(s.account(moved), [RULE], 'INBOX')).toBe(false);
    await s.ready(moved, [RULE]);
    expect(rows()).toBe(2);
    s.index.sync(snapshotWith(null));
    expect(rows()).toBe(0);
  });

  it('stops a build whose filter was removed', async () => {
    const box = filled(1200);
    const held = gate(box, 'FETCH');
    const s = over(box);
    s.index.sync(snapshotWith(RULE));
    await held.reached;
    s.index.sync(snapshotWith(null));
    held.go();
    await s.index.close();
    expect(fetched(box)).toHaveLength(1);
    expect(s.log).toEqual([]);
    const db = new DatabaseSync(indexPath(s.dir));
    expect(db.prepare('SELECT count(*) AS n FROM rows').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM indexes').get()).toEqual({ n: 0 });
    db.close();
  });

  it('gives no answer when it was removed while the server looked for new mail', async () => {
    const box = filled(3);
    const s = await built(box);
    const held = gate(box, 'SEARCH');
    const asking = s.allowed(s.snapshot, [RULE]);
    await held.reached;
    s.index.sync(snapshotWith(null));
    held.go();
    await expect(asking).rejects.toMatchObject(PREPARING);
  });

  it('is not made any more when its filter goes while the build waits for the folder', async () => {
    const box = filled(3);
    const s = over(box);
    const lock = await box.client.getMailboxLock('INBOX');
    s.index.sync(snapshotWith(RULE));
    await new Promise((resolve) => setTimeout(resolve, 20));
    s.index.sync(snapshotWith(null));
    lock.release();
    await s.index.close();
    const db = new DatabaseSync(indexPath(s.dir));
    expect(db.prepare('SELECT count(*) AS n FROM indexes').get()).toEqual({ n: 0 });
    db.close();
  });

  it('gives no answer when it was removed during the question', async () => {
    const box = filled(3);
    const s = await built(box);
    // The new rule's index must not take the place of the removed one under its id either.
    const other = hiding({ field: 'from', rel: 'is', value: 'friend@example.com' });
    box.put('INBOX', 4, fakeMail());
    const held = gate(box, 'FETCH');
    const asking = s.allowed(s.snapshot, [RULE]);
    await held.reached;
    s.index.sync(snapshotWith(other));
    held.go();
    await expect(asking).rejects.toMatchObject(PREPARING);
    await s.ready(snapshotWith(other), [other]);
    expect(await s.allowed(snapshotWith(other), [other])).toEqual([3]);
  });
});

describe('the index file', () => {
  const ready = async (dir: string) => {
    const box = filled(3);
    const s = over(box, dir);
    const snapshot = snapshotWith(RULE);
    s.index.sync(snapshot);
    await s.ready(snapshot, [RULE]);
    expect(await s.allowed(snapshot, [RULE])).toEqual([1, 2]);
    return { s, box };
  };

  it('is built again when it is damaged or of another version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mailmcp-index-'));
    writeFileSync(indexPath(dir), 'not a database '.repeat(500));
    writeFileSync(`${indexPath(dir)}-wal`, 'left over');
    const first = await ready(dir);
    await first.s.index.close();

    const kept = await ready(dir);
    expect(fetched(kept.box)).toEqual([]);
    await kept.s.index.close();

    const db = new DatabaseSync(indexPath(dir));
    db.exec('PRAGMA user_version = 99');
    db.close();
    expect(fetched((await ready(dir)).box)).toHaveLength(1);
  });

  it('is built again when a page in the middle of it is damaged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mailmcp-index-'));
    const store = new IndexStore(indexPath(dir));
    const owner = { accountKey: 'a', server: 's', ruleKey: 'r' };
    const { id } = store.open(owner, 'INBOX', '7');
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      uid: i + 1,
      show: 0,
      hide: 0,
      receivedAt: NOW,
    }));
    store.append(id, rows, 5000);
    store.close();
    const bytes = readFileSync(indexPath(dir));
    bytes.fill(0xff, 4096 * 6, 4096 * 7);
    writeFileSync(indexPath(dir), bytes);
    const again = new IndexStore(indexPath(dir));
    expect(again.find(owner, 'INBOX')).toBeUndefined();
    again.close();
    rmSync(dir, { recursive: true });
  });

  it('never goes back when a slower request stores what it has seen', () => {
    const store = new IndexStore(':memory:');
    const owner = { accountKey: 'a', server: 's', ruleKey: 'r' };
    const { id } = store.open(owner, 'INBOX', '7');
    store.append(id, [], 9);
    store.append(id, [], 5);
    expect(store.find(owner, 'INBOX')?.lastUid).toBe(9);
    store.close();
  });

  it('is replaced when it cannot be written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mailmcp-index-'));
    await (await ready(dir)).s.index.close();
    chmodSync(indexPath(dir), 0o444);
    expect(fetched((await ready(dir)).box)).toHaveLength(1);
  });

  it('that cannot be made leaves only the filtered search without an answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mailmcp-index-'));
    // A directory in its place: no file can be opened there, whatever the rights are.
    mkdirSync(indexPath(dir));
    writeFileSync(join(indexPath(dir), 'x'), '');
    const box = filled(3);
    const s = over(box, dir);
    const snapshot = snapshotWith(RULE);
    s.index.sync(snapshot);
    expect(s.state(snapshot, RULE)).toEqual({ kind: 'failed' });
    expect(s.log).toHaveLength(1);
    expect(s.log[0]).toMatchObject({ event: 'filter_index_failed', account: null });
    const refused = await s.ready(snapshot, [RULE]).then(() => null, String);
    expect(refused).toBe('Error: The index of the mail filters cannot be used.');
    await expect(s.allowed(snapshot, [RULE])).rejects.toThrow('cannot be used');
    expect(fetched(box)).toEqual([]);
  });
});

describe('close', () => {
  it('can come twice and lets go of the file', async () => {
    const s = over(filled(1));
    await s.index.close();
    await s.index.close();
    // Windows refuses this for an open file.
    rmSync(indexPath(s.dir));
    expect(existsSync(indexPath(s.dir))).toBe(false);
  });
});

describe('the index and Visibility', () => {
  /** A small generator with a fixed seed, so a failure can be repeated. */
  function random(seed: number) {
    let state = seed;
    const next = (below: number): number => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * below);
    };
    const pick = <T>(items: readonly T[]): T => items[next(items.length)] as T;
    return { next, pick };
  }
  const SENDERS = ['bank@example.com', 'friend@example.com', 'Bob+x@example.org'];
  const LABELS = ['Bank', 'Work/Pay', 'Work Pay', 'Számla', 'A "b"', '\\Inbox', '\\Starred'];
  const NAMES = ['Bank', 'Work/Pay', 'Work Pay', 'Számla', 'A "b"', 'INBOX', 'STARRED', 'TRASH'];

  function randomMail(
    { next, pick }: ReturnType<typeof random>,
    canOmit: (keyof FetchMessageObject)[],
  ): FakeMail {
    const some = (values: readonly string[]) => values.filter(() => next(3) === 0);
    return fakeMail({
      from: pick(SENDERS),
      to: some(SENDERS),
      cc: some(SENDERS),
      subject: pick(['Code 1', 'code', 'Lunch', '']),
      hasFile: next(2) === 0,
      labels: new Set(some(LABELS)),
      receivedAt: next(6) === 0 ? undefined : new Date(NOW - next(20) * 86_400_000 - 1),
      omit: next(8) === 0 ? [pick(canOmit)] : [],
    });
  }
  function randomRule({ next, pick }: ReturnType<typeof random>, names: string[]): FilterRule {
    const rel = () => pick(['has', 'hasnot', 'is', 'isnot'] as const);
    const condition = (): Condition => {
      const makers: (() => Condition)[] = [
        () => ({ field: pick(['from', 'to'] as const), rel: rel(), value: pick(SENDERS) }),
        () => ({ field: 'subject', rel: rel(), value: pick(['code', 'l*h', '1']) }),
        () => ({ field: 'attach', rel: pick(['yes', 'no'] as const) }),
        () => ({ field: 'date', rel: pick(['older', 'newer'] as const), days: 1 + next(15) }),
        () => labelled(rel(), pick(names)),
        () => labelled(pick(['has', 'hasnot'] as const), pick(['a', 'work', 'zzz'])),
      ];
      return pick(makers)();
    };
    const half = () => ({
      op: pick(['and', 'or'] as const),
      items: Array.from({ length: next(4) }, () =>
        next(4) === 0
          ? { op: pick(['and', 'or'] as const), items: [condition(), condition()] }
          : condition(),
      ),
    });
    const rule = { show: half(), hide: half() };
    return rule.show.items.length + rule.hide.items.length === 0 ? hiding(condition()) : rule;
  }

  it.each([
    ['gmail', '[Gmail]/All'],
    ['gmail', '[Gmail]/Kuka'],
    ['gmail', '[Gmail]/Furcsa'],
    ['gmail', 'Bank'],
    ['imap', 'INBOX'],
  ] as const)('give the same answer: %s, %s', async (provider, path) => {
    const source = random(path.length * 7919);
    // In All Mail the index asks Gmail which mails have a label, so it does not see that the labels
    // of one were left out: there only the check of the page hides it.
    const canOmit: (keyof FetchMessageObject)[] = ['envelope', 'bodyStructure'];
    if (path !== '[Gmail]/All') canOmit.push('labels');
    let shown = 0;
    let asked = 0;
    for (let round = 0; round < 60; round += 1) {
      const box = new FakeMailbox(provider === 'gmail').folder('INBOX');
      if (provider === 'gmail') {
        box.folder('[Gmail]/All', '\\All').folder('[Gmail]/Kuka', '\\Trash');
        box.folder('[Gmail]/Furcsa');
      }
      const folders = NAMES.slice(0, provider === 'gmail' ? 5 : 3);
      for (const name of folders) box.folder(name);
      const uids = Array.from({ length: 40 }, (_, i) => i * 2 + 1);
      for (const uid of uids) box.put(path, uid, randomMail(source, canOmit));
      const names = provider === 'gmail' ? NAMES : [...folders, 'INBOX'];
      const rules = [randomRule(source, names), randomRule(source, names)];
      const [one, two] = rules as [FilterRule, FilterRule];
      const snapshot = snapshotWith(one, [two], { provider });
      const s = over(box);
      s.index.sync(snapshot);
      await s.ready(snapshot, rules, path);
      const filter: AccountFilter = { kind: 'rules', rules };
      const visibility = visibilityFor({
        account: accountNamed('a', { provider }),
        filter,
        allFilters: filter,
        drafts: noDraftOwners,
        clock: () => NOW,
        seen: new SeenLabels(),
      });
      const { visible } = await withMailbox(
        box.client,
        path,
        { access: 'read', from: 'id' },
        (mailbox) => visibility.check(box.client, mailbox, uids, { ownDrafts: false }),
      );
      expect(await s.allowed(snapshot, rules, path), JSON.stringify(rules)).toEqual(visible);
      shown += visible.length;
      asked += uids.length;
    }
    // Not trivially equal: there are mails of both kinds, unless the folder's label is unknown.
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(asked);
  });
});
