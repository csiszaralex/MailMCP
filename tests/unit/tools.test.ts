import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport, type CallToolResult } from '@modelcontextprotocol/client';
import { buildMcpServer, type ToolDeps } from '../../src/server.js';
import type { Account } from '../../src/config/types.js';
import type { LogRecord } from '../../src/log.js';
import type { MailProvider, MessageDetail, MessageSummary } from '../../src/mail/types.js';
import { encodeMessageId, encodeThreadId } from '../../src/ids.js';
import { UNTRUSTED_NOTE } from '../../src/tools/result.js';
import { MailError } from '../../src/errors.js';
import { ATTACHMENT_SIZE_NOTE, PAGE_SIZE_LIMIT } from '../../src/tools/read-tools.js';
import { ATTACHMENT_LIMIT_BYTES, THREAD_MESSAGE_LIMIT } from '../../src/mail/imap-provider.js';
import { SERVER_INFO } from '../../src/server.js';
import { parseJsonText } from '../../src/boundary.js';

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
      { id: 'b', address: 'b@example.org', provider: 'imap', level: 'read' },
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

  it('downloads one attachment at a time across accounts and server instances', async () => {
    const log: string[] = [];
    const finishers = new Map<string, () => void>();
    const slowDeps: ToolDeps = {
      ...deps,
      providerFor: (id) => ({
        ...fakeProvider(account(id)),
        downloadAttachment: async () => {
          log.push(`start ${id}`);
          await new Promise<void>((resolve) => finishers.set(id, resolve));
          log.push(`end ${id}`);
          return { filename: `${id}.pdf`, mimeType: 'application/pdf', data: Buffer.from(id) };
        },
      }),
    };
    // buildMcpServer runs per HTTP request, so each call gets its own server here too.
    const call = async (acc: string): Promise<CallToolResult> => {
      const server = buildMcpServer({ accounts: ACCOUNTS, scopedAccountId: undefined }, slowDeps);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'test', version: '0.0.0' });
      await client.connect(clientTransport);
      clients.push(client);
      const messageId = encodeMessageId({
        account: acc,
        mailbox: 'INBOX',
        uidValidity: '1',
        uid: 1,
      });
      return client.callTool({
        name: 'download_attachment',
        arguments: { messageId, attachmentId: '2' },
      });
    };
    const waitFor = async (id: string): Promise<void> => {
      while (!finishers.has(id)) await new Promise((resolve) => setImmediate(resolve));
    };

    const first = call('a');
    await waitFor('a');
    const second = call('b');
    // b's request reaches the tool while a's download still runs, and has to wait.
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(log).toEqual(['start a']);
    finishers.get('a')?.();
    await first;
    await waitFor('b');
    expect(log).toEqual(['start a', 'end a', 'start b']);
    finishers.get('b')?.();
    await second;
  });
});
