import { SeenLabels } from '../../src/filter/seen-labels.js';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport, type CallToolResult } from '@modelcontextprotocol/client';
import { parseJsonText } from '../../src/boundary.js';
import { buildSnapshot, type Endpoint, type Snapshot } from '../../src/config/snapshot.js';
import { FilterIndex } from '../../src/filter/index-builder.js';
import type { Condition, FilterRule } from '../../src/filter/rule.js';
import { encodeMessageId, encodeThreadId, type MessageRef } from '../../src/ids.js';
import { ImapPool } from '../../src/imap/pool.js';
import { mailAccess } from '../../src/mail/access.js';
import { ImapMailProvider } from '../../src/mail/imap-provider.js';
import {
  hiddenSkippedWarning,
  ImapMailWriter,
  NOW_HIDDEN_WARNING,
  SENT_DRAFT_HIDDEN_WARNING,
} from '../../src/mail/imap-writer.js';
import { buildMcpServer, type ToolDeps } from '../../src/server.js';
import type { SmtpSend } from '../../src/smtp/sender.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { OwnDrafts } from '../../src/store/own-drafts.js';
import {
  accountRow,
  BROKEN_JSON,
  endpointRow,
  storedFilter,
  storedRule,
} from './config-row-fixture.js';
import { FakeMailbox, fakeMail, UID_VALIDITY, type FakeMail } from './fake-mailbox.js';
import { openCurrent } from './store-fixture.js';

// The boundary of the filter (D96): every tool is called through the server, the endpoint and the
// real mail layer, on a mailbox that counts what it hands out and what gets changed.

const label = (rel: 'is' | 'isnot' | 'has' | 'hasnot', value: string): Condition => ({
  field: 'label',
  rel,
  value,
});
const hide = (...items: Condition[]): FilterRule => ({
  show: { op: 'and', items: [] },
  hide: { op: 'or', items },
});
const show = (...items: Condition[]): FilterRule => ({
  show: { op: 'or', items },
  hide: { op: 'or', items: [] },
});
const BANK_MAIL: Condition[] = [
  { field: 'from', rel: 'is', value: 'bank@example.com' },
  { field: 'to', rel: 'is', value: 'bank@example.com' },
];

/** Words of the hidden mail that must never come out. */
const SECRET = 'Zanzibar';
const secret = (fields: Partial<FakeMail> = {}): FakeMail =>
  fakeMail({
    from: 'bank@example.com',
    subject: `${SECRET} subject`,
    body: `${SECRET} body`,
    hasFile: true,
    ...fields,
  });

const PATHS = {
  gmail: {
    all: '[Gmail]/Összes levél',
    drafts: '[Gmail]/Piszkozatok',
    trash: '[Gmail]/Kuka',
    spam: '[Gmail]/Spam',
  },
  imap: { all: 'INBOX', drafts: 'Drafts', trash: 'Trash', spam: 'Junk' },
} as const;
type Provider = keyof typeof PATHS;

function mailboxFor(provider: Provider): FakeMailbox {
  const paths = PATHS[provider];
  const box = new FakeMailbox(provider === 'gmail').folder('INBOX');
  if (provider === 'gmail') box.folder(paths.all, '\\All');
  else box.folder('Sent', '\\Sent').folder('Archive', '\\Archive');
  return box
    .folder(paths.drafts, '\\Drafts')
    .folder(paths.trash, '\\Trash')
    .folder(paths.spam, '\\Junk')
    .folder('Work');
}

const databases: DatabaseSync[] = [];
const clients: Client[] = [];
const indexes: FilterIndex[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(indexes.splice(0).map((index) => index.close()));
  for (const db of databases.splice(0)) db.close();
});

interface Called {
  text: string;
  isError: boolean;
}

/** The fields of any tool's JSON answer that a test here reads. */
interface Answer {
  messages?: object[];
  drafts?: { id: string }[];
  nextPageToken?: string | null;
  warnings?: string[];
  messageIds?: string[];
  draftId?: string;
}

/**
 * One account "a" with a filter of its own (`account`) or of its endpoints: /mcp/one has `one`,
 * /mcp/two has `two`. The rules given as text are stored as they are.
 */
function setup(
  provider: Provider,
  rules: { account?: FilterRule | string; one?: FilterRule | string; two?: FilterRule | string },
  box = mailboxFor(provider),
) {
  const stored = (rule: FilterRule | string) =>
    typeof rule === 'string' ? storedFilter(rule) : storedRule(rule);
  const row = accountRow('a', {
    provider,
    limit: 'send',
    filter: rules.account === undefined ? null : stored(rules.account),
  });
  const endpoints = (['one', 'two'] as const).map((slug) => {
    const rule = rules[slug];
    return endpointRow(slug, { a: 'send' }, rule === undefined ? {} : { a: stored(rule) });
  });
  const snapshot: Snapshot = buildSnapshot([row], endpoints, new URL('https://mail.example.com'));
  const db = openCurrent();
  databases.push(db);
  new ConfigStore(db).insertAccount(row);
  const owners = new OwnDrafts(db, Date.now);
  const sent: string[] = [];
  let duringSend: (() => void) | undefined;
  const smtp: SmtpSend = (_account, raw) => {
    sent.push(raw.toString());
    duringSend?.();
    return Promise.resolve({ rejected: [] });
  };
  const pool = new ImapPool(() => Promise.resolve(box.client));
  const index = new FilterIndex({
    path: ':memory:',
    pool,
    clock: Date.now,
    log: () => undefined,
  });
  indexes.push(index);
  const depsFor = mailAccess(
    pool,
    smtp,
    () => undefined,
    owners,
    Date.now,
    index,
    new SeenLabels(),
  );
  const endpoint = (path: string): Endpoint => {
    const found = snapshot.byPath.get(path);
    if (found === undefined) throw new Error(`no endpoint ${path}`);
    return found;
  };
  const connect = async (path: string): Promise<Client> => {
    const { accounts, slug, name, filters } = endpoint(path);
    const server = buildMcpServer(
      { accounts, builtIn: slug === null, name, filters },
      depsFor(snapshot, endpoint(path)),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  };
  const call = async (name: string, args: object, path = '/mcp/one'): Promise<Called> => {
    const client = await connect(path);
    const result: CallToolResult = await client.callTool({ name, arguments: { ...args } });
    return { text: JSON.stringify(result.content), isError: result.isError === true };
  };
  /** The JSON a tool answers with. */
  const answer = async (name: string, args: object, path?: string) => {
    const called = await call(name, args, path);
    expect(called.isError, called.text).toBe(false);
    const [first] = parseJsonText(called.text) as { text: string }[];
    return parseJsonText(first?.text ?? '') as Answer;
  };
  return {
    box,
    owners,
    sent,
    connect,
    call,
    answer,
    /** Only a search needs it, and it reads mail in the background. */
    buildIndex: () => {
      box.waitForLock = true;
      index.sync(snapshot);
    },
    deps: (path = '/mcp/one'): ToolDeps => depsFor(snapshot, endpoint(path)),
    whileSending: (fn: () => void) => {
      duringSend = fn;
    },
  };
}

const refOf = (mailbox: string, uid: number): MessageRef => ({
  account: 'a',
  mailbox,
  uidValidity: UID_VALIDITY,
  uid,
});
const idOf = (mailbox: string, uid: number): string => encodeMessageId(refOf(mailbox, uid));
const gmailThread = (gmailThreadId: string): string =>
  encodeThreadId({ kind: 'gmail', account: 'a', gmailThreadId });
const headerThread = (mailbox: string, rootMessageId: string): string =>
  encodeThreadId({ kind: 'references', account: 'a', mailbox, rootMessageId });

const VISIBLE = 1;
const HIDDEN = 2;
const MISSING = 99;

/** In every folder a visible mail (UID 1) and one that BANK_MAIL hides (UID 2). */
function twoMailsEach(provider: Provider): FakeMailbox {
  const box = mailboxFor(provider);
  const { all, drafts, trash, spam } = PATHS[provider];
  for (const path of [all, trash, spam]) {
    box.put(path, VISIBLE, fakeMail({ hasFile: true }));
    box.put(path, HIDDEN, secret());
  }
  box.put(drafts, VISIBLE, fakeMail({ from: 'a@example.org', to: ['friend@example.com'] }));
  box.put(drafts, HIDDEN, secret({ from: 'a@example.org', to: ['bank@example.com'] }));
  return box;
}

interface ToolCase {
  /** Where the message is that the tool works on; null for a tool that takes no id. */
  folder: keyof (typeof PATHS)['gmail'] | null;
  args: (id: string) => object;
}
const byId = (folder: ToolCase['folder'], more: object = {}): ToolCase => ({
  folder,
  args: (messageId) => ({ messageId, ...more }),
});
const byDraft = (more: object = {}): ToolCase => ({
  folder: 'drafts',
  args: (draftId) => ({ draftId, ...more }),
});

/** Every tool the server registers. The first test fails when one is missing here. */
const TOOLS: Record<string, ToolCase[]> = {
  list_accounts: [{ folder: null, args: () => ({}) }],
  list_labels: [{ folder: null, args: () => ({}) }],
  list_drafts: [{ folder: null, args: () => ({}) }],
  search: [{ folder: null, args: () => ({ query: '' }) }],
  manage_label: [{ folder: null, args: () => ({ action: 'create', name: 'New' }) }],
  get_message: (['metadata', 'plain', 'html', 'raw'] as const).map((format) =>
    byId('all', { format }),
  ),
  get_thread: [],
  get_draft: [byDraft(), byDraft({ format: 'raw' })],
  download_attachment: [byId('all', { attachmentId: '2' })],
  create_draft: [
    { folder: 'all', args: (replyToMessageId) => ({ replyToMessageId, body: 'Hi' }) },
    { folder: null, args: () => ({ to: ['friend@example.com'], body: 'Hi' }) },
  ],
  update_draft: [byDraft({ subject: 'New' })],
  delete_draft: [byDraft()],
  update_labels: [byId('all', { add: ['STARRED'] }), byId('all', { remove: ['UNREAD'] })],
  trash: [byId('all')],
  untrash: [byId('trash')],
  mark_spam: [byId('all')],
  unmark_spam: [byId('spam')],
  send: [
    byDraft(),
    { folder: null, args: () => ({ to: ['friend@example.com'], subject: 'x', body: 'Hi' }) },
  ],
  reply: [byId('all', { body: 'Hi' }), byId('all', { htmlBody: '<p>Hi</p>' })],
  forward: [byId('all', { to: ['friend@example.com'] })],
};

/** How list_accounts words hide(...BANK_MAIL). */
const BANK_SENTENCE =
  'All mail is visible except: sender is bank@example.com or recipient is bank@example.com.';

const CASES = (['gmail', 'imap'] as const).flatMap((provider) =>
  Object.entries(TOOLS).flatMap(([tool, cases]) =>
    cases.map((toolCase, i) => ({ provider, tool, i, toolCase })),
  ),
);

/** Tools that take a whole conversation. */
const THREAD_TOOLS: [string, keyof (typeof PATHS)['gmail'], object][] = [
  ['get_thread', 'all', {}],
  ['update_labels', 'all', { add: ['STARRED'] }],
  ['trash', 'all', {}],
  ['untrash', 'trash', {}],
  ['mark_spam', 'all', {}],
  ['unmark_spam', 'spam', {}],
];

const threadIdIn = (provider: Provider, mailbox: string, mail: FakeMail): string =>
  provider === 'gmail' ? gmailThread(mail.threadId) : headerThread(mailbox, mail.messageId);

describe('every tool on a filtered account', () => {
  it('has a case', async () => {
    const s = setup('gmail', { one: hide(...BANK_MAIL) });
    const names = (await (await s.connect('/mcp/one')).listTools()).tools.map((t) => t.name);
    const threadOnly = new Set(THREAD_TOOLS.map(([name]) => name));
    expect(names.toSorted()).toEqual(Object.keys(TOOLS).toSorted());
    for (const name of names) {
      expect((TOOLS[name]?.length ?? 0) > 0 || threadOnly.has(name), name).toBe(true);
    }
  });

  it('covers every method that reaches mail', () => {
    // A new method of the mail layer has to be added here, and to be guarded.
    const methods = (proto: object): string[] =>
      Object.getOwnPropertyNames(proto).filter((name) => name !== 'constructor');
    expect(methods(ImapMailProvider.prototype).toSorted()).toEqual([
      'downloadAttachment',
      'findGmailMessage',
      'getMessage',
      'getThread',
      'listDrafts',
      'listLabels',
      'search',
    ]);
    expect(methods(ImapMailWriter.prototype).toSorted()).toEqual([
      'createDraft',
      'deleteDraft',
      'forward',
      'manageLabel',
      'markSpam',
      'reply',
      'send',
      'sendDraft',
      'trash',
      'unmarkSpam',
      'untrash',
      'updateDraft',
      'updateLabels',
    ]);
  });

  it.each(CASES)('$provider $tool $i', async ({ provider, tool, toolCase }) => {
    const { folder, args } = toolCase;
    const run = async (uid: number) => {
      const s = setup(provider, { one: hide(...BANK_MAIL) }, twoMailsEach(provider));
      if (tool === 'search') s.buildIndex();
      const mailbox = PATHS[provider][folder ?? 'all'];
      const called = await s.call(tool, args(idOf(mailbox, uid)));
      // Neither the answer nor a mail that was sent shows anything of the hidden one.
      expect(called.text + s.sent.join()).not.toContain(SECRET);
      // list_accounts tells the rule itself (D111), and the address may stand nowhere else.
      const beyondRule =
        tool === 'list_accounts' ? called.text.replace(BANK_SENTENCE, '') : called.text;
      expect(beyondRule).not.toContain('bank@example.com');
      return { ...called, ...s };
    };

    const visible = await run(VISIBLE);
    expect(visible.isError, visible.text).toBe(false);
    if (folder === null) return;

    const hidden = await run(HIDDEN);
    expect(hidden.text).toContain('hidden_by_filter: ');
    expect(hidden.box.touches).toEqual([]);
    expect(hidden.sent).toEqual([]);

    const missing = await run(MISSING);
    expect(missing.text).toContain('not_found: ');
    expect(missing.box.touches).toEqual([]);
    expect(missing.sent).toEqual([]);
  });

  it.each(
    (['gmail', 'imap'] as const).flatMap((provider) =>
      THREAD_TOOLS.map(([tool, folder, more]) => ({ provider, tool, folder, more })),
    ),
  )('$provider $tool of a conversation', async ({ provider, tool, folder, more }) => {
    const mailbox = PATHS[provider][folder];
    /** The root is visible; of the two answers the second is hidden. */
    const mixed = () => {
      const box = mailboxFor(provider);
      const root = box.put(mailbox, 1, fakeMail());
      const { threadId } = root;
      const references = [root.messageId];
      box.put(mailbox, 2, fakeMail({ threadId, references }));
      box.put(mailbox, 3, secret({ threadId, references }));
      return { s: setup(provider, { one: hide(...BANK_MAIL) }, box), root };
    };
    const { s, root } = mixed();
    const threadId = threadIdIn(provider, mailbox, root);
    const out = await s.answer(tool, { threadId, ...more });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    for (const touch of s.box.touches) expect(touch.uids).not.toContain(3);
    if (tool === 'get_thread') {
      expect(out).toMatchObject({ olderOmitted: 0, hiddenByFilter: 1 });
      expect(out.messages).toHaveLength(2);
    } else {
      expect(s.box.touches.map((t) => t.uids)).toEqual([[1, 2]]);
      expect(out.warnings).toEqual([hiddenSkippedWarning(1)]);
    }

    // Only hidden ones: on another server the same answer as for a conversation that is not there.
    const box = mailboxFor(provider);
    const alone = box.put(mailbox, 3, secret());
    const all = setup(provider, { one: hide(...BANK_MAIL) }, box);
    const hidden = await all.call(tool, {
      threadId: threadIdIn(provider, mailbox, alone),
      ...more,
    });
    const nothing = await all.call(tool, {
      threadId: threadIdIn(provider, mailbox, fakeMail()),
      ...more,
    });
    expect(nothing.text).toContain('not_found: ');
    if (provider === 'gmail') expect(hidden.text).toContain('hidden_by_filter: ');
    else expect(hidden).toEqual(nothing);
    expect(all.box.touches).toEqual([]);
  });

  it('counts and pages list_drafts after the filter', async () => {
    const box = mailboxFor('imap');
    for (const uid of [1, 3, 5]) box.put('Drafts', uid, fakeMail());
    for (const uid of [2, 4, 6]) box.put('Drafts', uid, secret());
    const s = setup('imap', { one: hide(...BANK_MAIL) }, box);
    const first = await s.answer('list_drafts', { pageSize: 2 });
    expect(first.drafts?.map((d) => d.id)).toEqual([idOf('Drafts', 5), idOf('Drafts', 3)]);
    const second = await s.answer('list_drafts', { pageSize: 2, pageToken: first.nextPageToken });
    expect(second.drafts?.map((d) => d.id)).toEqual([idOf('Drafts', 1)]);
    expect(second.nextPageToken).toBeNull();
    expect(JSON.stringify([first, second])).not.toContain(SECRET);
  });

  it('keeps the newest visible messages of a long conversation', async () => {
    const box = mailboxFor('gmail');
    const { all } = PATHS.gmail;
    for (let uid = 1; uid <= 53; uid += 1) box.put(all, uid, fakeMail({ threadId: 't' }));
    for (let uid = 54; uid <= 60; uid += 1) box.put(all, uid, secret({ threadId: 't' }));
    const s = setup('gmail', { one: hide(...BANK_MAIL) }, box);
    const out = await s.answer('get_thread', { threadId: gmailThread('t'), format: 'metadata' });
    expect(out).toMatchObject({ olderOmitted: 3, hiddenByFilter: 7 });
    expect(out.messages).toHaveLength(50);
  });

  it('applies the filter of the account on every endpoint, together with that of the endpoint', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail());
    box.put('INBOX', 2, secret());
    box.put('INBOX', 3, fakeMail({ subject: 'Private' }));
    const s = setup(
      'imap',
      {
        account: hide(...BANK_MAIL),
        one: hide({ field: 'subject', rel: 'is', value: 'private' }),
      },
      box,
    );
    const code = async (path: string, uid: number) => {
      const { text, isError } = await s.call(
        'get_message',
        { messageId: idOf('INBOX', uid) },
        path,
      );
      return isError ? /[a-z_]+(?=: )/.exec(text)?.[0] : 'ok';
    };
    const codes = async (path: string) => [
      await code(path, 1),
      await code(path, 2),
      await code(path, 3),
    ];
    expect(await codes('/mcp')).toEqual(['ok', 'hidden_by_filter', 'ok']);
    expect(await codes('/mcp/two')).toEqual(['ok', 'hidden_by_filter', 'ok']);
    expect(await codes('/mcp/one')).toEqual(['ok', 'hidden_by_filter', 'hidden_by_filter']);
  });
});

describe('ids made up by hand', () => {
  it('sees the label of a Gmail folder that Gmail leaves out of the labels', async () => {
    const box = mailboxFor('gmail').folder('Bank');
    box.put('Bank', 5, secret({ from: 'friend@example.com', labels: new Set(['Bank']) }));
    const s = setup('gmail', { one: hide(label('is', 'Bank')) }, box);
    const { text } = await s.call('get_message', { messageId: idOf('Bank', 5) });
    expect(text).toContain('hidden_by_filter: ');
    expect(box.touches).toEqual([]);
  });

  it('knows a label called like the folder of all mail', async () => {
    // imapflow guesses \All from the name when it lists this one folder on its own.
    const box = mailboxFor('gmail').folder('All Mail', '\\All');
    box.put('All Mail', 5, secret({ from: 'friend@example.com', labels: new Set(['All Mail']) }));
    const s = setup('gmail', { one: hide(label('is', 'All Mail')) }, box);
    const { text } = await s.call('get_message', { messageId: idOf('All Mail', 5) });
    expect(text).toContain('hidden_by_filter: ');
  });

  it.each(['[Gmail]/Trash', '[Gmail]/Important'])(
    'refuses %s, whose label is not known',
    async (path) => {
      const box = mailboxFor('gmail').folder('[Gmail]/Important');
      box.put('[Gmail]/Important', 5, secret({ from: 'friend@example.com' }));
      const s = setup('gmail', { one: hide(label('is', 'TRASH'), label('is', 'IMPORTANT')) }, box);
      const { text, isError } = await s.call('get_message', { messageId: idOf(path, 5) });
      expect(isError).toBe(true);
      expect(text).not.toContain(SECRET);
    },
  );

  it('needs the label of a Gmail folder only for a rule about labels', async () => {
    const box = mailboxFor('gmail').folder('[Gmail]/Important');
    box.put('[Gmail]/Important', 5, fakeMail());
    const s = setup('gmail', { one: hide(...BANK_MAIL) }, box);
    await s.answer('get_message', { messageId: idOf('[Gmail]/Important', 5) });
  });

  it('takes a label called like the sent mail for no more than its name', async () => {
    const box = mailboxFor('gmail').folder('Elküldött', '\\Sent');
    box.put('Elküldött', 5, secret());
    const s = setup('gmail', { one: show(label('is', 'SENT')) }, box);
    const { text } = await s.call('get_message', { messageId: idOf('Elküldött', 5) });
    expect(text).toContain('hidden_by_filter: ');
  });

  it('takes a folder by the name the server opened', async () => {
    const box = new FakeMailbox(false, 'INBOX.', '.').folder('INBOX').folder('INBOX.Bank');
    box.put('INBOX.Bank', 5, secret({ from: 'friend@example.com' }));
    const rule = hide(label('is', 'INBOX.Bank'));
    const s = setup('imap', { one: rule }, box);
    for (const mailbox of ['Bank', 'INBOX.Bank']) {
      const { text } = await s.call('get_message', { messageId: idOf(mailbox, 5) });
      expect(text, mailbox).toContain('hidden_by_filter: ');
    }
    const open = setup('imap', {}, box);
    // An id always carries the name the folder was opened by.
    const out = await open.answer('get_message', { messageId: idOf('Bank', 5) });
    expect(out).toMatchObject({ mailbox: 'INBOX.Bank', id: idOf('INBOX.Bank', 5) });
  });

  it('refuses a folder opened by a name the server does not list', async () => {
    const box = mailboxFor('imap').folder('Bank').folder('Bank/');
    box.put('Bank/', 5, secret({ from: 'friend@example.com' }));
    const list = box.client.list.bind(box.client);
    box.client.list = async () => (await list()).filter((folder) => folder.path !== 'Bank/');
    const s = setup('imap', { one: hide(label('is', 'Bank')) }, box);
    const { text } = await s.call('get_message', { messageId: idOf('Bank/', 5) });
    expect(text).toContain('mailbox_not_found: ');
    expect(box.touches).toEqual([]);
  });

  it('finds no conversation by a part of a header', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail());
    box.put('INBOX', 2, secret());
    const s = setup('imap', { one: hide(...BANK_MAIL) }, box);
    const part = await s.call('get_thread', { threadId: headerThread('INBOX', '@example.com') });
    const none = await s.call('get_thread', { threadId: headerThread('INBOX', '<no@where>') });
    expect(part.text).toContain('not_found: ');
    expect(part).toEqual(none);
  });

  it.each(['tok-SECRET', '<tok-SECRET', 'tok-SECRET@example.com>', '<a <tok-SECRET@example.com>'])(
    'asks the server the same for the part %s of an id, whether hidden mail has it or not',
    async (part) => {
      const run = async (tool: string, messageId: string) => {
        const box = mailboxFor('imap');
        box.put('INBOX', 2, secret({ messageId, references: [`<a ${messageId}`] }));
        const s = setup('imap', { one: hide(...BANK_MAIL, label('is', 'Work')) }, box);
        const { text } = await s.call(tool, {
          threadId: headerThread('INBOX', part),
          ...(tool === 'update_labels' ? { add: ['STARRED'] } : {}),
        });
        return { text, lists: box.lists, searches: box.searches, fetches: box.fetches };
      };
      for (const tool of ['get_thread', 'update_labels', 'trash', 'mark_spam']) {
        const hit = await run(tool, '<tok-SECRET@example.com>');
        expect(hit, tool).toEqual(await run(tool, '<other@example.com>'));
        expect(hit.text).toContain('not_found: ');
      }
    },
  );

  it('takes no header id on a filtered Gmail account', async () => {
    const box = mailboxFor('gmail');
    const mail = box.put('INBOX', 1, fakeMail());
    const s = setup('gmail', { one: hide(...BANK_MAIL) }, box);
    const threadId = headerThread('INBOX', mail.messageId);
    expect((await s.call('get_thread', { threadId })).text).toContain('invalid_id: ');
    expect((await s.call('trash', { threadId })).text).toContain('invalid_id: ');
  });

  it('opens no folder that shows the mail of others when the filter is about folders', async () => {
    const box = mailboxFor('imap')
      .folder('All', '\\All')
      .folder('Bank')
      .folder('Marked', '\\Flagged');
    for (const path of ['All', 'Marked']) box.put(path, 5, secret());
    const s = setup('imap', { one: hide(label('is', 'Bank')) }, box);
    for (const path of ['All', 'Marked']) {
      const { text } = await s.call('get_message', { messageId: idOf(path, 5) });
      expect(text, path).toContain('not_permitted: ');
    }
    expect((await s.call('search', { query: 'in:all' })).text).toContain('not_permitted');
    expect(box.touches).toEqual([]);
    // Without a condition on folders it is as any other folder.
    const other = setup('imap', { one: hide(...BANK_MAIL) }, box);
    expect((await other.call('get_message', { messageId: idOf('All', 5) })).text).toContain(
      'hidden_by_filter: ',
    );
  });
});

/** The last segment of a message's link, the reverse of what src/gmail-web.ts reads. */
function messageToken(emailId: string): string {
  const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const alphabet = 'BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz';
  let value = 0n;
  for (const char of Buffer.from(`msg-f:${emailId}`).toString('base64').replaceAll('=', '')) {
    value = value * 64n + BigInt(base64.indexOf(char));
  }
  let token = '';
  for (; value > 0n; value /= 40n) token = (alphabet[Number(value % 40n)] ?? '') + token;
  return token;
}

describe('a Gmail link', () => {
  it('opens a visible mail only', async () => {
    const box = mailboxFor('gmail');
    const { all } = PATHS.gmail;
    const mail = box.put(all, 1, fakeMail({ emailId: '1790000000000000001' }));
    const hidden = box.put(
      all,
      2,
      secret({ emailId: '1790000000000000002', threadId: mail.threadId }),
    );
    const s = setup('gmail', { one: hide(...BANK_MAIL) }, box);
    const messageId = `https://mail.google.com/mail/u/0/#inbox/${messageToken(mail.emailId)}`;
    const gone = `https://mail.google.com/mail/u/0/#inbox/${messageToken(hidden.emailId)}`;
    expect((await s.call('get_message', { messageId })).isError).toBe(false);
    expect((await s.call('get_message', { messageId: gone })).text).toContain('hidden_by_filter: ');
    expect((await s.call('get_thread', { threadId: gone })).text).toContain('hidden_by_filter: ');
    expect(box.touches.every((t) => !t.uids.includes(2))).toBe(true);
  });
});

describe('own drafts (D100)', () => {
  const DRAFT = { to: ['bank@example.com'], subject: 'Mine', body: 'Hi' };
  const FILTERS = { one: hide(...BANK_MAIL), two: hide(...BANK_MAIL) };

  it.each(['gmail', 'imap'] as const)(
    '%s: only the endpoint that wrote it last sees it',
    async (provider) => {
      const s = setup(provider, FILTERS);
      const first = await s.answer('create_draft', DRAFT);
      const get = async (draftId: string | undefined, path: string) =>
        (await s.call('get_draft', { draftId }, path)).isError ? 'no' : 'yes';
      expect(await get(first.draftId, '/mcp/one')).toBe('yes');
      expect(await get(first.draftId, '/mcp/two')).toBe('no');
      expect((await s.answer('list_drafts', {})).drafts).toHaveLength(1);
      expect((await s.answer('list_drafts', {}, '/mcp/two')).drafts).toHaveLength(0);

      // /mcp has no filter, so it can write hidden text into the draft: the first owner must lose it.
      const second = await s.answer(
        'update_draft',
        { draftId: first.draftId, body: SECRET },
        '/mcp',
      );
      expect(await get(second.draftId, '/mcp/one')).toBe('no');
      expect((await s.answer('list_drafts', { account: 'a' }, '/mcp')).drafts).toHaveLength(1);
      expect((await s.answer('list_drafts', {})).drafts).toHaveLength(0);
      const { drafts } = PATHS[provider];
      const [uid = 0] = s.box.uids(drafts);
      const { emailId = '', messageId = '' } = s.box.mail(drafts, uid) ?? {};
      const draft =
        provider === 'gmail'
          ? { key: emailId, messageId: null }
          : { key: JSON.stringify([drafts, UID_VALIDITY, uid]), messageId };
      expect(s.owners.ownerOf('a', draft)).toBe('mcp');
    },
  );

  it.each(['gmail', 'imap'] as const)(
    '%s: it keeps its owner in the trash and back',
    async (provider) => {
      const s = setup(provider, FILTERS);
      const { draftId } = await s.answer('create_draft', DRAFT);
      const deleted = await s.answer('delete_draft', { draftId });
      expect(deleted.warnings).toEqual([]);
      const [trashed] = deleted.messageIds ?? [];
      expect((await s.call('get_message', { messageId: trashed })).isError).toBe(false);
      expect((await s.call('get_message', { messageId: trashed }, '/mcp/two')).text).toContain(
        'hidden_by_filter: ',
      );
      const restored = await s.answer('untrash', { messageId: trashed });
      const [back] = restored.messageIds ?? [];
      expect((await s.call('get_message', { messageId: back })).isError).toBe(false);
      const again = await s.answer('trash', { messageId: back });
      expect(again.warnings).toEqual([]);
    },
  );

  it('makes nobody the owner of a mail that was no own draft', async () => {
    const box = twoMailsEach('imap');
    const s = setup('imap', FILTERS, box);
    const { messageIds } = await s.answer('trash', { messageId: idOf('INBOX', VISIBLE) });
    const [messageId = ''] = messageIds ?? [];
    expect(messageId).not.toBe('');
    expect(s.owners.hasAny('a', 'key-one')).toBe(false);
  });

  it.each(['gmail', 'imap'] as const)('%s: a sent draft is forgotten', async (provider) => {
    const s = setup(provider, FILTERS);
    const { draftId } = await s.answer('create_draft', DRAFT);
    expect(s.owners.hasAny('a', 'key-one')).toBe(true);
    expect((await s.answer('send', { draftId })).warnings).toEqual([]);
    expect(s.owners.hasAny('a', 'key-one')).toBe(false);
    expect(s.box.uids(PATHS[provider].drafts)).toEqual([]);
  });

  it('leaves a draft alone that got hidden while it was sent', async () => {
    const box = twoMailsEach('imap');
    const s = setup('imap', FILTERS, box);
    s.whileSending(() => {
      const draft = box.mail('Drafts', VISIBLE);
      if (draft !== undefined) draft.to = ['bank@example.com'];
    });
    const out = await s.answer('send', { draftId: idOf('Drafts', VISIBLE) });
    expect(s.sent).toHaveLength(1);
    expect(out.warnings).toEqual([SENT_DRAFT_HIDDEN_WARNING]);
    expect(box.uids('Drafts')).toContain(VISIBLE);
  });

  it('is no mail that another folder brought to its place', async () => {
    const box = mailboxFor('imap').folder('Projects');
    const s = setup('imap', FILTERS, box);
    const { draftId } = await s.answer('create_draft', DRAFT);
    const moved = await s.answer('update_labels', { messageId: draftId, add: ['Work'] });
    const [messageId] = moved.messageIds ?? [];
    expect((await s.call('get_message', { messageId })).isError).toBe(false);
    const [uid = 0] = box.uids('Work');
    box.put('Projects', uid, secret());
    await s.answer('manage_label', { action: 'rename', name: 'Work', newName: 'Old' });
    await s.answer('manage_label', { action: 'rename', name: 'Projects', newName: 'Work' });
    for (const tool of ['get_message', 'trash']) {
      expect((await s.call(tool, { messageId })).text, tool).toContain('hidden_by_filter: ');
    }
  });

  it("is nobody's without a Message-ID", async () => {
    const s = setup('imap', FILTERS);
    const append = s.box.client.append.bind(s.box.client);
    s.box.client.append = async (path, ...rest) => {
      const done = await append(path, ...rest);
      for (const uid of s.box.uids('Drafts')) {
        const mail = s.box.mail('Drafts', uid);
        if (mail !== undefined) mail.messageId = '';
      }
      return done;
    };
    const { draftId } = await s.answer('create_draft', DRAFT);
    expect((await s.call('get_draft', { draftId })).text).toContain('hidden_by_filter: ');
    expect(s.owners.hasAny('a', 'key-one')).toBe(false);
  });

  it.each(['gmail', 'imap'] as const)(
    '%s: a write that is done succeeds when its owner cannot be stored',
    async (provider) => {
      const box = mailboxFor(provider);
      box.put(PATHS[provider].all, 1, fakeMail());
      const s = setup(provider, {}, box);
      const fail = () => {
        throw new Error('database is locked');
      };
      Object.assign(s.owners, { setOwner: fail, move: fail, remove: fail });
      const { draftId } = await s.answer('create_draft', DRAFT);
      const updated = await s.answer('update_draft', { draftId, subject: 'New' });
      expect(updated.warnings).toEqual([]);
      const messageId = idOf(PATHS[provider].all, 1);
      expect((await s.answer('trash', { messageId })).warnings).toEqual([]);
      expect((await s.answer('send', { draftId: updated.draftId })).warnings).toEqual([]);
    },
  );

  it('is out of reach with a broken filter', async () => {
    const box = mailboxFor('imap').folder('Bank');
    const s = setup('imap', { one: show(label('is', 'Bank')) }, box);
    const { draftId } = await s.answer('create_draft', DRAFT);
    expect((await s.call('get_draft', { draftId })).isError).toBe(false);
    box.folders.delete('Bank');
    expect((await s.call('get_draft', { draftId })).text).toContain('filter_broken: ');
  });
});

describe('between the locks of one call', () => {
  it.each(['reply', 'forward', 'create_draft'])('%s asks again in every lock', async (tool) => {
    const box = twoMailsEach('imap');
    const s = setup('imap', { one: hide(...BANK_MAIL) }, box);
    // The first lock is given at once; before the second the mail becomes hidden.
    box.beforeLock = () => {
      box.beforeLock = () => {
        const mail = box.mail('INBOX', VISIBLE);
        if (mail !== undefined) mail.from = 'bank@example.com';
      };
    };
    const id = idOf('INBOX', VISIBLE);
    const args = {
      reply: { messageId: id, body: 'x' },
      forward: { messageId: id, to: ['friend@example.com'] },
      create_draft: { replyToMessageId: id, body: 'x' },
    }[tool];
    expect((await s.call(tool, args ?? {})).text).toContain('hidden_by_filter: ');
    expect(s.sent).toEqual([]);
    expect(box.touches.filter((t) => t.op === 'append')).toEqual([]);
  });
});

describe('the first lock of a reply', () => {
  it('asks too, although a later one asks again', async () => {
    const box = twoMailsEach('imap');
    const s = setup('imap', { one: hide(...BANK_MAIL) }, box);
    box.beforeLock = () => {
      box.beforeLock = () => {
        const mail = box.mail('INBOX', HIDDEN);
        if (mail !== undefined) mail.from = 'friend@example.com';
      };
    };
    const { text } = await s.call('reply', { messageId: idOf('INBOX', HIDDEN), body: 'x' });
    expect(text).toContain('hidden_by_filter: ');
    expect(s.sent).toEqual([]);
  });
});

describe('a write that hides the mail', () => {
  it('says so after a label change on Gmail', async () => {
    const box = mailboxFor('gmail').folder('Bank');
    box.put(PATHS.gmail.all, 1, fakeMail());
    const s = setup('gmail', { one: hide(label('is', 'Bank')) }, box);
    const messageId = idOf(PATHS.gmail.all, 1);
    expect((await s.answer('update_labels', { messageId, add: ['Work'] })).warnings).toEqual([]);
    const out = await s.answer('update_labels', { messageId, add: ['Bank'] });
    expect(out.warnings).toEqual([NOW_HIDDEN_WARNING]);
  });

  it.each(['gmail', 'imap'] as const)('says so after a move on %s', async (provider) => {
    const { all, trash } = PATHS[provider];
    const box = mailboxFor(provider);
    box.put(all, 1, fakeMail());
    const rule = hide(label('is', provider === 'gmail' ? 'TRASH' : trash));
    const s = setup(provider, { one: rule }, box);
    const out = await s.answer('trash', { messageId: idOf(all, 1) });
    expect(out.warnings).toEqual([NOW_HIDDEN_WARNING]);
  });
});

describe('a filter that names a label that is gone (D108)', () => {
  it.each(CASES)('$provider $tool $i', async ({ provider, tool, toolCase }) => {
    const box = twoMailsEach(provider);
    const s = setup(provider, { one: hide(label('is', 'Bank')) }, box);
    const mailbox = PATHS[provider][toolCase.folder ?? 'all'];
    const { text, isError } = await s.call(tool, toolCase.args(idOf(mailbox, VISIBLE)));
    if (['list_accounts', 'list_labels', 'manage_label'].includes(tool)) {
      expect(isError, text).toBe(false);
      return;
    }
    expect(text).toContain('filter_broken');
    expect(text).not.toContain('Bank');
    expect(box.touches).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  it.each(THREAD_TOOLS)('%s of a conversation', async (tool, folder, more) => {
    const box = twoMailsEach('gmail');
    const s = setup('gmail', { one: hide(label('is', 'Bank')) }, box);
    const mail = box.mail(PATHS.gmail[folder], VISIBLE) ?? fakeMail();
    const { text } = await s.call(tool, { threadId: gmailThread(mail.threadId), ...more });
    expect(text).toContain('filter_broken: ');
    expect(box.touches).toEqual([]);
  });

  it('searches nothing, not even for a mail that is not there', async () => {
    const box = twoMailsEach('gmail');
    const s = setup('gmail', { one: hide(label('is', 'Bank')) }, box);
    const threadId = `https://mail.google.com/mail/u/0/#inbox/${messageToken('1790000000000000009')}`;
    for (const [tool, args] of [
      ['get_thread', { threadId }],
      ['get_thread', { threadId: gmailThread('1') }],
      ['trash', { threadId: gmailThread('1') }],
      ['list_drafts', {}],
    ] as const) {
      expect((await s.call(tool, args)).text, tool).toContain('filter_broken: ');
    }
    expect(box.searches).toBe(0);
  });

  it('counts a folder that holds no mail as gone, and takes a system label as there', async () => {
    const box = twoMailsEach('gmail').folder('Bank', undefined, ['\\Noselect']);
    const messageId = idOf(PATHS.gmail.all, VISIBLE);
    const gone = setup('gmail', { one: hide(label('is', 'Bank')) }, box);
    expect((await gone.call('get_message', { messageId })).text).toContain('filter_broken: ');
    const system = setup('gmail', { one: hide(label('is', 'MUTED')) }, box);
    expect((await system.call('get_message', { messageId })).isError).toBe(false);
    const elsewhere = setup('imap', { one: hide(label('is', 'MUTED')) }, twoMailsEach('imap'));
    const { text } = await elsewhere.call('get_message', { messageId: idOf('INBOX', VISIBLE) });
    expect(text).toContain('filter_broken: ');
  });

  it('is broken when the stored filter cannot be read', async () => {
    const s = setup('imap', { one: BROKEN_JSON }, twoMailsEach('imap'));
    const messageId = idOf('INBOX', VISIBLE);
    expect((await s.call('get_message', { messageId })).text).toContain('filter_broken: ');
    expect((await s.call('list_drafts', {})).text).toContain('filter_broken: ');
    // The other endpoint has no filter, but nobody may touch the labels.
    const other = await s.call('get_message', { messageId, format: 'metadata' }, '/mcp/two');
    expect(other.isError).toBe(false);
    for (const args of [
      { action: 'create', name: 'New' },
      { action: 'rename', name: 'Work', newName: 'New' },
      { action: 'delete', name: 'Work' },
    ]) {
      const { isError } = await s.call('manage_label', args, '/mcp/two');
      expect(isError, args.action).toBe(true);
    }
    expect(s.box.touches).toEqual([]);
  });
});

describe('label names of a filter (D109)', () => {
  /** /mcp/one hides Clients/Bank, which is gone; /mcp/two has no filter. */
  const REFUSED: [string, object][] = [
    ['the name', { action: 'create', name: 'Clients/Bank' }],
    ['its parent', { action: 'create', name: 'Clients' }],
    ['a rename to it', { action: 'rename', name: 'Work', newName: 'Clients/Bank' }],
    ['a rename to its parent', { action: 'rename', name: 'Work', newName: 'Clients' }],
    ['another case', { action: 'create', name: 'clients/BANK' }],
    ['a delimiter at the end', { action: 'create', name: 'Clients/Bank/' }],
    ['a double delimiter', { action: 'create', name: 'Clients//Bank' }],
    ['a delimiter at the start', { action: 'create', name: '/Clients/Bank' }],
    ['spaces around it', { action: 'create', name: ' Clients / Bank ' }],
    ['a label below it, which would make it too', { action: 'create', name: 'Clients/Bank/Old' }],
  ];
  it.each(REFUSED)('refuses %s on every endpoint', async (_what, args) => {
    const s = setup('gmail', { one: hide(label('is', 'Clients/Bank')) });
    for (const path of ['/mcp/one', '/mcp/two']) {
      const { text } = await s.call('manage_label', args, path);
      expect(text, path).toContain('not_permitted: ');
      expect(text).not.toContain('Bank');
    }
    expect(s.box.touches).toEqual([]);
  });

  it('refuses to rename or delete what a filter names, and what is above it', async () => {
    const box = mailboxFor('gmail').folder('Clients').folder('Clients/Bank');
    const s = setup('gmail', { one: hide(label('has', 'bank')) }, box);
    for (const name of ['Clients', 'Clients/Bank']) {
      for (const args of [
        { action: 'rename', name, newName: 'New' },
        { action: 'delete', name },
      ]) {
        const { text } = await s.call('manage_label', args, '/mcp/two');
        expect(text, name).toContain('not_permitted: ');
      }
    }
    expect(box.touches).toEqual([]);
  });

  it('refuses a rename that gives a label below it such a name', async () => {
    const box = mailboxFor('gmail').folder('Old').folder('Old/Bank');
    const s = setup('gmail', { one: hide(label('has', 'Clients/Bank')) }, box);
    const args = { action: 'rename', name: 'Old', newName: 'Clients' };
    expect((await s.call('manage_label', args, '/mcp/two')).text).toContain('not_permitted: ');
    expect(box.touches).toEqual([]);
  });

  it('adds the prefix of the server before it compares', async () => {
    const box = new FakeMailbox(false, 'INBOX.', '.').folder('INBOX');
    const s = setup('imap', { one: hide(label('is', 'INBOX.Bank')) }, box);
    const { text } = await s.call('manage_label', { action: 'create', name: 'Bank' }, '/mcp/two');
    expect(text).toContain('not_permitted: ');
  });

  it('leaves other names alone', async () => {
    const s = setup('gmail', { one: hide(label('is', 'Clients/Bank')) });
    for (const path of ['/mcp/one', '/mcp/two']) {
      const { isError } = await s.call(
        'manage_label',
        { action: 'create', name: `New ${path}` },
        path,
      );
      expect(isError).toBe(false);
    }
  });

  it('does not say how many mails a label holds on a filtered endpoint', async () => {
    const box = mailboxFor('imap');
    box.put('Work', 1, secret());
    const s = setup('imap', { one: hide(...BANK_MAIL) }, box);
    const { text } = await s.call('manage_label', { action: 'delete', name: 'Work' });
    expect(text).toContain('not_permitted: The folder still holds messages; move them out first.');
    const open = await s.call('manage_label', { action: 'delete', name: 'Work' }, '/mcp/two');
    expect(open.text).toContain('still holds 1 messages');
  });

  it.each(['/mcp/two', '/mcp'])('update_labels makes no such label on %s', async (path) => {
    const box = mailboxFor('gmail');
    box.put(PATHS.gmail.all, 1, fakeMail());
    const s = setup('gmail', { one: hide(label('is', 'Bank')) }, box);
    const messageId = idOf(PATHS.gmail.all, 1);
    const add = (name: string) => s.call('update_labels', { messageId, add: [name] }, path);
    expect((await add('Bank')).text).toContain('not_permitted: ');
    expect(box.touches).toEqual([]);
    expect((await add('INBOX')).isError).toBe(false);
    expect((await add('Something new')).isError).toBe(false);
  });

  it('update_labels moves no mail to a folder a filter names and the server lacks', async () => {
    const box = mailboxFor('imap');
    box.put('INBOX', 1, fakeMail());
    const s = setup('imap', { one: hide(label('is', 'Bank')) }, box);
    const args = { messageId: idOf('INBOX', 1), add: ['Bank'] };
    expect((await s.call('update_labels', args, '/mcp/two')).text).toContain('not_permitted: ');
    expect((await s.call('update_labels', { ...args, add: ['Nope'] }, '/mcp/two')).text).toContain(
      'mailbox_not_found: ',
    );
  });
});

describe('an account without any filter', () => {
  it('asks the server nothing more, and never waits for a second lock', async () => {
    const s = setup('imap', {}, twoMailsEach('imap'));
    const { box } = s;
    await s.answer('get_message', { messageId: idOf('INBOX', HIDDEN), format: 'metadata' });
    expect([box.lists, box.fetches]).toEqual([0, 1]);
    await s.answer('manage_label', { action: 'create', name: 'New' });
    expect(box.lists).toBe(1);
  });

  it('still reads a conversation by a part of a header', async () => {
    const s = setup('imap', {}, twoMailsEach('imap'));
    const out = await s.answer('get_thread', { threadId: headerThread('INBOX', '@example.com') });
    expect(out).toMatchObject({ hiddenByFilter: 0 });
    expect(out.messages).toHaveLength(2);
  });
});
