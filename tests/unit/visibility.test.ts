import { SeenLabels } from '../../src/filter/seen-labels.js';
import type { FetchMessageObject } from 'imapflow';
import { describe, expect, it } from 'vitest';
import type { AccountFilter } from '../../src/config/snapshot.js';
import type { Condition, FilterRule } from '../../src/filter/rule.js';
import { withMailbox } from '../../src/imap/mailbox-lock.js';
import type { DraftOwners } from '../../src/mail/draft-owners.js';
import { unfiltered, visibilityFor } from '../../src/mail/visibility.js';
import { accountNamed } from './account-fixture.js';
import { noDraftOwners } from './draft-owners-fixture.js';
import { FakeMailbox, fakeMail } from './fake-mailbox.js';

const NOW = Date.parse('2026-12-20T10:00:00Z');
const NONE: AccountFilter = { kind: 'none' };
const half = (op: 'and' | 'or', items: Condition[]) => ({ op, items });
const hide = (...items: Condition[]): AccountFilter => ({
  kind: 'rules',
  rules: [{ show: half('and', []), hide: half('or', items) }],
});
const label = (value: string): Condition => ({ field: 'label', rel: 'is', value });

function visibility(
  provider: 'gmail' | 'imap',
  filter: AccountFilter,
  options: {
    allFilters?: AccountFilter;
    drafts?: DraftOwners;
    all?: string;
    seen?: SeenLabels;
  } = {},
) {
  const { allFilters = filter, drafts = noDraftOwners, all, seen = new SeenLabels() } = options;
  const mailboxes = all === undefined ? {} : { all };
  const account = accountNamed('a', { provider, mailboxes });
  return visibilityFor({ account, filter, allFilters, drafts, clock: () => NOW, seen });
}

/** Asks about UIDs of INBOX, or of another folder, under a lock as every caller does. */
function check(
  box: FakeMailbox,
  asked: ReturnType<typeof visibility>,
  uids: number[],
  ownDrafts = false,
  path = 'INBOX',
) {
  return withMailbox(box.client, path, { access: 'read', from: 'id' }, (mailbox) =>
    asked.check(box.client, mailbox, uids, { ownDrafts }),
  );
}

describe('visibilityFor', () => {
  it('is unfiltered only when no endpoint has a filter', async () => {
    expect(visibility('gmail', NONE)).toBe(unfiltered);
    const elsewhere = visibility('gmail', NONE, { allFilters: hide(label('Bank')) });
    expect(elsewhere).not.toBe(unfiltered);
    const box = new FakeMailbox(true).folder('INBOX');
    expect(await check(box, elsewhere, [1, 2])).toEqual({ visible: [1, 2], hidden: [] });
    expect([box.lists, box.fetches]).toEqual([0, 0]);
    await expect(elsewhere.assertFreeName(box.client, 'Bank')).rejects.toMatchObject({
      code: 'not_permitted',
    });
  });
});

describe('what the overview learns', () => {
  const account = (provider: 'gmail' | 'imap') => accountNamed('a', { provider });

  it('is the names a rule was held against, also when one is gone, and the newest list', async () => {
    const box = new FakeMailbox(true).folder('INBOX').folder('Bank');
    const seen = new SeenLabels();
    const asked = visibility('gmail', hide(label('Bank')), { seen });
    expect(seen.of(account('gmail'))).toBeUndefined();
    await asked.assertUsable(box.client);
    expect(seen.of(account('gmail'))).toContain('Bank');

    const renamed = new FakeMailbox(true).folder('INBOX').folder('Money');
    renamed.put('INBOX', 1, fakeMail());
    await expect(check(renamed, asked, [1])).rejects.toMatchObject({ code: 'filter_broken' });
    expect(seen.of(account('gmail'))).toContain('Money');
    expect(seen.of(account('gmail'))).not.toContain('Bank');

    await asked.assertUsable(box.client);
    expect(seen.of(account('gmail'))).toContain('Bank');
  });

  it('is null for Gmail set up as another server, and nothing about another connection', async () => {
    const seen = new SeenLabels();
    const box = new FakeMailbox(true).folder('INBOX').folder('Bank');
    const asked = visibility('imap', hide(label('Bank')), { seen });
    await expect(asked.assertUsable(box.client)).rejects.toMatchObject({ code: 'filter_broken' });
    expect(seen.of(account('imap'))).toBeNull();
    expect(seen.of(account('gmail'))).toBeUndefined();
    expect(seen.of({ ...account('imap'), connectionKey: 'newer' })).toBeUndefined();
  });
});

describe('Visibility.check', () => {
  it('keeps the order asked and leaves out what does not exist', async () => {
    const box = new FakeMailbox(false).folder('INBOX');
    for (const uid of [1, 2, 3, 4]) {
      box.put('INBOX', uid, fakeMail({ subject: uid % 2 === 0 ? 'odd' : 'even' }));
    }
    const asked = visibility('imap', hide({ field: 'subject', rel: 'is', value: 'odd' }));
    expect(await check(box, asked, [4, 9, 3, 2, 1])).toEqual({ visible: [3, 1], hidden: [4, 2] });
  });

  it('asks for many messages in several commands', async () => {
    const box = new FakeMailbox(false).folder('INBOX');
    const uids = Array.from({ length: 1001 }, (_, i) => i + 1);
    for (const uid of uids) box.put('INBOX', uid, fakeMail());
    const asked = visibility('imap', hide({ field: 'subject', rel: 'is', value: 'x' }));
    expect((await check(box, asked, uids)).visible).toEqual(uids);
    expect(box.fetches).toBe(3);
  });

  it('has to pass every rule', async () => {
    const box = new FakeMailbox(false).folder('INBOX');
    box.put('INBOX', 1, fakeMail({ subject: 'a b' }));
    box.put('INBOX', 2, fakeMail({ subject: 'a' }));
    const only = (value: string): FilterRule => ({
      show: half('and', [{ field: 'subject', rel: 'has', value }]),
      hide: half('or', []),
    });
    const asked = visibility('imap', { kind: 'rules', rules: [only('a'), only('b')] });
    expect(await check(box, asked, [1, 2])).toEqual({ visible: [1], hidden: [2] });
  });

  it('takes the arrival time and the injected clock', async () => {
    const box = new FakeMailbox(false).folder('INBOX');
    box.put('INBOX', 1, fakeMail({ receivedAt: new Date(NOW - 86_400_000) }));
    box.put('INBOX', 2, fakeMail({ receivedAt: new Date(NOW - 11 * 86_400_000) }));
    box.put('INBOX', 3, fakeMail({ receivedAt: undefined }));
    box.put('INBOX', 4, fakeMail({ receivedAt: new Date('nonsense') }));
    const asked = visibility('imap', hide({ field: 'date', rel: 'older', days: 10 }));
    expect(await check(box, asked, [1, 2, 3, 4])).toEqual({ visible: [1], hidden: [2, 3, 4] });
  });

  it.each<[string, 'gmail' | 'imap', Condition, keyof FetchMessageObject]>([
    ['envelope', 'imap', { field: 'subject', rel: 'is', value: 'x' }, 'envelope'],
    ['structure', 'imap', { field: 'attach', rel: 'yes' }, 'bodyStructure'],
    ['labels', 'gmail', label('Work'), 'labels'],
  ])(
    'hides a message the server sent without its %s',
    async (_what, provider, condition, field) => {
      const box = new FakeMailbox(provider === 'gmail').folder('INBOX').folder('Work');
      box.put('INBOX', 1, fakeMail());
      const asked = visibility(provider, hide(condition));
      expect((await check(box, asked, [1])).visible).toEqual([1]);
      const fetchAll = box.client.fetchAll.bind(box.client);
      box.client.fetchAll = async (...args) =>
        (await fetchAll(...args)).map((msg) => ({ ...msg, [field]: undefined }));
      expect((await check(box, asked, [1])).hidden).toEqual([1]);
    },
  );

  it('shows an own draft only when asked to, and never by a missing Gmail id', async () => {
    const box = new FakeMailbox(true).folder('INBOX');
    const { emailId } = box.put('INBOX', 1, fakeMail({ subject: 'x' }));
    const drafts: DraftOwners = { ...noDraftOwners, owns: (draft) => draft.key === emailId };
    const asked = visibility('gmail', hide({ field: 'subject', rel: 'is', value: 'x' }), {
      drafts,
    });
    expect((await check(box, asked, [1], true)).visible).toEqual([1]);
    expect((await check(box, asked, [1], false)).hidden).toEqual([1]);
    const fetchAll = box.client.fetchAll.bind(box.client);
    box.client.fetchAll = async (...args) =>
      (await fetchAll(...args)).map((msg) => ({ ...msg, emailId: undefined }));
    expect((await check(box, asked, [1], true)).hidden).toEqual([1]);
  });

  it('lists the folders once per lock, and again in the next one', async () => {
    const box = new FakeMailbox(true).folder('INBOX').folder('Bank');
    box.put('INBOX', 1, fakeMail());
    const asked = visibility('gmail', hide(label('Bank')));
    await withMailbox(box.client, 'INBOX', { access: 'read', from: 'id' }, async (mailbox) => {
      await asked.assertMailbox(box.client, mailbox);
      await asked.assertVisible(box.client, mailbox, 1);
    });
    expect(box.lists).toBe(1);
    box.folders.delete('Bank');
    await expect(check(box, asked, [1])).rejects.toMatchObject({ code: 'filter_broken' });
  });

  it('refuses the folder the owner set as the one with all mail', async () => {
    const box = new FakeMailbox(false).folder('Everything').folder('Bank');
    const asked = visibility('imap', hide(label('Bank')), { all: 'Everything' });
    await expect(check(box, asked, [], false, 'Everything')).rejects.toMatchObject({
      code: 'not_permitted',
    });
  });
});

describe('the texts of the filter errors', () => {
  it('name nothing of the rule', async () => {
    const box = new FakeMailbox(false).folder('INBOX');
    box.put('INBOX', 1, fakeMail({ subject: 'Bank' }));
    const errors: string[] = [];
    const collect = async (run: Promise<void>) => {
      errors.push(await run.then(() => 'no error', String));
    };
    const broken = visibility('imap', hide(label('Bank')));
    await collect(broken.assertUsable(box.client));
    await collect(broken.assertFreeName(box.client, 'Bank'));
    const hiding = visibility('imap', hide({ field: 'subject', rel: 'is', value: 'Bank' }));
    await collect(
      withMailbox(box.client, 'INBOX', { access: 'read', from: 'id' }, (mailbox) =>
        hiding.assertVisible(box.client, mailbox, 1),
      ),
    );
    expect(errors).toHaveLength(3);
    for (const text of errors) {
      expect(text).toContain('MailError: ');
      expect(text).not.toContain('Bank');
    }
  });
});
