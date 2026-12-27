import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';
import type {
  AppendResponseObject,
  CopyResponseObject,
  FetchMessageObject,
  FetchQueryObject,
  MailboxLockOptions,
  MailboxObject,
  MessageRangeOptions,
} from 'imapflow';
import type { Account } from '../../src/config/types.js';
import type { ImapClient } from '../../src/imap/client.js';
import { ImapPool } from '../../src/imap/pool.js';
import { MailError } from '../../src/errors.js';
import { decodeMessageId, decodeThreadId, encodeMessageId } from '../../src/ids.js';
import {
  ImapMailWriter,
  OLD_DRAFT_KEPT_WARNING,
  rejectedRecipientsWarning,
  SENT_COPY_FAILED_WARNING,
  SENT_DRAFT_KEPT_WARNING,
} from '../../src/mail/imap-writer.js';
import { withoutBcc } from '../../src/mail/compose.js';
import { STORED_MESSAGE_LIMIT_BYTES } from '../../src/mail/stored.js';
import type { MailProvider } from '../../src/mail/types.js';
import type { SmtpSend } from '../../src/smtp/sender.js';
import type { Composition, DraftPatch } from '../../src/mail/write-types.js';
import { accountNamed } from './account-fixture.js';
import { unfiltered } from '../../src/mail/visibility.js';
import { noDraftOwners } from './draft-owners-fixture.js';

const ACCOUNT = accountNamed('work', {
  level: 'draft',
  mailboxes: { drafts: 'Drafts', sent: 'Sent', trash: 'Trash' },
});

const STORED = Buffer.from(
  [
    'From: info@example.org',
    'To: bob@example.org',
    'Subject: Old',
    'Message-ID: <d1@example.org>',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Old body',
    '',
  ].join('\r\n'),
);

/** A stored draft with two attachments. */
const STORED_WITH_FILES = Buffer.from(
  [
    'From: info@example.org',
    'To: bob@example.org',
    'Subject: Offer',
    'Message-ID: <d2@example.org>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'See the offer.',
    '--b1',
    'Content-Type: application/pdf; name="offer.pdf"',
    'Content-Disposition: attachment; filename="offer.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.4 offer').toString('base64'),
    '--b1',
    'Content-Type: text/plain; name="terms.txt"',
    'Content-Disposition: attachment; filename="terms.txt"',
    '',
    'Terms.',
    '--b1--',
    '',
  ].join('\r\n'),
);

/** STORED_WITH_FILES with a Bcc recipient. */
const STORED_WITH_BCC = Buffer.from(
  STORED_WITH_FILES.toString().replace(
    'To: bob@example.org\r\n',
    'To: bob@example.org\r\nBcc: dave@example.org\r\n',
  ),
);

const NEW_FILE = {
  content: Buffer.from('%PDF-1.4 new').toString('base64'),
  filename: 'new.pdf',
  mimeType: 'application/pdf',
  inline: false,
};

const REF = { account: 'work', mailbox: 'Drafts', uidValidity: '9', uid: 4 };
const PATCH: DraftPatch = { subject: 'New', attachments: [] };

interface FakeOptions {
  capabilities: string[];
  /** The stored message's source; STORED when omitted. */
  source?: Buffer;
  size?: number;
  deleteResult?: boolean | 'throw';
  moveResult?: CopyResponseObject | false;
  storeResult?: boolean;
  appendResult?: AppendResponseObject | false;
}

interface Fake {
  client: ImapClient;
  /** Names of the client methods called, in order. */
  calls: string[];
  fetchQueries: FetchQueryObject[];
  /** The message of every append call. */
  appended: Buffer[];
  /** The options of every messageMove call. */
  moveOptions: (MessageRangeOptions | undefined)[];
  /** Every messageDelete call with the mailbox lock held at that moment. */
  deletes: {
    range: string;
    options: MessageRangeOptions | undefined;
    lock: HeldLock | undefined;
  }[];
}

interface HeldLock {
  path: string;
  readOnly: boolean;
}

function fakeWith(options: FakeOptions): Fake {
  const calls: string[] = [];
  const fetchQueries: FetchQueryObject[] = [];
  const appended: Buffer[] = [];
  const deletes: Fake['deletes'] = [];
  const moveOptions: Fake['moveOptions'] = [];
  let held: HeldLock | undefined;
  const client = {
    usable: true,
    capabilities: new Map(options.capabilities.map((c) => [c, true])),
    get mailbox(): MailboxObject {
      return { path: 'Drafts', uidValidity: 9n } as MailboxObject;
    },
    getMailboxLock: (path: string, lockOptions?: MailboxLockOptions) => {
      calls.push('getMailboxLock');
      held = { path, readOnly: lockOptions?.readOnly === true };
      return Promise.resolve({
        path,
        release: () => {
          held = undefined;
        },
      });
    },
    fetchOne: (uid: string, query: FetchQueryObject) => {
      calls.push('fetchOne');
      fetchQueries.push(query);
      const msg: FetchMessageObject = {
        seq: Number(uid),
        uid: Number(uid),
        size: options.size ?? (options.source ?? STORED).length,
        envelope: { messageId: '<new@example.org>' },
        ...(query.source === undefined ? {} : { source: options.source ?? STORED }),
      };
      return Promise.resolve(msg);
    },
    append: (path: string, content: string | Buffer) => {
      calls.push('append');
      appended.push(Buffer.from(content));
      const res: AppendResponseObject = { destination: path, uid: 5, uidValidity: 9n };
      return Promise.resolve(options.appendResult ?? res);
    },
    search: () => {
      calls.push('search');
      return Promise.resolve([4]);
    },
    messageFlagsAdd: () => {
      calls.push('messageFlagsAdd');
      return Promise.resolve(options.storeResult ?? true);
    },
    messageFlagsRemove: () => {
      calls.push('messageFlagsRemove');
      return Promise.resolve(options.storeResult ?? true);
    },
    messageDelete: (range: string, deleteOptions?: MessageRangeOptions) => {
      calls.push('messageDelete');
      deletes.push({ range, options: deleteOptions, lock: held });
      if (options.deleteResult === 'throw') return Promise.reject(new Error('NO'));
      return Promise.resolve(options.deleteResult ?? true);
    },
    messageMove: (_range: string, _destination: string, rangeOptions?: MessageRangeOptions) => {
      calls.push('messageMove');
      moveOptions.push(rangeOptions);
      return Promise.resolve(
        options.moveResult ?? {
          path: 'Drafts',
          destination: 'Trash',
          uidValidity: 3n,
          uidMap: new Map([[4, 11]]),
        },
      );
    },
    on: () => undefined,
    logout: () => Promise.resolve(),
  } as Partial<ImapClient> as ImapClient;
  return { client, calls, fetchQueries, appended, deletes, moveOptions };
}

const UNUSED_READER = {} as MailProvider;

const DELIVERED = { rejected: [] };

function writer(
  fake: Fake,
  smtp: SmtpSend = () => Promise.resolve(DELIVERED),
  account: Account = ACCOUNT,
): ImapMailWriter {
  return new ImapMailWriter(
    account,
    new ImapPool(() => Promise.resolve(fake.client)),
    UNUSED_READER,
    smtp,
    unfiltered,
    noDraftOwners,
  );
}

const MESSAGE: Composition = {
  to: ['bob@example.org'],
  cc: [],
  bcc: [],
  subject: 'Hi',
  body: 'x',
  htmlBody: undefined,
  attachments: [],
  includeSignature: false,
};

/** An SmtpSend that records how often it was called. */
function countingSmtp(): { send: SmtpSend; calls: () => number } {
  let count = 0;
  return {
    send: () => {
      count += 1;
      return Promise.resolve(DELIVERED);
    },
    calls: () => count,
  };
}

/** An SmtpSend that records every message it was given. */
function recordingSmtp(): { send: SmtpSend; sent: Buffer[] } {
  const sent: Buffer[] = [];
  return {
    send: (_account, raw) => {
      sent.push(raw);
      return Promise.resolve(DELIVERED);
    },
    sent,
  };
}

/**
 * SMTP got the Sent copy minus its Bcc field. Two builds would differ in their random multipart
 * boundaries, so on a message with an attachment this also shows the message was built once.
 */
function expectOneBuild(sent: Buffer[], appended: Buffer[]): void {
  expect(sent).toHaveLength(1);
  const [delivered] = sent;
  const copy = appended.at(-1);
  if (delivered === undefined || copy === undefined) throw new Error('no message');
  expect(copy.toString()).toMatch(/^Bcc: dave@example\.org\r$/m);
  expect(delivered.toString()).not.toMatch(/^Bcc:/im);
  expect(delivered.toString()).toMatch(/boundary=/);
  expect(withoutBcc(copy, true).equals(delivered)).toBe(true);
}

/** The draft REF (uid 4) removed by UID EXPUNGE under a write lock on Drafts (D17). */
const DRAFT_REMOVAL = [
  { range: '4', options: { uid: true }, lock: { path: 'Drafts', readOnly: false } },
];

const CHANGES = ['append', 'messageDelete', 'messageMove', 'messageFlagsAdd', 'messageFlagsRemove'];

describe('ImapMailWriter capability checks', () => {
  it('changes nothing when UIDPLUS is missing', async () => {
    const fake = fakeWith({ capabilities: ['MOVE'] });
    await expect(writer(fake).updateDraft(REF, PATCH)).rejects.toMatchObject({
      code: 'unsupported_server',
    });
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('creates no draft without UIDPLUS', async () => {
    const fake = fakeWith({ capabilities: ['MOVE'] });
    const composition = {
      to: ['bob@example.org'],
      cc: [],
      bcc: [],
      subject: 'Hi',
      body: 'x',
      htmlBody: undefined,
      attachments: [],
      includeSignature: false,
    };
    await expect(writer(fake).createDraft(composition, undefined)).rejects.toMatchObject({
      code: 'unsupported_server',
    });
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('moves nothing without MOVE and UIDPLUS', async () => {
    const fake = fakeWith({ capabilities: [] });
    await expect(writer(fake).deleteDraft(REF)).rejects.toMatchObject({
      code: 'unsupported_server',
    });
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('sets no flag without MOVE and UIDPLUS when the label change also moves', async () => {
    const fake = fakeWith({ capabilities: [] });
    await expect(
      writer(fake).updateLabels(
        { kind: 'message', ref: REF },
        { add: ['STARRED', 'Newsletters'], remove: [] },
      ),
    ).rejects.toMatchObject({ code: 'unsupported_server' });
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('sets flags without MOVE when nothing moves', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS'] });
    await writer(fake).updateLabels(
      { kind: 'message', ref: REF },
      { add: ['STARRED'], remove: [] },
    );
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual(['messageFlagsAdd']);
  });
});

describe('ImapMailWriter account key and AI id (D54)', () => {
  it('gives new message ids the key', async () => {
    const renamed: Account = { ...ACCOUNT, key: 'k1', id: 'office' };
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const w = writer(fake, undefined, renamed);
    const ref = { ...REF, account: 'k1' };

    const draft = await w.createDraft(MESSAGE, undefined);
    const moved = await w.deleteDraft(ref);
    const flagged = await w.updateLabels(
      { kind: 'message', ref },
      { add: ['STARRED'], remove: [] },
    );
    const sent = await w.send(MESSAGE);

    const ids = [draft.draftId, ...moved.messageIds, ...flagged.messageIds, sent.sentCopyId ?? ''];
    expect(ids.map((id) => decodeMessageId(id).account)).toEqual(['k1', 'k1', 'k1', 'k1']);
    expect(decodeThreadId(draft.threadId).account).toBe('k1');
  });
});

describe('ImapMailWriter.updateLabels', () => {
  it('reports flags the server refused', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], storeResult: false });
    await expect(
      writer(fake).updateLabels({ kind: 'message', ref: REF }, { add: ['STARRED'], remove: [] }),
    ).rejects.toMatchObject({ code: 'update_failed' });
  });
});

describe('ImapMailWriter.updateDraft', () => {
  it('appends the new version before removing the old one', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const out = await writer(fake).updateDraft(REF, PATCH);
    expect(out.warnings).toEqual([]);
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual(['append', 'messageDelete']);
    expect(fake.deletes).toEqual(DRAFT_REMOVAL);
  });

  it('reports a failed removal of the old version as a warning', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], deleteResult: false });
    expect((await writer(fake).updateDraft(REF, PATCH)).warnings).toEqual([OLD_DRAFT_KEPT_WARNING]);
    expect(fake.deletes).toEqual(DRAFT_REMOVAL);
  });

  it('reports a thrown removal error as a warning', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], deleteResult: 'throw' });
    expect((await writer(fake).updateDraft(REF, PATCH)).warnings).toEqual([OLD_DRAFT_KEPT_WARNING]);
  });

  it('refuses to drop attachments the update does not mention', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], source: STORED_WITH_FILES });
    await expect(writer(fake).updateDraft(REF, { subject: 'New' })).rejects.toMatchObject({
      code: 'invalid_argument',
      message:
        'This draft has 2 attachments; pass attachments: [] to drop them, or give them again.',
    });
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('drops the attachments when the update passes an empty list', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], source: STORED_WITH_FILES });
    const out = await writer(fake).updateDraft(REF, { subject: 'New', attachments: [] });
    expect(out.warnings).toEqual([]);
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual(['append', 'messageDelete']);
  });

  it('updates a draft without attachments when the update omits them', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const out = await writer(fake).updateDraft(REF, { subject: 'New' });
    expect(out.warnings).toEqual([]);
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual(['append', 'messageDelete']);
  });

  it('refuses a draft over the size limit before downloading it', async () => {
    const fake = fakeWith({
      capabilities: ['UIDPLUS', 'MOVE'],
      size: STORED_MESSAGE_LIMIT_BYTES + 1,
    });
    await expect(writer(fake).updateDraft(REF, PATCH)).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(fake.fetchQueries.every((q) => q.source === undefined)).toBe(true);
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('rejects a stale id and an id of another account', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    await expect(
      writer(fake).updateDraft({ ...REF, uidValidity: '8' }, PATCH),
    ).rejects.toMatchObject({ code: 'stale_id' });
    await expect(
      writer(fake).updateDraft({ ...REF, account: 'other' }, PATCH),
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });
});

describe('ImapMailWriter.deleteDraft', () => {
  it('moves by UID with UIDPLUS when the server lacks MOVE', async () => {
    // imapflow then copies and removes the UIDs with UID EXPUNGE (D17).
    const fake = fakeWith({ capabilities: ['UIDPLUS'] });
    const out = await writer(fake).deleteDraft(REF);
    expect(fake.moveOptions).toEqual([{ uid: true }]);
    expect(out.messageIds).toEqual([
      encodeMessageId({ account: 'work', mailbox: 'Trash', uidValidity: '3', uid: 11 }),
    ]);
    expect(out.warnings).toEqual([]);
  });

  it('returns the new id from the uid map', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const out = await writer(fake).deleteDraft(REF);
    expect(out.messageIds).toHaveLength(1);
    expect(out.warnings).toEqual([]);
  });

  it('reports a refused move as update_failed', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], moveResult: false });
    await expect(writer(fake).deleteDraft(REF)).rejects.toMatchObject({
      code: 'update_failed',
      message: 'The mail server refused to move the messages from "Drafts" to "Trash".',
    });
  });

  it('warns about a message the uid map does not list', async () => {
    const fake = fakeWith({
      capabilities: ['UIDPLUS', 'MOVE'],
      moveResult: { path: 'Drafts', destination: 'Trash' },
    });
    const out = await writer(fake).deleteDraft(REF);
    expect(out.messageIds).toEqual([]);
    expect(out.warnings).toHaveLength(1);
  });
});

describe('ImapMailWriter.send', () => {
  it('writes nothing when SMTP fails', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const failing: SmtpSend = () => Promise.reject(new MailError('send_failed', 'refused'));
    await expect(writer(fake, failing).send(MESSAGE)).rejects.toMatchObject({
      code: 'send_failed',
    });
    expect(fake.calls).toEqual([]);
  });

  it('sends nothing without a recipient', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const smtp = countingSmtp();
    await expect(writer(fake, smtp.send).send({ ...MESSAGE, to: [] })).rejects.toMatchObject({
      code: 'send_failed',
    });
    expect(smtp.calls()).toBe(0);
    expect(fake.calls).toEqual([]);
  });

  it('returns the recipients the message went to', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const out = await writer(fake).send({
      ...MESSAGE,
      cc: ['carol@example.org'],
      bcc: ['dave@example.org'],
    });
    expect(out).toMatchObject({
      to: ['bob@example.org'],
      cc: ['carol@example.org'],
      bcc: ['dave@example.org'],
    });
  });

  it('stores a sent copy and returns its id', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const out = await writer(fake).send(MESSAGE);
    expect(out.sentCopyId).not.toBeNull();
    expect(out.warnings).toEqual([]);
    expect(out.messageIdHeader).toMatch(/^<.+@example\.org>$/);
  });

  it('names the recipients the server rejected in a warning', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const smtp: SmtpSend = () => Promise.resolve({ rejected: ['carol@example.org'] });
    const out = await writer(fake, smtp).send({ ...MESSAGE, cc: ['carol@example.org'] });
    expect(out.warnings).toEqual([rejectedRecipientsWarning(['carol@example.org'])]);
    expect(out.warnings[0]).toContain('carol@example.org');
    expect(out.sentCopyId).not.toBeNull();
  });

  it('builds the message once: SMTP gets the Sent copy without its Bcc field', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const smtp = recordingSmtp();
    await writer(fake, smtp.send).send({
      ...MESSAGE,
      bcc: ['dave@example.org'],
      attachments: [NEW_FILE],
    });
    expectOneBuild(smtp.sent, fake.appended);
  });

  it('sends without Bcc and stores no copy on Gmail', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const smtp = recordingSmtp();
    const out = await writer(fake, smtp.send, { ...ACCOUNT, provider: 'gmail' }).send({
      ...MESSAGE,
      bcc: ['dave@example.org'],
    });
    expect(out.sentCopyId).toBeNull();
    expect(fake.appended).toEqual([]);
    expect(smtp.sent).toHaveLength(1);
    expect(smtp.sent[0]?.toString()).not.toMatch(/^Bcc:/im);
  });

  it('reports a failed sent copy as a warning', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], appendResult: false });
    const out = await writer(fake).send(MESSAGE);
    expect(out.sentCopyId).toBeNull();
    expect(out.warnings).toEqual([SENT_COPY_FAILED_WARNING]);
  });
});

describe('ImapMailWriter.sendDraft', () => {
  it('sends a draft only with UIDPLUS', async () => {
    const fake = fakeWith({ capabilities: ['MOVE'] });
    const smtp = countingSmtp();
    await expect(writer(fake, smtp.send).sendDraft(REF)).rejects.toMatchObject({
      code: 'unsupported_server',
    });
    expect(smtp.calls()).toBe(0);
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('removes the draft only after the send', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'] });
    const order: string[] = [];
    const smtp: SmtpSend = () => {
      order.push(...fake.calls.filter((c) => CHANGES.includes(c)), 'smtp');
      return Promise.resolve(DELIVERED);
    };
    const out = await writer(fake, smtp).sendDraft(REF);
    expect(out.warnings).toEqual([]);
    expect(order).toEqual(['smtp']);
    expect(fake.calls.filter((c) => CHANGES.includes(c))).toEqual(['append', 'messageDelete']);
    expect(fake.deletes).toEqual(DRAFT_REMOVAL);
  });

  it('sends the draft built once, its Bcc in the Sent copy only', async () => {
    const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], source: STORED_WITH_BCC });
    const smtp = recordingSmtp();
    await writer(fake, smtp.send).sendDraft(REF);
    expectOneBuild(smtp.sent, fake.appended);
    const delivered = await simpleParser(smtp.sent[0] ?? Buffer.alloc(0));
    expect(delivered.attachments.map((a) => a.filename)).toEqual(['offer.pdf', 'terms.txt']);
  });

  // An error here would make the caller send the mail again.
  it.each([false, 'throw'] as const)(
    'reports a draft it could not remove after the send as a warning (%s)',
    async (deleteResult) => {
      const fake = fakeWith({ capabilities: ['UIDPLUS', 'MOVE'], deleteResult });
      const smtp = countingSmtp();
      const out = await writer(fake, smtp.send).sendDraft(REF);
      expect(smtp.calls()).toBe(1);
      expect(out.warnings).toEqual([SENT_DRAFT_KEPT_WARNING]);
      expect(out.sentCopyId).not.toBeNull();
    },
  );
});
