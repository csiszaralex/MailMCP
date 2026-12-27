import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport, type CallToolResult } from '@modelcontextprotocol/client';
import { buildMcpServer, type ToolDeps, type ToolScope } from '../../src/server.js';
import type { Account } from '../../src/config/types.js';
import type { LogRecord } from '../../src/log.js';
import type { MailProvider, MessageDetail, MessageSummary } from '../../src/mail/types.js';
import type { MailWriter } from '../../src/mail/write-types.js';
import { decodeCursor, encodeMessageId, encodeThreadId } from '../../src/ids.js';
import { UNTRUSTED_NOTE } from '../../src/tools/result.js';
import { MailError } from '../../src/errors.js';
import type { AccountFilter } from '../../src/config/snapshot.js';
import { describeRule, type FilterRule } from '../../src/filter/rule.js';
import { ruleFrom } from './config-row-fixture.js';
import {
  ATTACHMENT_SIZE_NOTE,
  GMAIL_LINK_NOTE,
  PAGE_SIZE_LIMIT,
} from '../../src/tools/read-tools.js';
import { ATTACHMENT_LIMIT_BYTES, THREAD_MESSAGE_LIMIT } from '../../src/mail/imap-provider.js';
import { SERVER_INFO } from '../../src/server.js';
import { parseJsonText } from '../../src/boundary.js';
import { BUSY_MESSAGE, HEAVY_MAX_WAITING, HEAVY_WAIT_LIMIT_MS } from '../../src/tools/heavy.js';
import { accountNamed, scopeOf, testAccount } from './account-fixture.js';
import { callWhileHeld, holdHeavySlot, settle } from './heavy-fixture.js';

function account(id: string): Account {
  return accountNamed(id);
}

const ACCOUNTS = [account('a'), account('b')];

function summary(acc: Account): MessageSummary {
  return {
    id: encodeMessageId({ account: acc.key, mailbox: 'INBOX', uidValidity: '1', uid: 1 }),
    threadId: 't',
    account: acc.id,
    mailbox: 'INBOX',
    date: '2026-11-20T00:00:00.000Z',
    receivedAt: '2026-11-20T00:00:00.000Z',
    from: [{ name: 'Bob', address: 'bob@example.org' }],
    to: [],
    cc: [],
    subject: `hello from ${acc.id}`,
    flags: [],
    labels: [],
  };
}

function fakeProvider(acc: Account): MailProvider {
  const detail: MessageDetail = {
    ...summary(acc),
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
    search: () => Promise.resolve({ total: 1, messages: [summary(acc)] }),
    getMessage: () => Promise.resolve(detail),
    getThread: () => Promise.resolve({ messages: [detail], olderOmitted: 0, hiddenByFilter: 0 }),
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
  providerFor: (key) => fakeProvider(ACCOUNTS.find((a) => a.key === key) ?? account(key)),
  writerFor: noWriter,
  log: (record) => logs.push(record),
};

const clients: Client[] = [];

/** The endpoint of the one account with this id, called by the id as well; without one, /mcp with all. */
function scopeFor(accounts: Account[], id?: string): ToolScope {
  return id === undefined
    ? scopeOf(accounts)
    : scopeOf(
        accounts.filter((a) => a.id === id),
        id,
      );
}

async function connect(id?: string): Promise<Client> {
  const server = buildMcpServer(scopeFor(ACCOUNTS, id), deps);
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

  it('exposes the account parameter on /mcp but not on a single-account endpoint', async () => {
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
      {
        id: 'b',
        name: 'b',
        address: 'b@example.org',
        provider: 'imap',
        level: 'read',
        description: null,
        filter: null,
      },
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
            : Promise.resolve({ total: 1, messages: [summary(account(id))] }),
      }),
      writerFor: noWriter,
      log: (record) => logs.push(record),
    });
    const callSearch = async (toolDeps: ToolDeps) => {
      const server = buildMcpServer(scopeOf(ACCOUNTS), toolDeps);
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
    const server = buildMcpServer(scopeOf(ACCOUNTS), failingDeps);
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

describe('account key and AI id (D54)', () => {
  const messageOf = (key: string): string =>
    encodeMessageId({ account: key, mailbox: 'INBOX', uidValidity: '1', uid: 1 });

  const OFFICE = testAccount({ key: 'k1', id: 'office', name: 'office' });

  interface EndpointOptions {
    /** Collects the key of every provider asked for. */
    asked?: string[];
    /** The endpoint's name; without one it is the built-in /mcp. */
    name?: string;
    /** Replaces methods of the fake providers. */
    methods?: Partial<MailProvider>;
  }

  /** A client of an endpoint with `accounts`. */
  async function clientOf(accounts: Account[], options: EndpointOptions = {}): Promise<Client> {
    const toolDeps: ToolDeps = {
      ...deps,
      providerFor: (key) => {
        options.asked?.push(key);
        const found = accounts.find((a) => a.key === key);
        if (found === undefined) throw new Error(`no account with key ${key}`);
        return { ...fakeProvider(found), ...options.methods };
      },
    };
    const server = buildMcpServer(scopeOf(accounts, options.name), toolDeps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  const readAccount = async (client: Client, messageId: string): Promise<string> => {
    const result = await client.callTool({ name: 'get_message', arguments: { messageId } });
    return (JSON.parse(textOf(result)) as MessageDetail).account;
  };

  it('still reads a message id issued before a rename', async () => {
    const before = await clientOf([testAccount({ key: 'k1', id: 'old' })]);
    const found = await before.callTool({ name: 'search', arguments: {} });
    const [message] = (JSON.parse(textOf(found)) as { messages: MessageSummary[] }).messages;
    expect(message?.account).toBe('old');

    const after = await clientOf([testAccount({ key: 'k1', id: 'new' })]);
    expect(await readAccount(after, message?.id ?? '')).toBe('new');
  });

  it('never sends an id to another account that took over the old AI id', async () => {
    const asked: string[] = [];
    const client = await clientOf(
      [testAccount({ key: 'k2', id: 'old' }), testAccount({ key: 'k1', id: 'new' })],
      { asked },
    );
    expect(await readAccount(client, messageOf('k1'))).toBe('new');
    expect(asked).toEqual(['k1']);
  });

  it('does not take an AI id in a message id for a key', async () => {
    const asked: string[] = [];
    const client = await clientOf([OFFICE], { asked });
    const result = await client.callTool({
      name: 'get_message',
      arguments: { messageId: messageOf('office') },
    });
    expect(textOf(result)).toMatch(/^unknown_account: /);
    expect(asked).toEqual([]);
  });

  it('does not show the key when an id belongs to an account outside the endpoint', async () => {
    const client = await clientOf([OFFICE]);
    const result = await client.callTool({
      name: 'get_message',
      arguments: { messageId: messageOf('k9') },
    });
    expect(textOf(result)).toBe(
      'unknown_account: This id belongs to an account that is not available on this endpoint.',
    );
    expect(textOf(result)).not.toContain('k9');
  });

  it('takes the AI id as the account parameter and logs the key', async () => {
    const asked: string[] = [];
    const client = await clientOf([OFFICE], { asked });
    for (const name of ['search', 'list_labels', 'list_drafts']) {
      const result = await client.callTool({ name, arguments: { account: 'office' } });
      expect(result.isError, name).toBeFalsy();
    }
    expect(asked).toEqual(['k1', 'k1', 'k1']);
    expect(logs.map((l) => l.account)).toEqual(['k1', 'k1', 'k1']);
  });

  it('logs the key on a single-account endpoint', async () => {
    const client = await clientOf([OFFICE], { name: 'Front Desk' });
    await client.callTool({ name: 'list_labels', arguments: {} });
    expect(logs[0]).toMatchObject({ tool: 'list_labels', account: 'k1', outcome: 'ok' });
  });

  it('shows the AI id and never the key in list_accounts, instructions and tool texts', async () => {
    for (const options of [{}, { name: 'Front Desk' }]) {
      const client = await clientOf([OFFICE], options);
      const listed = textOf(await client.callTool({ name: 'list_accounts', arguments: {} }));
      expect(JSON.parse(listed)).toMatchObject([{ id: 'office' }]);
      expect(client.getInstructions()).toContain('- office = a@example.org');
      const tools = JSON.stringify((await client.listTools()).tools);
      expect(tools).toContain('office');
      for (const text of [listed, client.getInstructions(), tools])
        expect(text).not.toContain('k1');
    }
  });

  it('keeps the list_drafts page token by key', async () => {
    const offsets: number[] = [];
    const listDrafts: MailProvider['listDrafts'] = (offset) => {
      offsets.push(offset);
      return Promise.resolve({ total: 2, messages: [summary(OFFICE)] });
    };
    const nextToken = async (acc: Account, args: { pageToken?: string }) => {
      const client = await clientOf([acc], { methods: { listDrafts } });
      const result = await client.callTool({
        name: 'list_drafts',
        arguments: { account: acc.id, ...args },
      });
      return (JSON.parse(textOf(result)) as { nextPageToken: string | null }).nextPageToken;
    };
    const pageToken = (await nextToken(OFFICE, {})) ?? '';
    expect(decodeCursor(pageToken)).toEqual({ k1: 1 });
    expect(await nextToken({ ...OFFICE, id: 'desk' }, { pageToken })).toBeNull();
    expect(offsets).toEqual([0, 1]);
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
    const server = buildMcpServer(scopeOf(ACCOUNTS), toolDeps);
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
  const GMAIL: Account = { ...account('g'), key: 'kg', provider: 'gmail' };
  const THREAD = '1790000000000000001';
  const LINK = `https://mail.google.com/mail/u/0/#inbox/${BigInt(THREAD).toString(16)}`;
  const MESSAGE = '1790000000000000002';
  /** The token is "msg-f:" and MESSAGE, as Gmail encodes them (see gmail-web.ts). */
  const MESSAGE_LINK =
    'https://mail.google.com/mail/u/0/#inbox/CXKnWZngLGgsFmLmBgrrrqpsKqZXzwQxfWSsWpL';

  const OTHER_GMAIL: Account = { ...account('h'), key: 'kh', provider: 'gmail' };
  const IMAP: Account = { ...account('i'), key: 'ki' };

  /** A client whose endpoint has these accounts; only g has the message a link names. */
  async function linkClient(
    asked: string[],
    accounts: Account[] = [account('a'), GMAIL],
  ): Promise<Client> {
    const toolDeps: ToolDeps = {
      ...deps,
      providerFor: (key) => {
        const fake = fakeProvider(accounts.find((a) => a.key === key) ?? account(key));
        return {
          ...fake,
          findGmailMessage: (gmailMessageId) => {
            asked.push(`${key} ${gmailMessageId}`);
            const ref = { account: key, mailbox: 'All', uidValidity: '1', uid: 1 };
            return Promise.resolve(key === GMAIL.key ? { ref, gmailThreadId: THREAD } : null);
          },
          getThread: (ref, format) => {
            asked.push(`${key} ${JSON.stringify(ref)}`);
            return fake.getThread(ref, format);
          },
        };
      },
    };
    const server = buildMcpServer(scopeOf(accounts), toolDeps);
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
      `kg ${JSON.stringify({ kind: 'gmail', account: 'kg', gmailThreadId: THREAD })}`,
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

  /** MESSAGE_LINK in each tool that takes a Gmail link. */
  const LINK_CALLS = [
    ['get_message', { messageId: MESSAGE_LINK }],
    ['get_thread', { threadId: MESSAGE_LINK }],
  ] as const;

  it.each(LINK_CALLS)('%s looks a link up only in the given account', async (name, args) => {
    const asked: string[] = [];
    const client = await linkClient(asked, [IMAP, OTHER_GMAIL, GMAIL]);
    const found = await client.callTool({ name, arguments: { ...args, account: 'g' } });
    expect(found.isError).toBeFalsy();
    expect(JSON.stringify(found.content)).toContain('hello from g');
    expect(asked.filter((entry) => !entry.startsWith('kg '))).toEqual([]);

    asked.length = 0;
    const missed = await client.callTool({ name, arguments: { ...args, account: 'h' } });
    const what = name === 'get_message' ? 'message' : 'conversation';
    expect(textOf(missed)).toBe(
      `not_found: Account h (h@example.org) does not have this ${what}. The link may come from another account.`,
    );
    expect(asked).toEqual([`kh ${MESSAGE}`]);
  });

  it.each(LINK_CALLS)(
    '%s refuses a link with an account that is not Gmail or unknown',
    async (name, args) => {
      const asked: string[] = [];
      const client = await linkClient(asked, [IMAP, GMAIL]);
      const imap = await client.callTool({ name, arguments: { ...args, account: 'i' } });
      expect(textOf(imap)).toBe(
        'invalid_argument: Account "i" is not a Gmail account, so a Gmail link cannot be looked up in it.',
      );
      const unknown = await client.callTool({ name, arguments: { ...args, account: 'ki' } });
      expect(textOf(unknown)).toBe(
        'unknown_account: Account "ki" is not available on this endpoint.',
      );
      expect(asked).toEqual([]);
    },
  );
});

describe('account descriptions (D52)', () => {
  const DESCRIBED = [
    { ...account('a'), name: 'Front desk', description: 'Bookings and guests' },
    account('b'),
  ];

  async function describedClient(id?: string): Promise<Client> {
    const server = buildMcpServer(scopeFor(DESCRIBED, id), deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  it('hands the client every account, with its name if that differs from the id, and with several, when to ask', async () => {
    expect((await describedClient()).getInstructions()).toBe(
      [
        'Mail accounts on this endpoint:',
        '- a = Front desk, a@example.org (IMAP, read): Bookings and guests',
        '- b = b@example.org (IMAP, read)',
        'Message, thread and draft ids carry their account, and reply and forward send from the account of the original message.',
        'When the user names no account and the conversation does not make clear which one they mean, ask before searching one account, drafting or sending.',
      ].join('\n'),
    );
  });

  it('names the one account of a single-account endpoint without the rule', async () => {
    expect((await describedClient('a')).getInstructions()).toBe(
      'This endpoint serves one mail account:\n- a = Front desk, a@example.org (IMAP, read): Bookings and guests',
    );
  });

  it('lists the ids in the account parameter and describes the accounts in list_accounts', async () => {
    const client = await describedClient();
    const search = (await client.listTools()).tools.find((t) => t.name === 'search');
    expect(search?.inputSchema.properties?.account).toMatchObject({
      enum: ['a', 'b'],
      description: 'Account id, as list_accounts lists them.',
    });
    const listed = await client.callTool({ name: 'list_accounts', arguments: {} });
    expect(JSON.parse(textOf(listed)) as object).toEqual([
      {
        id: 'a',
        name: 'Front desk',
        address: 'a@example.org',
        provider: 'imap',
        level: 'read',
        description: 'Bookings and guests',
        filter: null,
      },
      {
        id: 'b',
        name: 'b',
        address: 'b@example.org',
        provider: 'imap',
        level: 'read',
        description: null,
        filter: null,
      },
    ]);
  });
});

describe('the account of a single-account endpoint (D53)', () => {
  // The send level registers every tool; account descriptions stay out of the tool texts (D75).
  const FULL: Account[] = [
    { ...account('a'), level: 'send', description: 'Bookings and guests' },
    { ...account('b'), level: 'send' },
  ];

  async function fullClient(id?: string): Promise<Client> {
    const server = buildMcpServer(scopeFor(FULL, id), deps);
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

describe('the accounts of an endpoint (D63)', () => {
  const OFFICE = testAccount({ key: 'k1', id: 'office', name: 'Office', level: 'send' });
  const BAR = testAccount({ key: 'k2', id: 'bar', name: 'Bar', level: 'send' });

  /** Every provider and writer asked for, and every mail sent. */
  const reached: string[] = [];

  afterEach(() => {
    reached.length = 0;
  });

  const toolDeps: ToolDeps = {
    ...deps,
    providerFor: (key) => {
      reached.push(`provider ${key}`);
      return fakeProvider(testAccount({ key }));
    },
    writerFor: (key) => {
      reached.push(`writer ${key}`);
      const moved = () => Promise.resolve({ messageIds: [], warnings: [] });
      const sent = () => {
        reached.push(`sent ${key}`);
        return Promise.resolve({
          messageIdHeader: '<m@example.org>',
          to: [],
          cc: [],
          bcc: [],
          sentCopyId: null,
          warnings: [],
        });
      };
      const writer: Partial<MailWriter> = {
        account: testAccount({ key }),
        createDraft: () => Promise.resolve({ draftId: 'd', threadId: 't', warnings: [] }),
        updateDraft: () => Promise.resolve({ draftId: 'd', threadId: 't', warnings: [] }),
        deleteDraft: moved,
        manageLabel: () => Promise.resolve(),
        updateLabels: moved,
        trash: moved,
        untrash: moved,
        markSpam: moved,
        unmarkSpam: moved,
        send: sent,
        sendDraft: sent,
        reply: sent,
        forward: sent,
      };
      return writer as MailWriter;
    },
  };

  async function clientOf(scope: ToolScope): Promise<Client> {
    const server = buildMcpServer(scope, toolDeps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  /** The tools that take an account, with otherwise valid arguments. */
  const TOOLS: [string, Record<string, string | string[]>][] = [
    ['search', { query: 'hello' }],
    ['list_labels', {}],
    ['list_drafts', {}],
    ['create_draft', { to: ['bob@example.org'] }],
    ['manage_label', { action: 'create', name: 'Work' }],
    ['send', { to: ['bob@example.org'] }],
  ];

  /** A message id of the account with this key. */
  const idOf = (key: string): string =>
    encodeMessageId({ account: key, mailbox: 'INBOX', uidValidity: '1', uid: 1 });
  const threadOf = (key: string): string =>
    encodeThreadId({ kind: 'gmail', account: key, gmailThreadId: '1790000000000000001' });

  /** The tools that work from an id and do not list an account, with valid arguments for a key. */
  const ID_TOOLS: [string, (key: string) => Record<string, string | string[]>][] = [
    ['get_message', (key) => ({ messageId: idOf(key) })],
    ['get_thread', (key) => ({ threadId: threadOf(key) })],
    ['download_attachment', (key) => ({ messageId: idOf(key), attachmentId: '2' })],
    ['get_draft', (key) => ({ draftId: idOf(key) })],
    ['update_draft', (key) => ({ draftId: idOf(key), subject: 'New' })],
    ['delete_draft', (key) => ({ draftId: idOf(key) })],
    ['update_labels', (key) => ({ messageId: idOf(key), add: ['STARRED'] })],
    ['trash', (key) => ({ messageId: idOf(key) })],
    ['untrash', (key) => ({ messageId: idOf(key) })],
    ['mark_spam', (key) => ({ messageId: idOf(key) })],
    ['unmark_spam', (key) => ({ threadId: threadOf(key) })],
    ['reply', (key) => ({ messageId: idOf(key), body: 'Thanks' })],
    ['forward', (key) => ({ messageId: idOf(key), to: ['bob@example.org'] })],
  ];
  /** send with a draft works from an id too, though most endpoints list its account parameter. */
  const ID_CALLS: typeof ID_TOOLS = [...ID_TOOLS, ['send', (key) => ({ draftId: idOf(key) })]];

  const accountParams = async (client: Client): Promise<Record<string, object>> =>
    Object.fromEntries(
      (await client.listTools()).tools.flatMap((t) => {
        const param = t.inputSchema.properties?.account;
        return typeof param === 'object' && param !== null ? [[t.name, param]] : [];
      }),
    );

  it('TOOLS has every tool that takes an account', async () => {
    const listed = Object.keys(await accountParams(await clientOf(scopeOf([OFFICE, BAR]))));
    expect(listed.sort()).toEqual(TOOLS.map(([name]) => name).sort());
  });

  it.each(TOOLS)(
    '%s on a single-account endpoint refuses a foreign account',
    async (name, args) => {
      const client = await clientOf(scopeOf([OFFICE], 'Front Desk'));
      // An id of another account, the internal key of this one, and an empty id.
      for (const foreign of ['bar', 'k1', '']) {
        const result = await client.callTool({ name, arguments: { ...args, account: foreign } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(
          `unknown_account: Account "${foreign}" is not available on this endpoint.`,
        );
      }
      expect(reached).toEqual([]);
      expect(logs.map((l) => [l.tool, l.account, l.code])).toEqual(
        Array(3).fill([name, null, 'unknown_account']),
      );
    },
  );

  it.each(TOOLS)(
    '%s on a single-account endpoint accepts its own id or none',
    async (name, args) => {
      const client = await clientOf(scopeOf([OFFICE], 'Front Desk'));
      for (const own of [{ account: 'office' }, {}]) {
        const result = await client.callTool({ name, arguments: { ...args, ...own } });
        expect(result.isError).toBeFalsy();
      }
      expect(new Set(reached.map((entry) => entry.split(' ')[1]))).toEqual(new Set(['k1']));
      expect(logs.map((l) => l.account)).toEqual(['k1', 'k1']);
    },
  );

  /** /mcp and a named endpoint, each with one account and with two. */
  const SCOPES = [undefined, 'Front Desk'].flatMap((endpoint) => [
    scopeOf([OFFICE], endpoint),
    scopeOf([OFFICE, BAR], endpoint),
  ]);

  it('ID_TOOLS has every other tool but list_accounts', async () => {
    const all = (await (await clientOf(scopeOf([OFFICE, BAR]))).listTools()).tools;
    const known = [...TOOLS, ...ID_TOOLS].map(([name]) => name);
    expect(all.map((t) => t.name).sort()).toEqual([...known, 'list_accounts'].sort());
  });

  it.each(ID_TOOLS)('%s refuses an account the endpoint does not have', async (name, argsFor) => {
    for (const scope of SCOPES) {
      const client = await clientOf(scope);
      // An unknown id, the internal key, and an empty id.
      for (const foreign of ['ghost', 'k1', '']) {
        const args = { ...argsFor('k1'), account: foreign };
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(
          `unknown_account: Account "${foreign}" is not available on this endpoint.`,
        );
      }
    }
    expect(reached).toEqual([]);
  });

  it.each(ID_CALLS)('%s refuses an id of another account than the given', async (name, argsFor) => {
    for (const endpoint of [undefined, 'Front Desk']) {
      const client = await clientOf(scopeOf([OFFICE, BAR], endpoint));
      const args = { ...argsFor('k1'), account: 'bar' };
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe('invalid_argument: This id does not belong to account "bar".');
    }
    expect(reached).toEqual([]);
  });

  it.each(ID_CALLS)('%s accepts the account of the id, or none', async (name, argsFor) => {
    for (const scope of SCOPES) {
      const client = await clientOf(scope);
      for (const own of [{ account: 'office' }, {}]) {
        reached.length = 0;
        const result = await client.callTool({ name, arguments: { ...argsFor('k1'), ...own } });
        expect(result.isError).toBeFalsy();
        expect(new Set(reached.map((entry) => entry.split(' ')[1]))).toEqual(new Set(['k1']));
      }
    }
  });

  it.each(ID_CALLS)(
    '%s does not show the key of an account outside the endpoint',
    async (name, argsFor) => {
      const client = await clientOf(scopeOf([OFFICE], 'Front Desk'));
      for (const own of [{ account: 'office' }, {}]) {
        const result = await client.callTool({ name, arguments: { ...argsFor('k2'), ...own } });
        expect(textOf(result)).toBe(
          'unknown_account: This id belongs to an account that is not available on this endpoint.',
        );
      }
      expect(reached).toEqual([]);
    },
  );

  it('send with a stale account never leaves from the remaining account', async () => {
    const mail = { name: 'send', arguments: { to: ['bob@example.org'], account: 'bar' } };
    const before = await clientOf(scopeOf([OFFICE, BAR], 'Front Desk'));
    expect((await before.callTool(mail)).isError).toBeFalsy();
    expect(reached).toEqual(['writer k2', 'sent k2']);
    reached.length = 0;

    // The owner took bar off the endpoint; the client still has the old tool list.
    const after = await clientOf(scopeOf([OFFICE], 'Front Desk'));
    expect(textOf(await after.callTool(mail))).toMatch(/^unknown_account: /);
    const draftId = encodeMessageId({
      account: 'k1',
      mailbox: 'Drafts',
      uidValidity: '1',
      uid: 1,
    });
    const draft = await after.callTool({ name: 'send', arguments: { draftId, account: 'bar' } });
    expect(textOf(draft)).toMatch(/^unknown_account: /);
    expect(reached).toEqual([]);
  });

  it('refuses an account that is not a string before the handler', async () => {
    const client = await clientOf(scopeOf([OFFICE], 'Front Desk'));
    const result = await client.callTool({
      name: 'send',
      arguments: { to: ['bob@example.org'], account: ['bar'] },
    });
    expect(result.isError).toBe(true);
    expect(reached).toEqual([]);
  });

  it('takes the account parameter on /mcp with one account', async () => {
    const client = await clientOf(scopeOf([OFFICE]));
    const params = await accountParams(client);
    expect(Object.keys(params).sort()).toEqual(TOOLS.map(([name]) => name).sort());
    for (const param of Object.values(params)) expect(param).toMatchObject({ enum: ['office'] });
    const search = (await client.listTools()).tools.find((t) => t.name === 'search');
    expect(search?.title).toBe('Search mail');
    expect(client.getServerVersion()).toEqual(SERVER_INFO);
    const unnamed = await client.callTool({
      name: 'send',
      arguments: { to: ['bob@example.org'] },
    });
    expect(textOf(unnamed)).toBe('invalid_argument: The account parameter is required.');
    expect(reached).toEqual([]);
  });

  it('takes the account parameter on an endpoint with two accounts, titled by its name', async () => {
    const client = await clientOf(scopeOf([OFFICE, BAR], 'Office'));
    for (const param of Object.values(await accountParams(client))) {
      expect(param).toMatchObject({ enum: ['office', 'bar'] });
    }
    const search = (await client.listTools()).tools.find((t) => t.name === 'search');
    expect(search?.title).toBe('Search mail');
    expect(client.getServerVersion()).toEqual({ ...SERVER_INFO, title: 'MailMCP Office' });
  });

  it('is titled by its name with one account too, while the tools name the account', async () => {
    const client = await clientOf(scopeOf([OFFICE], 'Front Desk'));
    expect(client.getServerVersion()).toEqual({ ...SERVER_INFO, title: 'MailMCP Front Desk' });
    const search = (await client.listTools()).tools.find((t) => t.name === 'search');
    expect(search?.title).toBe('Search mail (office)');
  });

  it('offers only list_accounts, empty, without accounts, and says so', async () => {
    for (const scope of [scopeOf([], 'Office'), scopeOf([])]) {
      const client = await clientOf(scope);
      const tools = (await client.listTools()).tools;
      expect(tools.map((t) => [t.name, t.title])).toEqual([
        ['list_accounts', 'List mail accounts'],
      ]);
      const result = await client.callTool({ name: 'list_accounts', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(textOf(result))).toEqual([]);
      expect(client.getInstructions()).toBe(
        'No mail account is available on this endpoint. The owner can give it access in the MailMCP admin interface.',
      );
    }
  });
});

describe('what the model is told about a filter (D111-D113)', () => {
  const OFFICE = testAccount({ key: 'k1', id: 'office', address: 'office@example.org' });
  const BAR = testAccount({ key: 'k2', id: 'bar', address: 'bar@example.org' });
  const NONE: AccountFilter = { kind: 'none' };
  const BROKEN: AccountFilter = { kind: 'broken' };
  const rules = (...list: FilterRule[]): AccountFilter => ({ kind: 'rules', rules: list });
  /** A rule that shows only the mail whose subject contains `value`. */
  const subject = (value: string): FilterRule => ({
    show: { op: 'and', items: [{ field: 'subject', rel: 'has', value }] },
    hide: { op: 'or', items: [] },
  });
  const SENDER = 'Only this mail is visible: sender is bob@example.com.';
  const BROKEN_TEXT = "The owner's filter is broken, so no mail of this account can be read.";
  const LINE = '  Only part of this mailbox is visible here. ';
  const CLOSING =
    'Mail hidden by a filter exists but cannot be read here: say so instead of claiming that it does not exist.';

  interface Options {
    accounts?: Account[];
    name?: string;
    methods?: Partial<MailProvider>;
  }

  /** A client of an endpoint of OFFICE and BAR with these filters, by account key. */
  async function clientOf(
    filters: Record<string, AccountFilter>,
    options: Options = {},
  ): Promise<Client> {
    const accounts = options.accounts ?? [OFFICE, BAR];
    const server = buildMcpServer(
      scopeOf(accounts, options.name, new Map(Object.entries(filters))),
      {
        ...deps,
        providerFor: (key) => ({
          ...fakeProvider(testAccount({ ...accounts.find((a) => a.key === key) })),
          ...options.methods,
        }),
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  const answer = async (client: Client, name: string, args: object = {}): Promise<object> => {
    const result = await client.callTool({ name, arguments: { ...args } });
    return JSON.parse(textOf(result)) as object;
  };

  const filtersListed = async (client: Client): Promise<(string | null)[]> =>
    ((await answer(client, 'list_accounts')) as { filter: string | null }[]).map((a) => a.filter);

  const linesOf = (client: Client): string[] => (client.getInstructions() ?? '').split('\n');

  it('adds nothing to the instructions and gives null without a filter', async () => {
    const client = await clientOf({ k1: NONE, k2: NONE });
    expect(client.getInstructions()).not.toContain('filter');
    expect(client.getInstructions()).not.toContain('visible');
    expect(await filtersListed(client)).toEqual([null, null]);
  });

  it('describes the rule under its account and ends with what to say about hidden mail', async () => {
    const client = await clientOf({ k1: NONE, k2: rules(ruleFrom('bob')) });
    expect(linesOf(client)).toEqual([
      'Mail accounts on this endpoint:',
      '- office = a, office@example.org (IMAP, read)',
      '- bar = a, bar@example.org (IMAP, read)',
      `${LINE}${SENDER}`,
      'Message, thread and draft ids carry their account, and reply and forward send from the account of the original message.',
      'When the user names no account and the conversation does not make clear which one they mean, ask before searching one account, drafting or sending.',
      CLOSING,
    ]);
    expect(await filtersListed(client)).toEqual([null, SENDER]);
  });

  it('gives the sentences of two rules and says that both count', async () => {
    const client = await clientOf(
      { k1: rules(ruleFrom('bob'), subject('invoice')) },
      { accounts: [OFFICE], name: 'Office' },
    );
    const both = `Two filters apply, and a message has to pass both. ${SENDER} Only this mail is visible: subject contains "invoice".`;
    expect(linesOf(client)).toEqual([
      'This endpoint serves one mail account:',
      '- office = a, office@example.org (IMAP, read)',
      `${LINE}${both}`,
      CLOSING,
    ]);
    expect(await filtersListed(client)).toEqual([both]);
  });

  it.each([
    ['a broken filter', { k1: BROKEN, k2: NONE }],
    ['an account without an entry, which is a bug', { k2: NONE }],
  ] as [string, Record<string, AccountFilter>][])(
    'says that nothing can be read: %s',
    async (_, filters) => {
      const client = await clientOf(filters);
      expect(linesOf(client)).toContain(`  ${BROKEN_TEXT}`);
      expect(linesOf(client).at(-1)).toBe(CLOSING);
      expect(await filtersListed(client)).toEqual([BROKEN_TEXT, null]);
    },
  );

  it('cuts a long rule in the instructions at 500 characters and lists it in full', async () => {
    const long = rules(subject('x'.repeat(500)));
    const full = describeRule(subject('x'.repeat(500)));
    const client = await clientOf({ k1: long, k2: NONE });
    expect(linesOf(client)).toContain(`${LINE}${full.slice(0, 500)} (full text in list_accounts)`);
    expect(await filtersListed(client)).toEqual([full, null]);
  });

  it('keeps a sentence of exactly 500 characters whole', async () => {
    const overhead = describeRule(subject('x')).length - 1;
    const rule = subject('x'.repeat(500 - overhead));
    const client = await clientOf({ k1: rules(rule), k2: NONE });
    expect(describeRule(rule)).toHaveLength(500);
    expect(linesOf(client)).toContain(`${LINE}${describeRule(rule)}`);
  });

  it('does not cut a character of two code units in half', async () => {
    // The pair takes the places 499 and 500 of the sentence.
    const before = describeRule(subject('x')).indexOf('x');
    const value = `${'x'.repeat(499 - before)}\u{1F600}tail`;
    const full = describeRule(subject(value));
    const client = await clientOf({ k1: rules(subject(value)), k2: NONE });
    expect(linesOf(client)).toContain(`${LINE}${full.slice(0, 499)} (full text in list_accounts)`);
  });

  it('keeps a rule with line breaks in its values on one line', async () => {
    const client = await clientOf({
      k1: rules(subject('one\r\ntwo\u2028three\u0085four')),
      k2: NONE,
    });
    expect(client.getInstructions()).toContain(
      `${LINE}Only this mail is visible: subject contains "one two three four".\n`,
    );
    expect(client.getInstructions()).not.toMatch(/[\r\u2028\u0085]/);
  });

  it.each([
    ['search', 'messages', { query: 'hello' }],
    ['list_drafts', 'drafts', { account: 'bar' }],
  ])('%s names the asked accounts that have a filter', async (tool, _, args) => {
    const unfiltered = await clientOf({ k1: NONE, k2: NONE });
    expect(await answer(unfiltered, tool, args)).toMatchObject({ filteredAccounts: [] });
    const filtered = await clientOf({ k1: NONE, k2: rules(ruleFrom('bob')) });
    expect(await answer(filtered, tool, args)).toMatchObject({ filteredAccounts: ['bar'] });
    const broken = await clientOf({ k1: NONE, k2: BROKEN });
    expect(await answer(broken, tool, args)).toMatchObject({ filteredAccounts: ['bar'] });
  });

  it('names only the account a call asks', async () => {
    const client = await clientOf({ k1: NONE, k2: rules(ruleFrom('bob')) });
    expect(await answer(client, 'search', { account: 'office' })).toMatchObject({
      filteredAccounts: [],
    });
    expect(await answer(client, 'list_drafts', { account: 'office' })).toMatchObject({
      filteredAccounts: [],
    });
  });

  it('names a filtered account whether or not the query matched anything', async () => {
    const filters = { k1: rules(ruleFrom('bob')), k2: NONE };
    const empty = () => Promise.resolve({ total: 0, messages: [] });
    const nothing = await clientOf(filters, { methods: { search: empty, listDrafts: empty } });
    expect(await answer(nothing, 'search')).toEqual({
      messages: [],
      nextPageToken: null,
      errors: [],
      filteredAccounts: ['office'],
    });
    expect(await answer(nothing, 'list_drafts', { account: 'office' })).toEqual({
      drafts: [],
      nextPageToken: null,
      filteredAccounts: ['office'],
    });
  });

  it('names the filtered accounts also when every account fails', async () => {
    const client = await clientOf(
      { k1: BROKEN, k2: NONE },
      { methods: { search: () => Promise.reject(new MailError('filter_broken', 'Broken.')) } },
    );
    const result = await client.callTool({ name: 'search', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toMatchObject({ filteredAccounts: ['office'] });
  });

  it('get_thread passes on how many messages the filter hides', async () => {
    const client = await clientOf(
      { k1: rules(ruleFrom('bob')), k2: NONE },
      {
        methods: {
          getThread: () => Promise.resolve({ messages: [], olderOmitted: 0, hiddenByFilter: 3 }),
        },
      },
    );
    const threadId = encodeThreadId({
      kind: 'gmail',
      account: 'k1',
      gmailThreadId: '1790000000000000001',
    });
    expect(await answer(client, 'get_thread', { threadId })).toMatchObject({ hiddenByFilter: 3 });
  });
});
