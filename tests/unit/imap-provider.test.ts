import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type {
  DownloadObject,
  DownloadOptions,
  FetchMessageObject,
  FetchQueryObject,
  MailboxObject,
  MessageEnvelopeObject,
  MessageStructureObject,
} from 'imapflow';
import {
  ATTACHMENT_LIMIT_BYTES,
  ImapMailProvider,
  THREAD_MESSAGE_LIMIT,
} from '../../src/mail/imap-provider.js';
import { ImapPool } from '../../src/imap/pool.js';
import type { ImapClient } from '../../src/imap/client.js';
import { BODY_TEXT_LIMIT_BYTES, RAW_LIMIT_BYTES } from '../../src/mail/body.js';
import { decodeMessageId, decodeThreadId } from '../../src/ids.js';
import { accountNamed, testAccount } from './account-fixture.js';
import { unfiltered } from '../../src/mail/visibility.js';
import { noIndex } from './index-fixture.js';

const ACCOUNT = accountNamed('work');
/** An account the owner renamed: its key is not its AI id (D54). */
const RENAMED = testAccount({ key: 'k1', id: 'office' });

/** A mail with a short text part and a 30 MB attachment. */
const STRUCTURE: MessageStructureObject = {
  type: 'multipart/mixed',
  childNodes: [
    { part: '1', type: 'text/plain', parameters: { charset: 'utf-8' }, size: 11 },
    {
      part: '2',
      type: 'application/pdf',
      disposition: 'attachment',
      dispositionParameters: { filename: 'big.pdf' },
      encoding: 'base64',
      size: 30 * 1024 * 1024,
    },
  ],
};

interface Fake {
  client: ImapClient;
  fetchQueries: FetchQueryObject[];
  downloads: { uid: string; part: string }[];
  /** The options of every download call, in order. */
  downloadOptions: (DownloadOptions | undefined)[];
}

function fakeServer(
  uids: number[],
  searchResult: number[] | false | 'no-mailbox' = uids,
  structure: MessageStructureObject = STRUCTURE,
  partText = 'Hello text\n',
  envelope: MessageEnvelopeObject = { replyTo: [{ name: 'Desk', address: 'desk@example.org' }] },
): Fake {
  const fetchQueries: FetchQueryObject[] = [];
  const downloads: { uid: string; part: string }[] = [];
  const downloadOptions: (DownloadOptions | undefined)[] = [];
  const message = (uid: number): FetchMessageObject => ({
    seq: uid,
    uid,
    size: 30 * 1024 * 1024 + 500,
    bodyStructure: structure,
    envelope: {
      subject: `mail ${String(uid)}`,
      messageId: `<m${String(uid)}@example.org>`,
      ...envelope,
    },
  });
  const client = {
    usable: true,
    get mailbox(): MailboxObject {
      return { path: 'INBOX', uidValidity: 9n } as MailboxObject;
    },
    getMailboxLock: (path: string) => Promise.resolve({ path, release: () => undefined }),
    search: () => Promise.resolve(searchResult === 'no-mailbox' ? undefined : searchResult),
    fetchAll: (_range: string, query: FetchQueryObject) => {
      fetchQueries.push(query);
      return Promise.resolve(uids.map(message));
    },
    fetchOne: (uid: string, query: FetchQueryObject) => {
      fetchQueries.push(query);
      return Promise.resolve(message(Number(uid)));
    },
    download: (uid: string, part: string, options?: DownloadOptions) => {
      downloads.push({ uid, part });
      downloadOptions.push(options);
      const result: DownloadObject = {
        meta: { contentType: 'text/plain', charset: 'utf-8' },
        content: Readable.from([Buffer.from(partText)]),
      };
      return Promise.resolve(result);
    },
    on: () => undefined,
    logout: () => Promise.resolve(),
  } as Partial<ImapClient> as ImapClient;
  return { client, fetchQueries, downloads, downloadOptions };
}

function providerFor(fake: Fake, account = ACCOUNT): ImapMailProvider {
  return new ImapMailProvider(
    account,
    new ImapPool(() => Promise.resolve(fake.client)),
    unfiltered,
    noIndex,
  );
}

const REF = { account: 'work', mailbox: 'INBOX', uidValidity: '9', uid: 4 };

describe('ImapMailProvider message metadata', () => {
  it('reports the Reply-To addresses in every format', async () => {
    for (const format of ['metadata', 'plain', 'html'] as const) {
      const detail = await providerFor(fakeServer([4])).getMessage(REF, format);
      expect(detail.replyTo).toEqual([{ name: 'Desk', address: 'desk@example.org' }]);
    }
  });

  it('reports no Reply-To when the envelope only repeats the sender', async () => {
    // RFC 3501: without a Reply-To header the server fills the envelope's reply-to from From.
    const bob = { name: 'Bob', address: 'bob@example.org' };
    const envelope = { from: [bob], replyTo: [{ name: '', address: 'Bob@Example.org' }] };
    const fake = fakeServer([4], [4], STRUCTURE, 'Hello text\n', envelope);
    const detail = await providerFor(fake).getMessage(REF, 'metadata');
    expect(detail.from).toEqual([bob]);
    expect(detail.replyTo).toEqual([]);
  });
});

describe('ImapMailProvider account key and AI id (D54)', () => {
  it('puts the key into ids and the AI id into the account field', async () => {
    const provider = providerFor(fakeServer([4]), {
      ...RENAMED,
      mailboxes: { drafts: 'Drafts' },
    });
    const found = (await provider.search('', 0, 20)).messages;
    const drafts = (await provider.listDrafts(0, 20)).messages;
    expect([found.length, drafts.length]).toEqual([1, 1]);
    for (const m of [...found, ...drafts]) {
      expect(m.account).toBe('office');
      expect(decodeMessageId(m.id).account).toBe('k1');
      expect(decodeThreadId(m.threadId).account).toBe('k1');
    }
  });

  it('takes ids by the key and names the account by its AI id when refusing one', async () => {
    const provider = providerFor(fakeServer([4]), RENAMED);
    const detail = await provider.getMessage({ ...REF, account: 'k1' }, 'metadata');
    expect(detail.account).toBe('office');
    await expect(
      provider.getMessage({ ...REF, account: 'office' }, 'metadata'),
    ).rejects.toMatchObject({
      code: 'invalid_argument',
      message: 'This id does not belong to account "office".',
    });
  });
});

describe('ImapMailProvider body download', () => {
  it('downloads only the text part for the plain format', async () => {
    const fake = fakeServer([4]);
    const detail = await providerFor(fake).getMessage(REF, 'plain');
    expect(detail.body?.trim()).toBe('Hello text');
    expect(detail.truncated).toBe(false);
    expect(fake.fetchQueries.every((q) => q.source === undefined)).toBe(true);
    expect(fake.downloads).toEqual([{ uid: '4', part: '1' }]);
  });

  it('downloads each thread message on its own, never the full source', async () => {
    const fake = fakeServer([4, 5]);
    const thread = await providerFor(fake).getThread(
      { kind: 'references', account: 'work', mailbox: 'INBOX', rootMessageId: '<m4@example.org>' },
      'plain',
    );
    expect(thread.messages).toHaveLength(2);
    expect(fake.fetchQueries.every((q) => q.source === undefined)).toBe(true);
    expect(fake.downloads).toEqual([
      { uid: '4', part: '1' },
      { uid: '5', part: '1' },
    ]);
  });

  it('refuses a raw message over the limit before downloading it', async () => {
    const fake = fakeServer([4]);
    await expect(providerFor(fake).getMessage(REF, 'raw')).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(fake.fetchQueries.every((q) => q.source === undefined)).toBe(true);
    expect(RAW_LIMIT_BYTES).toBeLessThan(30 * 1024 * 1024);
  });
});

describe('ImapMailProvider attachment size', () => {
  /** The STRUCTURE mail with its attachment as base64 of the given encoded size. */
  function withAttachment(size: number): MessageStructureObject {
    return {
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', size: 11 },
        {
          part: '2',
          type: 'image/png',
          disposition: 'attachment',
          dispositionParameters: { filename: 'poster.png' },
          encoding: 'base64',
          size,
        },
      ],
    };
  }

  it('refuses an attachment that cannot fit the limit before downloading it', async () => {
    const fake = fakeServer([4]);
    await expect(providerFor(fake).downloadAttachment(REF, '2')).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(fake.downloads).toEqual([]);
  });

  it('refuses a base64 attachment of 14 MiB from its encoded size', async () => {
    const fake = fakeServer([4], [4], withAttachment(Math.ceil((14 * 1024 * 1024 * 4) / 3)));
    await expect(providerFor(fake).downloadAttachment(REF, '2')).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(fake.downloads).toEqual([]);
  });

  it('downloads a base64 attachment whose encoded size is over the limit but the file is not', async () => {
    const encoded = Math.ceil((ATTACHMENT_LIMIT_BYTES * 0.9 * 4) / 3);
    expect(encoded).toBeGreaterThan(ATTACHMENT_LIMIT_BYTES);
    const fake = fakeServer([4], [4], withAttachment(encoded), 'png bytes');
    const file = await providerFor(fake).downloadAttachment(REF, '2');
    expect(file.data.toString()).toBe('png bytes');
    expect(fake.downloads).toEqual([{ uid: '4', part: '2' }]);
    expect(fake.downloadOptions).toEqual([{ uid: true, maxBytes: ATTACHMENT_LIMIT_BYTES + 1 }]);
  });

  it('refuses after the download when the server gave no bound and the file is too large', async () => {
    const structure = withAttachment(100);
    const attachment = structure.childNodes?.[1];
    if (attachment !== undefined) attachment.encoding = 'x-uuencode';
    const fake = fakeServer([4], [4], structure, 'x'.repeat(ATTACHMENT_LIMIT_BYTES + 1));
    await expect(providerFor(fake).downloadAttachment(REF, '2')).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(fake.downloads).toEqual([{ uid: '4', part: '2' }]);
  });
});

describe('ImapMailProvider search failures', () => {
  it('reports a search the server refused instead of an empty result', async () => {
    const fake = fakeServer([], false);
    await expect(providerFor(fake).search('from:bob@example.org', 0, 20)).rejects.toMatchObject({
      code: 'search_failed',
    });
  });

  it('reports a search without a selected mailbox as a lost connection', async () => {
    const fake = fakeServer([], 'no-mailbox');
    const result = providerFor(fake).search('from:bob@example.org', 0, 20);
    await expect(result).rejects.toMatchObject({ code: 'connection_failed' });
    await expect(result).rejects.toThrow('connection');
  });

  it('reports a refused thread search', async () => {
    const fake = fakeServer([], false);
    await expect(
      providerFor(fake).getThread(
        { kind: 'references', account: 'work', mailbox: 'INBOX', rootMessageId: '<m@example.org>' },
        'metadata',
      ),
    ).rejects.toMatchObject({ code: 'search_failed' });
  });

  it('reports a thread without messages as not_found', async () => {
    const fake = fakeServer([]);
    await expect(
      providerFor(fake).getThread(
        { kind: 'references', account: 'work', mailbox: 'INBOX', rootMessageId: '<m@example.org>' },
        'metadata',
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('ImapMailProvider long threads', () => {
  it('keeps the newest messages and reports how many older ones were left out', async () => {
    const uids = Array.from({ length: THREAD_MESSAGE_LIMIT + 5 }, (_, i) => i + 1);
    const fake = fakeServer(uids);
    const thread = await providerFor(fake).getThread(
      { kind: 'references', account: 'work', mailbox: 'INBOX', rootMessageId: '<m1@example.org>' },
      'metadata',
    );
    expect(thread.olderOmitted).toBe(5);
    expect(thread.messages).toHaveLength(THREAD_MESSAGE_LIMIT);
    expect(thread.messages[0]?.subject).toBe('mail 6');
    expect(thread.messages.at(-1)?.subject).toBe(`mail ${String(THREAD_MESSAGE_LIMIT + 5)}`);
  });
});

describe('ImapMailProvider raw threads', () => {
  it('refuses the raw format for a whole thread and points to get_message', async () => {
    const fake = fakeServer([4, 5]);
    const result = providerFor(fake).getThread(
      { kind: 'references', account: 'work', mailbox: 'INBOX', rootMessageId: '<m4@example.org>' },
      'raw',
    );
    await expect(result).rejects.toMatchObject({ code: 'unsupported_format' });
    await expect(result).rejects.toThrow('get_message');
    expect(fake.fetchQueries).toEqual([]);
  });
});

describe('ImapMailProvider text budget', () => {
  it('stops downloading text parts once the message budget is spent', async () => {
    const manyParts: MessageStructureObject = {
      type: 'multipart/mixed',
      childNodes: ['1', '2', '3'].map((part) => ({ part, type: 'text/plain' })),
    };
    const partText = 'a'.repeat(Math.ceil(BODY_TEXT_LIMIT_BYTES * 0.6));
    const fake = fakeServer([4], [4], manyParts, partText);
    const detail = await providerFor(fake).getMessage(REF, 'plain');
    expect(fake.downloads.map((d) => d.part)).toEqual(['1', '2']);
    expect(detail.truncated).toBe(true);
  });
});
