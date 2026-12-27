import { describe, expect, it } from 'vitest';
import type {
  FetchMessageObject,
  ListResponse,
  MailboxLockOptions,
  MailboxObject,
  SearchObject,
} from 'imapflow';
import { ImapMailProvider } from '../../src/mail/imap-provider.js';
import { ImapPool } from '../../src/imap/pool.js';
import type { ImapClient } from '../../src/imap/client.js';
import { decodeThreadId } from '../../src/ids.js';
import { accountNamed } from './account-fixture.js';
import { unfiltered } from '../../src/mail/visibility.js';
import { noIndex } from './index-fixture.js';

const ACCOUNT = accountNamed('personal', { key: 'k1', provider: 'gmail' });

const ALL_MAIL = '[Gmail]/Összes levél';
const TRASH = '[Gmail]/Kuka';
const SPAM = '[Gmail]/Spam';

function fakeGmail(messages: FetchMessageObject[]) {
  const searches: { mailbox: string; query: SearchObject }[] = [];
  const locks: { path: string; options: MailboxLockOptions | undefined }[] = [];
  let opened = '';
  const client = {
    usable: true,
    get mailbox(): MailboxObject {
      return { path: opened, uidValidity: 5n } as MailboxObject;
    },
    list: () =>
      Promise.resolve([
        { path: 'INBOX', specialUse: '\\Inbox' },
        { path: ALL_MAIL, specialUse: '\\All' },
        { path: TRASH, specialUse: '\\Trash' },
        { path: SPAM, specialUse: '\\Junk' },
      ] as Partial<ListResponse>[] as ListResponse[]),
    getMailboxLock: (path: string, options?: MailboxLockOptions) => {
      locks.push({ path, options });
      opened = path;
      return Promise.resolve({ path, release: () => undefined });
    },
    search: (query: SearchObject) => {
      searches.push({ mailbox: opened, query });
      return Promise.resolve(messages.map((m) => m.uid));
    },
    fetchAll: () => Promise.resolve(messages),
    fetchOne: (uid: string) =>
      Promise.resolve(messages.find((m) => String(m.uid) === uid) ?? false),
    on: () => undefined,
    logout: () => Promise.resolve(),
  } as Partial<ImapClient> as ImapClient;
  return { client, searches, locks };
}

describe('ImapMailProvider on Gmail', () => {
  const message: FetchMessageObject = {
    seq: 1,
    uid: 77,
    threadId: '1790000000000000001',
    labels: new Set(['\\Inbox', 'Work']),
    flags: new Set(['\\Seen']),
    envelope: { subject: 'Hello', date: new Date('2026-11-20T10:00:00Z') },
  };

  it('passes the query to X-GM-RAW in All Mail and returns Gmail thread ids', async () => {
    const fake = fakeGmail([message]);
    const provider = new ImapMailProvider(
      ACCOUNT,
      new ImapPool(() => Promise.resolve(fake.client)),
      unfiltered,
      noIndex,
    );
    const page = await provider.search('from:bob newer_than:7d', 0, 20);
    expect(fake.searches).toEqual([
      { mailbox: ALL_MAIL, query: { gmraw: 'from:bob newer_than:7d' } },
    ]);
    expect(page.messages[0]?.account).toBe('personal');
    expect(page.messages[0]?.labels).toEqual(['\\Inbox', 'Work']);
    expect(decodeThreadId(page.messages[0]?.threadId ?? '')).toEqual({
      kind: 'gmail',
      account: 'k1',
      gmailThreadId: '1790000000000000001',
    });
  });

  it('searches the trash and spam, which All Mail leaves out, for in:trash and in:spam', async () => {
    const fake = fakeGmail([message]);
    const provider = new ImapMailProvider(
      ACCOUNT,
      new ImapPool(() => Promise.resolve(fake.client)),
      unfiltered,
      noIndex,
    );
    await provider.search('from:bob in:trash subject:"in:spam talk"', 0, 20);
    await provider.search('IN:SPAM', 0, 20);
    await provider.search('in:trashcan constructor', 0, 20);
    // The in: aliases of the trash and spam select them too, as on other accounts.
    await provider.search('in:bin hello', 0, 20);
    await provider.search('in:junk', 0, 20);
    await provider.search('in:constructor', 0, 20);
    expect(fake.searches).toEqual([
      { mailbox: TRASH, query: { gmraw: 'from:bob subject:"in:spam talk"' } },
      { mailbox: SPAM, query: { all: true } },
      { mailbox: ALL_MAIL, query: { gmraw: 'in:trashcan constructor' } },
      { mailbox: TRASH, query: { gmraw: 'hello' } },
      { mailbox: SPAM, query: { all: true } },
      { mailbox: ALL_MAIL, query: { gmraw: 'in:constructor' } },
    ]);
  });

  it('refuses in:trash together with in:spam', async () => {
    const fake = fakeGmail([message]);
    const provider = new ImapMailProvider(
      ACCOUNT,
      new ImapPool(() => Promise.resolve(fake.client)),
      unfiltered,
      noIndex,
    );
    await expect(provider.search('in:trash in:spam', 0, 20)).rejects.toMatchObject({
      code: 'unsupported_query',
    });
    expect(fake.searches).toEqual([]);
  });

  it('searches threads by X-GM-THRID', async () => {
    const fake = fakeGmail([message]);
    const provider = new ImapMailProvider(
      ACCOUNT,
      new ImapPool(() => Promise.resolve(fake.client)),
      unfiltered,
      noIndex,
    );
    await provider.getThread(
      { kind: 'gmail', account: 'k1', gmailThreadId: '1790000000000000001' },
      'metadata',
    );
    expect(fake.searches).toEqual([
      { mailbox: ALL_MAIL, query: { threadId: '1790000000000000001' } },
    ]);
  });

  it('finds a message by X-GM-MSGID in All Mail, with its thread', async () => {
    const fake = fakeGmail([message]);
    const provider = new ImapMailProvider(
      ACCOUNT,
      new ImapPool(() => Promise.resolve(fake.client)),
      unfiltered,
      noIndex,
    );
    expect(await provider.findGmailMessage('1790000000000000002')).toEqual({
      ref: { account: 'k1', mailbox: ALL_MAIL, uidValidity: '5', uid: 77 },
      gmailThreadId: '1790000000000000001',
    });
    expect(fake.searches).toEqual([
      { mailbox: ALL_MAIL, query: { emailId: '1790000000000000002' } },
    ]);
    expect(fake.locks).toEqual([{ path: ALL_MAIL, options: { readOnly: true } }]);
  });

  it('answers null for a message id it does not have', async () => {
    const provider = new ImapMailProvider(
      ACCOUNT,
      new ImapPool(() => Promise.resolve(fakeGmail([]).client)),
      unfiltered,
      noIndex,
    );
    expect(await provider.findGmailMessage('1790000000000000002')).toBeNull();
  });

  it('refuses a Gmail message lookup on another provider', async () => {
    const provider = new ImapMailProvider(
      { ...ACCOUNT, provider: 'imap' },
      new ImapPool(() => Promise.resolve(fakeGmail([message]).client)),
      unfiltered,
      noIndex,
    );
    await expect(provider.findGmailMessage('1790000000000000002')).rejects.toThrow(
      'Account "personal" is not a Gmail account.',
    );
  });

  // The GreenMail test cannot catch a read-write SELECT: imapflow fetches with BODY.PEEK[],
  // which leaves \Seen unset either way (measured), so the EXAMINE rule is checked here.
  it('opens every mailbox read-only', async () => {
    const fake = fakeGmail([message]);
    const provider = new ImapMailProvider(
      ACCOUNT,
      new ImapPool(() => Promise.resolve(fake.client)),
      unfiltered,
      noIndex,
    );
    await provider.search('', 0, 20);
    await provider.getMessage(
      { account: 'k1', mailbox: ALL_MAIL, uidValidity: '5', uid: 77 },
      'metadata',
    );
    await provider.getThread(
      { kind: 'gmail', account: 'k1', gmailThreadId: '1790000000000000001' },
      'metadata',
    );
    expect(fake.locks).toEqual([
      { path: ALL_MAIL, options: { readOnly: true } },
      { path: ALL_MAIL, options: { readOnly: true } },
      { path: ALL_MAIL, options: { readOnly: true } },
    ]);
  });
});
