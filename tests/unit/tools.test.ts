import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport, type CallToolResult } from '@modelcontextprotocol/client';
import { buildMcpServer, type ToolDeps } from '../../src/server.js';
import type { Account } from '../../src/config/types.js';
import type { LogRecord } from '../../src/log.js';
import type { MailProvider, MessageDetail, MessageSummary } from '../../src/mail/types.js';
import { encodeMessageId, encodeThreadId } from '../../src/ids.js';
import { UNTRUSTED_NOTE } from '../../src/tools/result.js';
import { MailError } from '../../src/errors.js';
import {
  ATTACHMENT_SIZE_NOTE,
  GMAIL_LINK_NOTE,
  PAGE_SIZE_LIMIT,
} from '../../src/tools/read-tools.js';
import { ATTACHMENT_LIMIT_BYTES, THREAD_MESSAGE_LIMIT } from '../../src/mail/imap-provider.js';
import { SERVER_INFO } from '../../src/server.js';
import { parseJsonText } from '../../src/boundary.js';
import { BUSY_MESSAGE, HEAVY_MAX_WAITING, HEAVY_WAIT_LIMIT_MS } from '../../src/tools/heavy.js';
import { callWhileHeld, holdHeavySlot, settle } from './heavy-fixture.js';

function account(id: string): Account {
  return { id, address: `${id}@example.org`, provider: 'imap', level: 'read' } as Account;
}

const ACCOUNTS = [account('a'), account('b')];

function summary(acc: string): MessageSummary {
  return {
    id: encodeMessageId({ account: acc, mailbox: 'INBOX', uidValidity: '1', uid: 1 }),
    threadId: 't',
    account: acc,
    mailbox: 'INBOX',
    date: '2026-11-20T00:00:00.000Z',
    receivedAt: '2026-11-20T00:00:00.000Z',
    from: [{ name: 'Bob', address: 'bob@example.org' }],
    to: [],
    cc: [],
    subject: `hello from ${acc}`,
    flags: [],
    labels: [],
  };
}

function fakeProvider(acc: Account): MailProvider {
  const detail: MessageDetail = {
    ...summary(acc.id),
    replyTo: [],
    messageIdHeader: '<m@x>',
    inReplyTo: null,
    attachments: [],
    format: 'plain',
    body: 'Body text',
    truncated: false,
  };
  return {
    account: acc,
    search: () => Promise.resolve({ total: 1, messages: [summary(acc.id)] }),
    getMessage: () => Promise.resolve(detail),
    getThread: () => Promise.resolve({ messages: [detail], olderOmitted: 0 }),
    findGmailMessage: () => Promise.resolve(null),
    downloadAttachment: () =>
      Promise.resolve({ filename: 'a.pdf', mimeType: 'application/pdf', data: Buffer.from('pdf') }),
    listLabels: () => Promise.resolve([{ name: 'INBOX', specialUse: null }]),
    listDrafts: () => Promise.resolve({ total: 0, messages: [] }),
  };
}

const logs: LogRecord[] = [];
/** Every account here is read-only, so no write tool is registered and no writer is asked for. */
const noWriter: ToolDeps['writerFor'] = () => {
  throw new Error('read tools never ask for a writer');
};
const deps: ToolDeps = {
  providerFor: (id) => fakeProvider(ACCOUNTS.find((a) => a.id === id) ?? account(id)),
  writerFor: noWriter,
  log: (record) => logs.push(record),
};

const clients: Client[] = [];

async function connect(scopedAccountId?: string): Promise<Client> {
  const scope = {
    accounts:
      scopedAccountId === undefined ? ACCOUNTS : ACCOUNTS.filter((a) => a.id === scopedAccountId),
    scopedAccountId,
  };
  const server = buildMcpServer(scope, deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  logs.length = 0;
});

describe('tool list', () => {
  it('registers the eight read tools', async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'download_attachment',
      'get_draft',
      'get_message',
      'get_thread',
      'list_accounts',
      'list_drafts',
      'list_labels',
      'search',
    ]);
  });

  it('states the limits the code enforces', async () => {
    const tools = (await (await connect()).listTools()).tools;
    const describe = (name: string): string =>
      tools.find((t) => t.name === name)?.description ?? '';
    expect(describe('download_attachment')).toContain(
      `max ${String(ATTACHMENT_LIMIT_BYTES / (1024 * 1024))} MB`,
    );
    expect(describe('get_thread')).toContain(`newest ${String(THREAD_MESSAGE_LIMIT)}`);
    for (const name of ['get_message', 'get_thread', 'get_draft']) {
      expect(describe(name), name).toContain(ATTACHMENT_SIZE_NOTE);
    }
    for (const name of ['search', 'list_drafts']) {
      const schema = tools.find((t) => t.name === name)?.inputSchema;
      expect(schema?.properties?.pageSize, name).toMatchObject({ maximum: PAGE_SIZE_LIMIT });
    }
  });

  it('reports the version from package.json', () => {
    const pkg = parseJsonText(readFileSync('package.json', 'utf8'));
    expect(pkg).toMatchObject({ name: SERVER_INFO.name, version: SERVER_INFO.version });
  });

  it('exposes the account parameter only without a scope', async () => {
    const all = await connect();
    const scoped = await connect('b');
    const searchAll = (await all.listTools()).tools.find((t) => t.name === 'search');
    const searchScoped = (await scoped.listTools()).tools.find((t) => t.name === 'search');
    expect(Object.keys(searchAll?.inputSchema.properties ?? {})).toContain('account');
    expect(Object.keys(searchScoped?.inputSchema.properties ?? {})).not.toContain('account');
  });

  it('warns in every tool description that mail content is untrusted', async () => {
    for (const client of [await connect(), await connect('a')]) {
      const tools = (await client.listTools()).tools;
      expect(tools).toHaveLength(8);
      for (const tool of tools) expect(tool.description, tool.name).toContain(UNTRUSTED_NOTE);
    }
  });
});

describe('tool calls', () => {
  it('lists accounts in scope only', async () => {
    const client = await connect('b');
    const result = await client.callTool({ name: 'list_accounts', arguments: {} });
    expect(JSON.parse(textOf(result)) as object).toEqual([
      { id: 'b', address: 'b@example.org', provider: 'imap', level: 'read', description: null },
    ]);
  });

  it('searches all accounts when no account is given', async () => {
    const client = await connect();
    const result = await client.callTool({ name: 'search', arguments: { query: 'hello' } });
    const parsed = JSON.parse(textOf(result)) as { messages: { account: string }[] };
    expect(parsed.messages.map((m) => m.account).sort()).toEqual(['a', 'b']);
    expect(logs[0]).toMatchObject({ tool: 'search', account: null, outcome: 'ok' });
  });

  it('reports and logs a search where every account failed as an error', async () => {
    const failingSearch = (fail: (id: string) => boolean): ToolDeps => ({
      providerFor: (id) => ({
        ...fakeProvider(account(id)),
        search: () =>
          fail(id)
            ? Promise.reject(new MailError('connection_failed', `account ${id} is down`))
            : Promise.resolve({ total: 1, messages: [summary(id)] }),
      }),
      writerFor: noWriter,
      log: (record) => logs.push(record),
    });
    const callSearch = async (toolDeps: ToolDeps) => {
      const server = buildMcpServer({ accounts: ACCOUNTS, scopedAccountId: undefined }, toolDeps);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'test', version: '0.0.0' });
      await client.connect(clientTransport);
      clients.push(client);
      return client.callTool({ name: 'search', arguments: {} });
    };

    const allDown = await callSearch(failingSearch(() => true));
    expect(allDown.isError).toBe(true);
    expect(JSON.parse(textOf(allDown))).toMatchObject({
      errors: [{ account: 'a' }, { account: 'b' }],
    });
    expect(logs[0]).toMatchObject({ tool: 'search', outcome: 'error', code: 'connection_failed' });

    const oneDown = await callSearch(failingSearch((id) => id === 'b'));
    expect(oneDown.isError).toBeFalsy();
    expect(logs[1]).toMatchObject({ tool: 'search', outcome: 'ok' });
  });

  it('shapes results by view', async () => {
    const client = await connect('a');
    const result = await client.callTool({ name: 'search', arguments: { view: 'ids' } });
    const parsed = JSON.parse(textOf(result)) as { messages: object[] };
    expect(Object.keys(parsed.messages[0] ?? {}).sort()).toEqual(['account', 'id', 'threadId']);
  });

  it('refuses ids of accounts outside the scope', async () => {
    const client = await connect('a');
    const foreign = encodeMessageId({ account: 'b', mailbox: 'INBOX', uidValidity: '1', uid: 1 });
    const result = await client.callTool({
      name: 'get_message',
      arguments: { messageId: foreign },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not available');
    expect(logs[0]).toMatchObject({
      tool: 'get_message',
      outcome: 'error',
      code: 'unknown_account',
    });
  });

  it('logs the message id and its account for id-based tools', async () => {
    const client = await connect();
    const id = encodeMessageId({ account: 'b', mailbox: 'INBOX', uidValidity: '1', uid: 7 });
    await client.callTool({ name: 'get_message', arguments: { messageId: id } });
    await client.callTool({ name: 'get_draft', arguments: { draftId: id } });
    await client.callTool({
      name: 'download_attachment',
      arguments: { messageId: id, attachmentId: '2' },
    });
    expect(logs.map((l) => [l.tool, l.account, l.id])).toEqual([
      ['get_message', 'b', id],
      ['get_draft', 'b', id],
      ['download_attachment', 'b', id],
    ]);
  });

  it('logs Gmail thread ids but not thread ids that embed a Message-ID', async () => {
    const client = await connect();
    const gmail = encodeThreadId({ kind: 'gmail', account: 'a', gmailThreadId: '17900' });
    const refs = encodeThreadId({
      kind: 'references',
      account: 'b',
      mailbox: 'INBOX',
      rootMessageId: '<root@example.org>',
    });
    await client.callTool({ name: 'get_thread', arguments: { threadId: gmail } });
    await client.callTool({ name: 'get_thread', arguments: { threadId: refs } });
    expect(logs.map((l) => [l.account, l.id])).toEqual([
      ['a', gmail],
      ['b', null],
    ]);
  });

  it('logs the class of an unexpected failure, never its message', async () => {
    const failure = Object.assign(new Error('server said: secret text'), {
      code: 'ECONNRESET',
      responseStatus: 'NO',
      serverResponseCode: 'UNAVAILABLE',
    });
    const failingDeps: ToolDeps = {
      providerFor: (id) => ({
        ...fakeProvider(account(id)),
        getMessage: () => Promise.reject(failure),
      }),
      writerFor: noWriter,
      log: (record) => logs.push(record),
    };
    const server = buildMcpServer({ accounts: ACCOUNTS, scopedAccountId: undefined }, failingDeps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);

    const id = encodeMessageId({ account: 'a', mailbox: 'INBOX', uidValidity: '1', uid: 1 });
    await client.callTool({ name: 'get_message', arguments: { messageId: id } });
    expect(logs[0]).toMatchObject({
      code: 'internal',
      error: {
        name: 'Error',
        code: 'ECONNRESET',
        responseStatus: 'NO',
        serverResponseCode: 'UNAVAILABLE',
      },
    });
    expect(JSON.stringify(logs)).not.toContain('secret');
  });

  it('logs no error class for expected failures', async () => {
    const client = await connect('a');
    const foreign = encodeMessageId({ account: 'b', mailbox: 'INBOX', uidValidity: '1', uid: 1 });
    await client.callTool({ name: 'get_message', arguments: { messageId: foreign } });
    expect(logs[0]).toMatchObject({ code: 'unknown_account', error: null });
  });

  it('logs no id for an invalid id', async () => {
    const client = await connect();
    await client.callTool({ name: 'get_message', arguments: { messageId: 'nope!' } });
    expect(logs[0]).toMatchObject({ tool: 'get_message', account: null, id: null });
  });

  it('reports invalid ids as tool errors', async () => {
    const client = await connect();
    const result = await client.callTool({
      name: 'get_message',
      arguments: { messageId: 'nope!' },
    });
    expect(result.isError).toBe(true);
  });

  it('returns attachments as embedded resources', async () => {
    const client = await connect();
    const id = encodeMessageId({ account: 'a', mailbox: 'INBOX', uidValidity: '1', uid: 1 });
    const result = await client.callTool({
      name: 'download_attachment',
      arguments: { messageId: id, attachmentId: '2' },
    });
    expect(result.content).toEqual([
      expect.objectContaining({
        type: 'resource',
        resource: expect.objectContaining({
          mimeType: 'application/pdf',
          blob: Buffer.from('pdf').toString('base64'),
        }) as object,
      }),
      { type: 'text', text: 'File name: a.pdf' },
    ]);
  });
});

describe('memory-heavy calls (D50)', () => {
  const messageOf = (acc: string): string =>
    encodeMessageId({ account: acc, mailbox: 'INBOX', uidValidity: '1', uid: 1 });
  const threadOf = (acc: string): string =>
    encodeThreadId({ kind: 'gmail', account: acc, gmailThreadId: '17900' });

  /** Every provider call, as "<account> <method> [format]", recorded when it starts. */
  const providerCalls: string[] = [];
  const recordingDeps: ToolDeps = {
    ...deps,
    providerFor: (id) => {
      const fake = fakeProvider(account(id));
      return {
        ...fake,
        getMessage: (ref, format) => {
          providerCalls.push(`${id} getMessage ${format}`);
          return fake.getMessage(ref, format);
        },
        getThread: (ref, format) => {
          providerCalls.push(`${id} getThread ${format}`);
          return fake.getThread(ref, format);
        },
        downloadAttachment: (ref, attachmentId) => {
          providerCalls.push(`${id} downloadAttachment`);
          return fake.downloadAttachment(ref, attachmentId);
        },
      };
    },
  };

  afterEach(() => {
    vi.useRealTimers();
    providerCalls.length = 0;
  });

  /** A client on its own server, as createMcpHandler builds one per HTTP request. */
  async function freshClient(toolDeps: ToolDeps = recordingDeps): Promise<Client> {
    const server = buildMcpServer({ accounts: ACCOUNTS, scopedAccountId: undefined }, toolDeps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  const HEAVY: [string, Record<string, string>, string][] = [
    [
      'download_attachment',
      { messageId: messageOf('a'), attachmentId: '2' },
      'a downloadAttachment',
    ],
    ['get_message', { messageId: messageOf('a'), format: 'raw' }, 'a getMessage raw'],
    ['get_draft', { draftId: messageOf('b'), format: 'raw' }, 'b getMessage raw'],
    ['get_thread', { threadId: threadOf('b') }, 'b getThread plain'],
    ['get_thread', { threadId: threadOf('a'), format: 'html' }, 'a getThread html'],
  ];

  it.each(HEAVY)('%s %j waits for the shared slot', async (name, args, expected) => {
    const { reachedWhileHeld, result } = await callWhileHeld(
      async () => (await freshClient()).callTool({ name, arguments: args }),
      () => providerCalls.length > 0,
    );
    expect(reachedWhileHeld).toBe(false);
    expect(result.isError).toBeFalsy();
    expect(providerCalls).toEqual([expected]);
  });

  const CHEAP: [string, Record<string, string>][] = [
    ['get_message', { messageId: messageOf('a') }],
    ['get_message', { messageId: messageOf('a'), format: 'html' }],
    ['get_message', { messageId: messageOf('a'), format: 'metadata' }],
    ['get_draft', { draftId: messageOf('a') }],
    ['get_thread', { threadId: threadOf('a'), format: 'metadata' }],
    ['get_thread', { threadId: threadOf('a'), format: 'raw' }],
    ['search', { query: 'hello' }],
    ['list_labels', { account: 'a' }],
    ['list_drafts', { account: 'a' }],
    ['list_accounts', {}],
  ];

  it.each(CHEAP)('%s %j does not wait behind a heavy call', async (name, args) => {
    // Some of these reach no provider at all, so the probe is the answer itself.
    let answered = false;
    const { reachedWhileHeld, result } = await callWhileHeld(
      async () => {
        const answer = await (await freshClient()).callTool({ name, arguments: args });
        answered = true;
        return answer;
      },
      () => answered,
    );
    expect(reachedWhileHeld).toBe(true);
    expect(result.isError).toBeFalsy();
  });

  it('runs heavy calls one at a time across accounts and server instances; one waits, the next is busy', async () => {
    const log: string[] = [];
    const finishers = new Map<string, () => void>();
    const blocking = (step: string): Promise<void> => {
      log.push(`start ${step}`);
      return new Promise<void>((resolve) =>
        finishers.set(step, () => {
          log.push(`end ${step}`);
          resolve();
        }),
      );
    };
    const slowDeps: ToolDeps = {
      ...deps,
      providerFor: (id) => {
        const fake = fakeProvider(account(id));
        return {
          ...fake,
          downloadAttachment: async (ref, attachmentId) => {
            await blocking(`download ${id}`);
            return fake.downloadAttachment(ref, attachmentId);
          },
          getThread: async (ref, format) => {
            await blocking(`thread ${id}`);
            return fake.getThread(ref, format);
          },
          getMessage: async (ref, format) => {
            await blocking(`raw ${id}`);
            return fake.getMessage(ref, format);
          },
        };
      },
    };
    const waitFor = async (step: string): Promise<void> => {
      while (!finishers.has(step)) await new Promise((resolve) => setImmediate(resolve));
    };

    // Each call gets its own server, like the HTTP endpoint builds one per request.
    const first = (await freshClient(slowDeps)).callTool({
      name: 'download_attachment',
      arguments: { messageId: messageOf('a'), attachmentId: '2' },
    });
    await waitFor('download a');
    const second = (await freshClient(slowDeps)).callTool({
      name: 'get_thread',
      arguments: { threadId: threadOf('b') },
    });
    await settle();
    // The queue holds HEAVY_MAX_WAITING calls; the next one is refused before it reaches the mail layer.
    expect(HEAVY_MAX_WAITING).toBe(1);
    const third = await (
      await freshClient(slowDeps)
    ).callTool({
      name: 'get_message',
      arguments: { messageId: messageOf('b'), format: 'raw' },
    });
    expect(third.isError).toBe(true);
    expect(textOf(third)).toBe(`busy: ${BUSY_MESSAGE}`);
    expect(log).toEqual(['start download a']);
    finishers.get('download a')?.();
    await waitFor('thread b');
    await settle();
    expect(log).toEqual(['start download a', 'end download a', 'start thread b']);
    finishers.get('thread b')?.();
    for (const result of await Promise.all([first, second])) {
      expect(result.isError).toBeFalsy();
    }
  });

  it('answers busy after the maximum wait and never runs the call', async () => {
    // setImmediate stays real: the in-memory transport and settle() need it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const release = await holdHeavySlot();
    try {
      const client = await freshClient();
      const answer = client.callTool(
        {
          name: 'download_attachment',
          arguments: { messageId: messageOf('a'), attachmentId: '2' },
        },
        // Longer than the gate's wait, so the client does not give up first.
        { timeout: 2 * HEAVY_WAIT_LIMIT_MS },
      );
      await settle();
      await vi.advanceTimersByTimeAsync(HEAVY_WAIT_LIMIT_MS - 1);
      await settle();
      expect(logs).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      const result = await answer;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`busy: ${BUSY_MESSAGE}`);
      expect(logs).toEqual([
        expect.objectContaining({
          tool: 'download_attachment',
          account: 'a',
          outcome: 'error',
          code: 'busy',
          error: null,
        }),
      ]);
      expect(providerCalls).toEqual([]);
    } finally {
      await release();
    }
  });

  it('takes a cancelled call out of the queue and logs it as cancelled', async () => {
    const release = await holdHeavySlot();
    try {
      const client = await freshClient();
      const controller = new AbortController();
      const answer = client.callTool(
        { name: 'get_thread', arguments: { threadId: threadOf('b') } },
        { signal: controller.signal },
      );
      await settle();
      controller.abort();
      await expect(answer).rejects.toThrow();
      await settle();
      expect(logs).toEqual([
        expect.objectContaining({
          tool: 'get_thread',
          outcome: 'error',
          code: 'cancelled',
          error: null,
        }),
      ]);
    } finally {
      await release();
    }
    // The cancelled call never ran, and the slot is free for the next one.
    await settle();
    expect(providerCalls).toEqual([]);
    const next = await (
      await freshClient()
    ).callTool({
      name: 'get_thread',
      arguments: { threadId: threadOf('b') },
    });
    expect(next.isError).toBeFalsy();
    expect(providerCalls).toEqual(['b getThread plain']);
  });
});

describe('Gmail web links (D51)', () => {
  const GMAIL = { ...account('g'), provider: 'gmail' } as Account;
  const THREAD = '1790000000000000001';
  const LINK = `https://mail.google.com/mail/u/0/#inbox/${BigInt(THREAD).toString(16)}`;

  /** A client whose endpoint has the IMAP account a and the Gmail account g. */
  async function linkClient(asked: string[]): Promise<Client> {
    const toolDeps: ToolDeps = {
      ...deps,
      providerFor: (id) => {
        const fake = fakeProvider(id === 'g' ? GMAIL : account(id));
        return {
          ...fake,
          getThread: (ref, format) => {
            asked.push(`${id} ${JSON.stringify(ref)}`);
            return fake.getThread(ref, format);
          },
        };
      },
    };
    const server = buildMcpServer(
      { accounts: [account('a'), GMAIL], scopedAccountId: undefined },
      toolDeps,
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  it('says in the id parameters that a Gmail link works', async () => {
    const tools = (await (await connect()).listTools()).tools;
    const properties = (name: string) => tools.find((t) => t.name === name)?.inputSchema.properties;
    const mentionsLinks = { description: expect.stringContaining(GMAIL_LINK_NOTE) as string };
    expect(properties('get_thread')).toMatchObject({ threadId: mentionsLinks });
    expect(properties('get_message')).toMatchObject({ messageId: mentionsLinks });
  });

  it('get_thread looks a link up in the Gmail accounts only', async () => {
    const asked: string[] = [];
    const result = await (
      await linkClient(asked)
    ).callTool({
      name: 'get_thread',
      arguments: { threadId: LINK },
    });
    expect(result.isError).toBeFalsy();
    expect(asked).toEqual([
      `g ${JSON.stringify({ kind: 'gmail', account: 'g', gmailThreadId: THREAD })}`,
    ]);
    expect(logs[0]).toMatchObject({ tool: 'get_thread', outcome: 'ok', account: null, id: null });
  });

  it('get_message sends a conversation link to get_thread', async () => {
    const asked: string[] = [];
    const result = await (
      await linkClient(asked)
    ).callTool({
      name: 'get_message',
      arguments: { messageId: LINK },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('use get_thread');
    expect(logs[0]).toMatchObject({
      tool: 'get_message',
      outcome: 'error',
      code: 'invalid_argument',
    });
    expect(asked).toEqual([]);
  });
});

describe('account descriptions (D52)', () => {
  const DESCRIBED = [{ ...account('a'), description: 'Bookings and guests' }, account('b')];

  async function describedClient(scopedAccountId?: string): Promise<Client> {
    const accounts =
      scopedAccountId === undefined ? DESCRIBED : DESCRIBED.filter((a) => a.id === scopedAccountId);
    const server = buildMcpServer({ accounts, scopedAccountId }, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  it('hands the client every account, and with several, when to ask', async () => {
    expect((await describedClient()).getInstructions()).toBe(
      [
        'Mail accounts on this endpoint:',
        '- a = a@example.org (IMAP, read): Bookings and guests',
        '- b = b@example.org (IMAP, read)',
        'Message, thread and draft ids carry their account, and reply and forward send from the account of the original message.',
        'When the user names no account and the conversation does not make clear which one they mean, ask before searching one account, drafting or sending.',
      ].join('\n'),
    );
  });

  it('names the one account of a per-account endpoint without the rule', async () => {
    expect((await describedClient('a')).getInstructions()).toBe(
      'This endpoint serves one mail account:\n- a = a@example.org (IMAP, read): Bookings and guests',
    );
  });

  it('describes every account in the account parameter and in list_accounts', async () => {
    const client = await describedClient();
    const search = (await client.listTools()).tools.find((t) => t.name === 'search');
    expect(search?.inputSchema.properties?.account).toMatchObject({
      description:
        'Account id, as list_accounts lists them: a = a@example.org (IMAP, read): Bookings and guests; b = b@example.org (IMAP, read).',
    });
    const listed = await client.callTool({ name: 'list_accounts', arguments: {} });
    expect(JSON.parse(textOf(listed)) as object).toEqual([
      {
        id: 'a',
        address: 'a@example.org',
        provider: 'imap',
        level: 'read',
        description: 'Bookings and guests',
      },
      { id: 'b', address: 'b@example.org', provider: 'imap', level: 'read', description: null },
    ]);
  });
});

describe('the account of a per-account endpoint (D53)', () => {
  // The send level registers every tool; descriptions stay out of the tool texts (D52 has them).
  const FULL: Account[] = [
    { ...account('a'), level: 'send', description: 'Bookings and guests' },
    { ...account('b'), level: 'send' },
  ];

  async function fullClient(scopedAccountId?: string): Promise<Client> {
    const accounts =
      scopedAccountId === undefined ? FULL : FULL.filter((a) => a.id === scopedAccountId);
    const server = buildMcpServer({ accounts, scopedAccountId }, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  it('is in the title and the description of every tool', async () => {
    const shared = (await (await fullClient()).listTools()).tools;
    const scoped = (await (await fullClient('a')).listTools()).tools;
    expect(scoped).toHaveLength(20);
    expect(scoped.map((t) => [t.name, t.title, t.description])).toEqual(
      shared.map((t) => [
        t.name,
        `${t.title ?? ''} (a)`,
        `Mail account: a (a@example.org). ${t.description ?? ''}`,
      ]),
    );
  });

  it('is in the title of the server, which has none on the shared endpoint', async () => {
    expect((await fullClient('a')).getServerVersion()).toEqual({
      ...SERVER_INFO,
      title: 'MailMCP a',
    });
    expect((await fullClient()).getServerVersion()).toEqual(SERVER_INFO);
  });
});
