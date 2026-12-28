import { SeenLabels } from '../../src/filter/seen-labels.js';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchAccounts } from '../../src/aggregate/search.js';
import { buildSnapshot, type Snapshot } from '../../src/config/snapshot.js';
import type { FilterRule } from '../../src/filter/rule.js';
import { decodeMessageId } from '../../src/ids.js';
import { ImapPool } from '../../src/imap/pool.js';
import { mailAccess } from '../../src/mail/access.js';
import type { MailProvider, SearchPage } from '../../src/mail/types.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { OwnDrafts } from '../../src/store/own-drafts.js';
import { accountRow, storedRule } from './config-row-fixture.js';
import { FakeMailbox, fakeMail, UID_VALIDITY, type FakeMail } from './fake-mailbox.js';
import {
  FROM_BANK,
  hiding,
  indexOver,
  labelled,
  NOW,
  showing,
  snapshotWith,
} from './index-fixture.js';
import { openCurrent } from './store-fixture.js';

// Search on a filtered account through the real mail layer: what it finds, and what it must not
// tell about the rest.

const ALL = '[Gmail]/Összes levél';
const TRASH = '[Gmail]/Kuka';
type Provider = 'gmail' | 'imap';
const databases: DatabaseSync[] = [];
const indexes: { remove: () => Promise<void> }[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const made of indexes.splice(0)) await made.remove();
  for (const db of databases.splice(0)) db.close();
});

function mailboxFor(provider: Provider): FakeMailbox {
  const box = new FakeMailbox(provider === 'gmail').folder('INBOX');
  if (provider === 'gmail') return box.folder(ALL, '\\All').folder(TRASH, '\\Trash');
  return box.folder('Trash', '\\Trash').folder('Everything', '\\All').folder('Drafts', '\\Drafts');
}

/** The reader of /mcp for the account "a" with the rule, and of an endpoint with another rule. */
function setup(provider: Provider, rule: FilterRule, box: FakeMailbox, onEndpoint?: FilterRule) {
  const s = indexOver(box);
  indexes.push(s);
  const endpointRules = onEndpoint === undefined ? [] : [onEndpoint];
  const snapshot = snapshotWith(rule, endpointRules, { provider });
  const db = openCurrent();
  databases.push(db);
  new ConfigStore(db).insertAccount(accountRow('a', { provider, filter: storedRule(rule) }));
  const owners = new OwnDrafts(db, () => NOW);
  const smtp = () => Promise.reject(new Error('nothing is sent here'));
  const depsFor = mailAccess(
    s.pool,
    smtp,
    () => undefined,
    owners,
    () => NOW,
    s.index,
    new SeenLabels(),
  );
  const deps = (of: Snapshot = snapshot, path = '/mcp') => {
    const endpoint = of.byPath.get(path);
    if (endpoint === undefined) throw new Error(`no endpoint ${path}`);
    return depsFor(of, endpoint);
  };
  return { ...s, snapshot, deps, reader: deps().providerFor('a') };
}

/** The same with the index of the main folder built, and no command counted yet. */
async function ready(...args: Parameters<typeof setup>) {
  const s = setup(...args);
  s.index.sync(s.snapshot);
  await s.reader.search('', 0, 1);
  s.reader = s.deps().providerFor('a');
  args[2].commands.length = 0;
  return s;
}

const uidsOf = (page: SearchPage): number[] => page.messages.map((m) => decodeMessageId(m.id).uid);
const bank = (fields: Partial<FakeMail> = {}) => fakeMail({ from: 'bank@example.com', ...fields });
const searched = (box: FakeMailbox): string[] =>
  box.commands.filter((line) => line.startsWith('SEARCH'));

describe('a search under a filter', () => {
  it('pages through exactly the visible mail, each once', async () => {
    const box = mailboxFor('imap');
    const visible: number[] = [];
    for (let uid = 1; uid <= 60; uid += 1) {
      const hidden = uid % 4 === 0 || uid > 50;
      box.put('INBOX', uid, hidden ? bank() : fakeMail());
      if (!hidden) visible.unshift(uid);
    }
    const s = await ready('imap', hiding(FROM_BANK), box);
    const seen: number[] = [];
    for (let offset = 0; offset < visible.length; offset += 7) {
      const page = await s.reader.search('', offset, 7);
      expect(page.total).toBe(visible.length);
      seen.push(...uidsOf(page));
    }
    expect(seen).toEqual(visible);
    expect(await s.reader.search('', visible.length, 7)).toEqual({
      total: visible.length,
      messages: [],
    });
  });

  it('has to pass the filter of the account and of the endpoint', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail());
    box.put('INBOX', 2, bank());
    box.put('INBOX', 3, fakeMail({ subject: 'Private' }));
    const privately = hiding({ field: 'subject', rel: 'is', value: 'private' });
    const s = await ready('imap', hiding(FROM_BANK), box, privately);
    expect(uidsOf(await s.reader.search('', 0, 9))).toEqual([3, 1]);
    const endpoint = s.deps(s.snapshot, '/mcp/e0').providerFor('a');
    expect(uidsOf(await endpoint.search('', 0, 9))).toEqual([1]);
    expect((await endpoint.search('', 0, 9)).total).toBe(1);
  });

  it('does not find an own draft that the filter hides', async () => {
    const box = mailboxFor('imap');
    const s = setup('imap', hiding({ field: 'subject', rel: 'has', value: 'mine' }), box);
    s.index.sync(s.snapshot);
    const draft = {
      to: ['friend@example.com'],
      cc: [],
      bcc: [],
      subject: 'Mine',
      body: 'x',
      htmlBody: undefined,
      attachments: [],
      includeSignature: false,
    };
    await s.deps().writerFor('a').createDraft(draft, undefined);
    expect((await s.reader.listDrafts(0, 9)).total).toBe(1);
    expect(await s.reader.search('in:drafts', 0, 9)).toEqual({ total: 0, messages: [] });
  });

  it('counts the days of a date condition from now', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail({ receivedAt: new Date(NOW - 5 * 86_400_000) }));
    box.put('INBOX', 2, fakeMail({ receivedAt: new Date(NOW - 5 * 86_400_000 - 1) }));
    box.put('INBOX', 3, fakeMail({ receivedAt: undefined }));
    const s = await ready('imap', hiding({ field: 'date', rel: 'older', days: 5 }), box);
    expect(uidsOf(await s.reader.search('', 0, 9))).toEqual([1]);
  });
});

describe('what a search tells about hidden mail', () => {
  const word = 'Zanzibar';
  const RULES: [string, Provider, string, FilterRule][] = [
    ['a sender', 'imap', '', hiding(FROM_BANK)],
    ['a sender', 'gmail', '', hiding(FROM_BANK)],
    ['a label', 'gmail', '', hiding(labelled('is', 'Bank'))],
    ['a label pattern', 'gmail', '', hiding(labelled('has', 'an'))],
    ['a label with a quote', 'gmail', '', hiding(labelled('has', '"q"'))],
    ['a label', 'gmail', 'in:trash ', hiding(labelled('is', 'Bank'))],
    ['a label and a sender', 'gmail', 'in:trash ', hiding(labelled('is', 'Bank'), FROM_BANK)],
  ];
  it.each(RULES)('nothing: %s on %s %s', async (_what, provider, where, rule) => {
    const box = mailboxFor(provider).folder('Bank').folder('A "q"');
    const folder = provider === 'imap' ? 'INBOX' : where === '' ? ALL : TRASH;
    for (let uid = 1; uid <= 5; uid += 1) box.put(folder, uid, fakeMail({ body: 'plain' }));
    for (let uid = 6; uid <= 9; uid += 1) {
      box.put(
        folder,
        uid,
        bank({ subject: `${word} code`, labels: new Set(['Bank', 'A "q"', '\\Inbox']) }),
      );
    }
    const s = await ready(provider, rule, box);
    await s.reader.search(where, 0, 20);
    const ask = async (query: string) => {
      box.commands.length = 0;
      const page = JSON.stringify(await s.reader.search(where + query, 0, 20));
      const asked = query.replace('from:', '');
      return { page, commands: box.commands.map((line) => line.replaceAll(asked, 'QUERY')) };
    };
    for (const [hit, miss] of [
      [word, 'Kathmandu'],
      ['from:bank', 'from:nobody'],
    ] as const) {
      const hidden = await ask(hit);
      expect(hidden).toEqual(await ask(miss));
      expect(JSON.parse(hidden.page)).toEqual({ total: 0, messages: [] });
    }
    // The question itself does find them on the server, and all is counted after the filter.
    const all = await s.reader.search(where, 0, 20);
    expect([all.total, uidsOf(all)]).toEqual([5, [5, 4, 3, 2, 1]]);
  });

  it('nothing in the commands of a search that also finds visible mail', async () => {
    const box = mailboxFor('gmail').folder('Bank');
    box.put(ALL, 1, fakeMail({ subject: 'one' }));
    box.put(ALL, 2, fakeMail({ subject: 'two' }));
    box.put(ALL, 3, fakeMail({ subject: 'one', labels: new Set(['Bank']) }));
    const s = await ready('gmail', hiding(labelled('is', 'Bank')), box);
    const ask = async (query: string) => {
      box.commands.length = 0;
      expect((await s.reader.search(query, 0, 20)).total).toBe(1);
      return box.commands.map((line) => line.replace(query, 'Q').replace(/^FETCH \d/, 'FETCH n'));
    };
    expect(await ask('one')).toEqual(await ask('two'));
  });
});

describe('a change during a search', () => {
  const BANK = hiding(labelled('is', 'Bank'));
  /** Runs before the nth FETCH of labels. */
  const beforeCheck = (box: FakeMailbox, change: (nth: number) => void) => {
    let nth = 0;
    box.onCommand = (line) => {
      if (line.startsWith('FETCH') && line.endsWith('labels')) change(++nth);
    };
  };
  const two = () => {
    const box = mailboxFor('gmail').folder('Bank');
    const mails = [1, 2].map((uid) => box.put(ALL, uid, fakeMail()));
    return { box, mails };
  };

  it('of a label hides the mail and starts the search again', async () => {
    const { box, mails } = two();
    const s = await ready('gmail', BANK, box);
    // Only the check asks for labels here: the index knows them from the label search.
    beforeCheck(box, (nth) => {
      if (nth === 1) mails[1]?.labels.add('Bank');
    });
    const page = await s.reader.search('', 0, 9);
    expect([page.total, uidsOf(page)]).toEqual([1, [1]]);
  });

  it('twice in a row is an error', async () => {
    const { box, mails } = two();
    const s = await ready('gmail', BANK, box);
    beforeCheck(box, (nth) => mails[2 - nth]?.labels.add('Bank'));
    await expect(s.reader.search('', 0, 9)).rejects.toMatchObject({ code: 'search_failed' });
    box.onCommand = undefined;
    expect((await s.reader.search('', 0, 9)).total).toBe(0);
  });

  it('of a label hides an own draft too', async () => {
    const box = mailboxFor('gmail').folder('Bank').folder('[Gmail]/Piszkozatok', '\\Drafts');
    const s = setup('gmail', BANK, box);
    const draft = {
      to: ['friend@example.com'],
      cc: [],
      bcc: [],
      subject: 'Mine',
      body: 'x',
      htmlBody: undefined,
      attachments: [],
      includeSignature: false,
    };
    await s.deps().writerFor('a').createDraft(draft, undefined);
    const [uid = 0] = box.uids('[Gmail]/Piszkozatok');
    const mail = box.mail('[Gmail]/Piszkozatok', uid) ?? fakeMail();
    box.put(ALL, 1, mail);
    s.index.sync(s.snapshot);
    expect((await s.reader.search('', 0, 9)).total).toBe(1);
    beforeCheck(box, () => mail.labels.add('Bank'));
    expect(await s.reader.search('', 0, 9)).toEqual({ total: 0, messages: [] });
  });

  it('of the name of the label shows nothing', async () => {
    const { box, mails } = two();
    mails[1]?.labels.add('Bank');
    const s = await ready('gmail', BANK, box);
    // Renamed after the folders were listed, so the search for the old name finds nothing.
    box.onCommand = (line) => {
      if (!line.includes('label:')) return;
      box.folders.delete('Bank');
      box.folder('Savings');
      mails[1]?.labels.delete('Bank');
      mails[1]?.labels.add('Savings');
    };
    await expect(s.reader.search('', 0, 9)).rejects.toMatchObject({ code: 'filter_broken' });
  });

  it('leaves out a mail that is gone by then', async () => {
    const { box } = two();
    const s = await ready('gmail', BANK, box);
    beforeCheck(box, () => box.folders.get(ALL)?.mails.delete(2));
    expect(uidsOf(await s.reader.search('', 0, 9))).toEqual([1]);
    expect((await s.reader.search('', 0, 9)).total).toBe(1);
  });

  it('of the filter leaves a request with its own rule', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail());
    box.put('INBOX', 2, bank());
    const s = await ready('imap', hiding(FROM_BANK), box);
    const other = snapshotWith(hiding({ field: 'from', rel: 'has', value: 'friend' }));
    s.index.sync(other);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await expect(s.reader.search('', 0, 9)).rejects.toMatchObject({ code: 'filter_preparing' });
    expect(uidsOf(await s.deps(other).providerFor('a').search('', 0, 9))).toEqual([2]);
  });
});

describe('a Gmail account set up as another server', () => {
  it('shows nothing under a filter on folders: a mail in the inbox can be in the hidden one too', async () => {
    const box = mailboxFor('gmail').folder('Bank');
    box.put('INBOX', 1, fakeMail({ labels: new Set(['Bank']) }));
    const { reader } = setup('imap', hiding(labelled('is', 'Bank')), box);
    const ref = { account: 'a', mailbox: 'INBOX', uidValidity: UID_VALIDITY, uid: 1 };
    const broken = { code: 'filter_broken' };
    await expect(reader.getMessage(ref, 'plain')).rejects.toMatchObject(broken);
    await expect(reader.search('', 0, 9)).rejects.toMatchObject(broken);
  });

  it('is filtered as any other server by a rule on the sender', async () => {
    const box = mailboxFor('gmail');
    box.put('INBOX', 1, fakeMail({ subject: 'Lunch' }));
    const { reader } = setup('imap', hiding(FROM_BANK), box);
    const ref = { account: 'a', mailbox: 'INBOX', uidValidity: UID_VALIDITY, uid: 1 };
    expect((await reader.getMessage(ref, 'plain')).subject).toBe('Lunch');
  });
});

describe('the labels of a search on Gmail', () => {
  const labelSearches = (box: FakeMailbox) =>
    searched(box).filter((line) => line.includes('label:') || line.includes('in:'));

  it('are asked for 20 at a time', async () => {
    const box = mailboxFor('gmail').folder('Other');
    for (let n = 1; n <= 45; n += 1) {
      const name = `Ügyek/Tárgy-${String(n)}`;
      box.folder(name);
      box.put(ALL, n, fakeMail({ labels: new Set([name]) }));
    }
    box.put(ALL, 46, fakeMail({ labels: new Set(['Other']) }));
    const s = await ready('gmail', hiding(labelled('is', 'ügyek/*')), box);
    expect(uidsOf(await s.reader.search('', 0, 50))).toEqual([46]);
    expect(labelSearches(box)).toHaveLength(3);
    expect(labelSearches(box)[0]).toContain('label:\\"Ügyek/Tárgy-1\\" OR label:');
  });

  it.each([
    ['Számla', 1],
    ['Ügyek/Számla/Régi', 1],
    ['2027-es', 1],
    // Not measured on Gmail, so not trusted to a search.
    ['Két szó', 0],
    ['a.b', 0],
    ['a_b', 0],
    ['R&D', 0],
    ['Счёт', 0],
    ['A "b" c', 0],
    ['A” b', 0],
    ['back\\slash', 0],
    ['🙂', 0],
    ['+++', 0],
  ])('%s: %i searches', async (name, count) => {
    const box = mailboxFor('gmail').folder(name).folder('Other');
    box.put(ALL, 1, fakeMail({ labels: new Set([name]) }));
    box.put(ALL, 2, fakeMail({ labels: new Set(['Other']) }));
    box.put(ALL, 3, fakeMail());
    const s = await ready('gmail', hiding(labelled('is', name)), box);
    expect(uidsOf(await s.reader.search('', 0, 9))).toEqual([3, 2]);
    expect(labelSearches(box)).toHaveLength(count);
  });

  it('tell two names apart that Gmail searches as one', async () => {
    const box = mailboxFor('gmail').folder('Work/Pay').folder('work-pay');
    box.put(ALL, 1, fakeMail({ labels: new Set(['Work/Pay']) }));
    box.put(ALL, 2, fakeMail({ labels: new Set(['work-pay']) }));
    const s = await ready('gmail', showing(labelled('is', 'Work/Pay')), box);
    expect(uidsOf(await s.reader.search('', 0, 9))).toEqual([1]);
    // One search serves a rule that wants both.
    const both = snapshotWith(showing(labelled('has', 'work')), [], { provider: 'gmail' });
    s.index.sync(both);
    box.commands.length = 0;
    expect(uidsOf(await s.deps(both).providerFor('a').search('', 0, 9))).toEqual([2, 1]);
    expect(labelSearches(box)).toHaveLength(1);
  });

  it('are the system ones too, by their own operators', async () => {
    const box = mailboxFor('gmail');
    box.put(ALL, 1, fakeMail({ labels: new Set(['\\Inbox']) }));
    box.put(ALL, 2, fakeMail({ labels: new Set(['\\Starred']) }));
    box.put(ALL, 3, fakeMail());
    const rule = hiding(
      labelled('is', 'INBOX'),
      labelled('is', 'STARRED'),
      labelled('is', 'TRASH'),
    );
    const s = await ready('gmail', rule, box);
    expect(uidsOf(await s.reader.search('', 0, 9))).toEqual([3]);
    expect(labelSearches(box)).toHaveLength(1);
    expect(searched(box).filter((line) => line.includes('is:starred'))).toHaveLength(1);
  });

  it("take in that of an own folder that only looks like Gmail's All Mail", async () => {
    const box = new FakeMailbox(true).folder('INBOX').folder('Minden levél', '\\All');
    box.put('Minden levél', 1, fakeMail());
    const s = await ready('gmail', hiding(labelled('has', 'minden')), box);
    expect(await s.reader.search('', 0, 9)).toEqual({ total: 0, messages: [] });
  });

  it('are read from the mails in the trash', async () => {
    const box = mailboxFor('gmail').folder('Bank');
    box.put(TRASH, 1, fakeMail({ labels: new Set(['Bank']) }));
    box.put(TRASH, 2, fakeMail());
    const s = await ready('gmail', hiding(labelled('is', 'Bank')), box);
    expect(uidsOf(await s.reader.search('in:trash', 0, 9))).toEqual([2]);
    expect(labelSearches(box)).toEqual([]);
    const all = snapshotWith(hiding(labelled('is', 'TRASH')), [], { provider: 'gmail' });
    s.index.sync(all);
    const page = await s.deps(all).providerFor('a').search('in:trash', 0, 9);
    expect(page).toEqual({ total: 0, messages: [] });
  });
});

describe('a search before the index is ready', () => {
  /** The server does not answer after the first FETCH of the build until `go`. */
  function held(box: FakeMailbox) {
    let go: () => void = () => undefined;
    const opening = new Promise<void>((resolve) => {
      go = resolve;
    });
    box.onCommand = (line) => (line.startsWith('FETCH') && box.fetches > 1 ? opening : undefined);
    return () => {
      go();
    };
  }

  it('waits 5 seconds, then says how far it is', async () => {
    const box = mailboxFor('imap');
    for (let uid = 1; uid <= 1200; uid += 1) box.put('INBOX', uid, fakeMail());
    const go = held(box);
    const s = setup('imap', hiding(FROM_BANK), box);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let outcome = '';
    // It looks at the folder between two batches, and then waits without the lock.
    void s.reader
      .search('', 0, 9)
      .then(() => 'found', String)
      .then((text) => {
        outcome = text;
      });
    s.index.sync(s.snapshot);
    // Not vi.waitFor, which moves the clock.
    while (box.fetches < 2) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(4999);
    expect(outcome).toBe('');
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toContain('is being prepared for searching (41%)');
    go();
    expect((await s.reader.search('', 0, 9)).total).toBe(1200);
  });

  it('never gives a part of the answer, nor waits for ever, with 50 at once', async () => {
    const box = mailboxFor('imap');
    for (let uid = 1; uid <= 1200; uid += 1) {
      box.put('INBOX', uid, uid % 2 === 0 ? bank() : fakeMail());
    }
    const s = setup('imap', hiding(FROM_BANK), box);
    // Each answer takes a moment, so the searches run between the batches.
    box.onCommand = () => new Promise((resolve) => setImmediate(resolve));
    const early = Array.from({ length: 25 }, () => s.reader.search('', 0, 5));
    s.index.sync(s.snapshot);
    const late = Array.from({ length: 25 }, () => s.reader.search('', 0, 5));
    const outcomes = await Promise.all(
      [...early, ...late].map((run) => run.then((page) => page.total, String)),
    );
    expect(outcomes).toHaveLength(50);
    for (const outcome of outcomes) {
      if (outcome !== 600) expect(outcome).toContain('is being prepared for searching');
    }
    expect(outcomes).toContain(600);
    expect((await s.reader.search('', 0, 5)).total).toBe(600);
  });

  it('leaves the results of the other account alone', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail());
    const open = mailboxFor('imap');
    open.put('INBOX', 1, fakeMail({ subject: 'Open' }));
    const s = setup('imap', hiding(FROM_BANK), box);
    // No sync: nobody builds the index, so it is not ready.
    const free = buildSnapshot([accountRow('b')], [], new URL('https://mail.example.com'));
    const endpoint = free.byPath.get('/mcp');
    if (endpoint === undefined) throw new Error('no /mcp');
    const depsFor = mailAccess(
      new ImapPool(() => Promise.resolve(open.client)),
      () => Promise.reject(new Error('nothing is sent here')),
      () => undefined,
      new OwnDrafts(databases[0] ?? openCurrent(), () => NOW),
      () => NOW,
      s.index,
      new SeenLabels(),
    );
    const readers: MailProvider[] = [s.reader, depsFor(free, endpoint).providerFor('b')];
    const result = await searchAccounts(readers, '', 9, undefined);
    expect(result.messages.map((m) => m.subject)).toEqual(['Open']);
    expect(result.errors).toMatchObject([{ account: 'a', code: 'filter_preparing' }]);
  });

  it('says first what is wrong with the filter or the folder, and builds nothing for it', async () => {
    const box = mailboxFor('imap').folder('Bank');
    const s = await ready('imap', hiding(labelled('is', 'Bank')), box);
    for (const [query, code] of [
      ['in:all', 'not_permitted'],
      ['in:Nowhere', 'mailbox_not_found'],
      ['is:muted', 'unsupported_query'],
    ] as const) {
      await expect(s.reader.search(query, 0, 9), query).rejects.toMatchObject({ code });
    }
    box.folders.delete('Bank');
    for (const query of ['', 'in:trash']) {
      await expect(s.reader.search(query, 0, 9), query).rejects.toMatchObject({
        code: 'filter_broken',
      });
    }
    expect(box.commands.filter((line) => !line.startsWith('OPEN') && line !== 'LIST')).toEqual([]);
  });

  it('gives the error of the mail server when the index cannot be built', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail());
    const s = setup('imap', hiding(FROM_BANK), box);
    box.onCommand = (line) => {
      if (line.startsWith('SEARCH')) throw new Error('ECONNRESET');
    };
    s.index.sync(s.snapshot);
    await expect(s.reader.search('', 0, 9)).rejects.toThrow('ECONNRESET');
  });

  it('does not keep the other tools waiting', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail());
    const s = setup('imap', hiding(FROM_BANK), box);
    // Never synced, so never ready: a message by its id needs no index.
    const ref = { account: 'a', mailbox: 'INBOX', uidValidity: '7', uid: 1 };
    await expect(s.reader.getMessage(ref, 'metadata')).resolves.toMatchObject({ mailbox: 'INBOX' });
  });
});
