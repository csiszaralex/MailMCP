import { SeenLabels } from '../../src/filter/seen-labels.js';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSnapshot } from '../../src/config/snapshot.js';
import { FilterIndex } from '../../src/filter/index-builder.js';
import type { Condition, FilterRule } from '../../src/filter/rule.js';
import { decodeMessageId, decodeThreadId, type MessageRef } from '../../src/ids.js';
import { ImapPool } from '../../src/imap/pool.js';
import { mailAccess } from '../../src/mail/access.js';
import { hiddenSkippedWarning, NOW_HIDDEN_WARNING } from '../../src/mail/imap-writer.js';
import type { MailProvider } from '../../src/mail/types.js';
import type { Composition, MailWriter } from '../../src/mail/write-types.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { OwnDrafts } from '../../src/store/own-drafts.js';
import { accountRow, endpointRow, storedRule } from '../unit/config-row-fixture.js';
import { openCurrent } from '../unit/store-fixture.js';
import { seed, startGreenMail, WRITE_MAILBOXES, type GreenMail } from './greenmail.js';

// The filter on a real IMAP server: /mcp/one hides Alice's own mail, Carol's and the Newsletters
// folder; /mcp has no filter.

const HIDDEN: Condition[] = [
  { field: 'from', rel: 'is', value: 'alice@example.com' },
  { field: 'from', rel: 'is', value: 'carol@example.com' },
  { field: 'label', rel: 'is', value: 'Newsletters' },
];
const RULE: FilterRule = {
  show: { op: 'and', items: [] },
  hide: { op: 'or', items: HIDDEN },
};

let gm: GreenMail;
let pool: ImapPool;
let db: DatabaseSync;
let index: FilterIndex;
let one: { reader: MailProvider; writer: MailWriter };
let open: { reader: MailProvider; writer: MailWriter };

beforeAll(async () => {
  gm = await startGreenMail();
  await seed(gm);
  pool = new ImapPool(gm.connect, 60_000);
  const { address, username, imap, smtp } = gm.account;
  const row = accountRow('test', {
    address,
    username,
    imap,
    smtp,
    limit: 'send',
    mailboxes: WRITE_MAILBOXES,
  });
  const snapshot = buildSnapshot(
    [row],
    [endpointRow('one', { test: 'send' }, { test: storedRule(RULE) })],
    new URL('https://mail.example.com'),
  );
  db = openCurrent();
  new ConfigStore(db).insertAccount(row);
  const owners = new OwnDrafts(db, Date.now);
  index = new FilterIndex({ path: ':memory:', pool, clock: Date.now, log: () => undefined });
  index.sync(snapshot);
  const depsFor = mailAccess(
    pool,
    gm.send,
    () => undefined,
    owners,
    Date.now,
    index,
    new SeenLabels(),
  );
  const access = (path: string) => {
    const endpoint = snapshot.byPath.get(path);
    if (endpoint === undefined) throw new Error(`no endpoint ${path}`);
    const deps = depsFor(snapshot, endpoint);
    return { reader: deps.providerFor('test'), writer: deps.writerFor('test') };
  };
  one = access('/mcp/one');
  open = access('/mcp');
});

afterAll(async () => {
  await index.close();
  await pool.closeAll();
  db.close();
  await gm.container.stop();
});

async function find(query: string): Promise<{ ref: MessageRef; threadId: string }> {
  const [found] = (await open.reader.search(query, 0, 10)).messages;
  if (found === undefined) throw new Error(`no mail for ${query}`);
  return { ref: decodeMessageId(found.id), threadId: found.threadId };
}

const composition = (fields: Partial<Composition>): Composition => ({
  to: [],
  cc: [],
  bcc: [],
  subject: '',
  body: undefined,
  htmlBody: undefined,
  attachments: [],
  includeSignature: false,
  ...fields,
});
const HIDDEN_ERROR = { code: 'hidden_by_filter' };
const BOB_MAIL = 'from:bob@example.com';
const CAROL_MAIL = 'subject:Lunch?';

describe('a filtered endpoint on GreenMail', () => {
  it('reads what the filter shows, by message and by folder', async () => {
    const visible = await find(BOB_MAIL);
    const detail = await one.reader.getMessage(visible.ref, 'plain');
    expect(detail.body).toContain('Please find the invoice attached.');
    const file = await one.reader.downloadAttachment(visible.ref, '2');
    expect(file.data.toString()).toBe('fake pdf bytes');
    for (const query of [CAROL_MAIL, 'in:Newsletters']) {
      const { ref } = await find(query);
      await expect(one.reader.getMessage(ref, 'raw'), query).rejects.toMatchObject(HIDDEN_ERROR);
    }
  });

  it('searches what the filter shows', async () => {
    const subjects = async (query: string) => {
      const page = await one.reader.search(query, 0, 10);
      expect(page.total).toBe(page.messages.length);
      return page.messages.map((m) => m.subject);
    };
    expect(await subjects('')).toEqual(['Invoice 2026-11']);
    expect(await subjects('from:bob@example.com')).toEqual(['Invoice 2026-11']);
    // Carol's mail has it; the answer is the same as for a word that no mail has.
    const nothing = { total: 0, messages: [] };
    expect((await open.reader.search('Lunch', 0, 10)).total).toBe(1);
    expect(await one.reader.search('Lunch', 0, 10)).toEqual(nothing);
    expect(await one.reader.search('Zanzibar', 0, 10)).toEqual(nothing);
    expect((await open.reader.search('in:Newsletters', 0, 10)).total).toBe(1);
    expect(await one.reader.search('in:Newsletters', 0, 10)).toEqual(nothing);

    const mail = (from: string, subject: string) =>
      Buffer.from([`From: ${from}`, `Subject: ${subject}`, '', 'x', ''].join('\r\n'));
    const client = await gm.connect(gm.account);
    try {
      await client.append('INBOX', mail('dave@example.com', 'New one'));
      await client.append('INBOX', mail('carol@example.com', 'New two'));
    } finally {
      await client.logout();
    }
    expect(await subjects('subject:New')).toEqual(['New one']);
    expect(await subjects('')).toEqual(['New one', 'Invoice 2026-11']);
  });

  it('reads and changes only the visible part of a conversation', async () => {
    const { threadId } = await find(BOB_MAIL);
    const ref = decodeThreadId(threadId);
    const thread = await one.reader.getThread(ref, 'plain');
    expect(thread.messages.map((m) => m.subject)).toEqual(['Invoice 2026-11']);
    expect(thread).toMatchObject({ olderOmitted: 0, hiddenByFilter: 1 });
    const out = await one.writer.updateLabels(
      { kind: 'thread', ref },
      { add: ['STARRED'], remove: [] },
    );
    expect(out.messageIds).toHaveLength(1);
    expect(out.warnings).toEqual([hiddenSkippedWarning(1)]);
    const all = await open.reader.getThread(ref, 'metadata');
    expect(all.messages.map((m) => m.flags.includes('\\Flagged'))).toEqual([true, false]);
  });

  it('finds no conversation that is hidden, nor one by a part of its id', async () => {
    const { threadId } = await find(CAROL_MAIL);
    const hidden = one.reader.getThread(decodeThreadId(threadId), 'plain');
    const text = 'No messages of this thread were found; search again.';
    await expect(hidden).rejects.toMatchObject({ code: 'not_found', message: text });
    const part = { kind: 'references', account: 'test', mailbox: 'INBOX' } as const;
    await expect(
      one.reader.getThread({ ...part, rootMessageId: '@example.com' }, 'plain'),
    ).rejects.toMatchObject({ code: 'not_found', message: text });
  });

  it('replies to and forwards visible mail only', async () => {
    const reply = {
      body: 'Thanks',
      htmlBody: undefined,
      attachments: [],
      includeSignature: false,
      replyAll: false,
      to: undefined,
      cc: undefined,
      bcc: [],
    };
    const forward = {
      to: ['bob@example.com'],
      cc: [],
      bcc: [],
      forwardText: 'See',
      htmlBody: undefined,
      attachments: [],
      includeSignature: false,
    };
    const visible = (await find(BOB_MAIL)).ref;
    expect((await one.writer.reply(visible, reply)).to).toEqual(['bob@example.com']);
    expect((await one.writer.forward(visible, forward)).warnings).toEqual([]);
    const hidden = (await find(CAROL_MAIL)).ref;
    await expect(one.writer.reply(hidden, reply)).rejects.toMatchObject(HIDDEN_ERROR);
    await expect(one.writer.forward(hidden, forward)).rejects.toMatchObject(HIDDEN_ERROR);
    await expect(one.writer.createDraft(composition({ body: 'x' }), hidden)).rejects.toMatchObject(
      HIDDEN_ERROR,
    );
  });

  it('keeps an own draft in reach through an update, the trash and back', async () => {
    // Every draft is from Alice, so the filter hides them all.
    expect((await one.reader.listDrafts(0, 10)).total).toBe(0);
    const created = await one.writer.createDraft(
      composition({ to: ['bob@example.com'], subject: 'Own', body: 'x' }),
      undefined,
    );
    const updated = await one.writer.updateDraft(decodeMessageId(created.draftId), {
      subject: 'Own 2',
    });
    expect(updated.warnings).toEqual([]);
    const listed = await one.reader.listDrafts(0, 10);
    expect([listed.total, listed.messages.map((m) => m.id)]).toEqual([1, [updated.draftId]]);
    expect((await open.reader.listDrafts(0, 10)).total).toBe(2);

    const deleted = await one.writer.deleteDraft(decodeMessageId(updated.draftId));
    expect(deleted.warnings).toEqual([]);
    const trashed = decodeMessageId(deleted.messageIds[0] ?? '');
    expect((await one.reader.getMessage(trashed, 'metadata')).subject).toBe('Own 2');
    const restored = await one.writer.untrash({ kind: 'message', ref: trashed });
    expect(restored.warnings).toEqual([]);
  });

  it('loses an own draft that another endpoint wrote after it', async () => {
    const created = await one.writer.createDraft(
      composition({ to: ['bob@example.com'], subject: 'Shared', body: 'x' }),
      undefined,
    );
    const updated = await open.writer.updateDraft(decodeMessageId(created.draftId), { body: 'y' });
    const ref = decodeMessageId(updated.draftId);
    await expect(one.reader.getMessage(ref, 'plain')).rejects.toMatchObject(HIDDEN_ERROR);
    await expect(one.writer.sendDraft(ref)).rejects.toMatchObject(HIDDEN_ERROR);
    await expect(one.writer.deleteDraft(ref)).rejects.toMatchObject(HIDDEN_ERROR);
  });

  it('takes no hidden mail for an own draft after its folder got the name of another', async () => {
    const client = await gm.connect(gm.account);
    const validity = async (path: string) => {
      const status = await client.status(path, { uidValidity: true });
      return status === false ? undefined : status.uidValidity;
    };
    let folders: [string, string] | undefined;
    try {
      // GreenMail counts UIDVALIDITY in seconds, so two folders made in a row mostly share it.
      for (let i = 0; folders === undefined && i < 10; i += 1) {
        const pair: [string, string] = [`Misc${String(i)}`, `Projects${String(i)}`];
        for (const path of pair) await client.mailboxCreate(path);
        if ((await validity(pair[0])) === (await validity(pair[1]))) folders = pair;
      }
      if (folders === undefined) throw new Error('no two folders share a UIDVALIDITY');
      const lines = ['From: carol@example.com', 'Subject: Code', 'Message-ID: <code@example.com>'];
      await client.append(folders[1], Buffer.from([...lines, '', 'Hidden', ''].join('\r\n')));
    } finally {
      await client.logout();
    }
    const [misc, projects] = folders;
    const created = await one.writer.createDraft(composition({ body: 'x' }), undefined);
    const moved = await one.writer.updateLabels(
      { kind: 'message', ref: decodeMessageId(created.draftId) },
      { add: [misc], remove: [] },
    );
    const ref = decodeMessageId(moved.messageIds[0] ?? '');
    expect((await one.reader.getMessage(ref, 'plain')).body?.trim()).toBe('x');
    await one.writer.manageLabel({ action: 'rename', name: misc, newName: `${misc} old` });
    await one.writer.manageLabel({ action: 'rename', name: projects, newName: misc });

    expect((await open.reader.getMessage(ref, 'plain')).subject).toBe('Code');
    await expect(one.reader.getMessage(ref, 'plain')).rejects.toMatchObject(HIDDEN_ERROR);
    await expect(one.writer.trash({ kind: 'message', ref })).rejects.toMatchObject(HIDDEN_ERROR);
  });

  it('trashes and restores visible mail only', async () => {
    const hidden = (await find(CAROL_MAIL)).ref;
    await expect(one.writer.trash({ kind: 'message', ref: hidden })).rejects.toMatchObject(
      HIDDEN_ERROR,
    );
    const inTrash = await open.writer.trash({ kind: 'message', ref: hidden });
    const ref = decodeMessageId(inTrash.messageIds[0] ?? '');
    await expect(one.writer.untrash({ kind: 'message', ref })).rejects.toMatchObject(HIDDEN_ERROR);

    const visible = (await find(BOB_MAIL)).ref;
    const out = await one.writer.trash({ kind: 'message', ref: visible });
    expect(out.warnings).toEqual([]);
    const back = decodeMessageId(out.messageIds[0] ?? '');
    const restored = await one.writer.untrash({ kind: 'message', ref: back });
    const moved = await one.writer.updateLabels(
      { kind: 'message', ref: decodeMessageId(restored.messageIds[0] ?? '') },
      { add: ['Newsletters'], remove: [] },
    );
    expect(moved.warnings).toEqual([NOW_HIDDEN_WARNING]);
  });

  it('keeps the folder of the filter, and is broken once it is gone', async () => {
    for (const writer of [one.writer, open.writer]) {
      await expect(
        writer.manageLabel({ action: 'rename', name: 'Newsletters', newName: 'News' }),
      ).rejects.toMatchObject({ code: 'not_permitted' });
    }
    const client = await gm.connect(gm.account);
    try {
      await client.mailboxRename('Newsletters', 'News');
    } finally {
      await client.logout();
    }
    await expect(one.reader.listDrafts(0, 10)).rejects.toMatchObject({ code: 'filter_broken' });
    expect((await one.reader.listLabels()).map((l) => l.name)).toContain('News');
    await expect(
      open.writer.manageLabel({ action: 'create', name: 'Newsletters' }),
    ).rejects.toMatchObject({ code: 'not_permitted' });
  });
});
