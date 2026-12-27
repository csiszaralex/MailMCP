import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import {
  createMcpHandler,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { buildSnapshot, type Snapshot } from '../../src/config/snapshot.js';
import { McpEndpoints } from '../../src/http/mcp-endpoints.js';
import type { MailProvider } from '../../src/mail/types.js';
import type { ToolDeps } from '../../src/server.js';
import type { EndpointRow } from '../../src/store/config-store.js';
import { accountRow, endpointRow, ruleFrom, storedRule } from './config-row-fixture.js';

// Real handlers; the wrapper only lets a test see which ones were made and what they were told.
vi.mock(import('@modelcontextprotocol/server'), async (importOriginal) => {
  const sdk = await importOriginal();
  return { ...sdk, createMcpHandler: vi.fn(sdk.createMcpHandler) };
});

const PUBLIC_URL = new URL('https://mail.example.com');
const A = 'https://mail.example.com/mcp/a';
const X = endpointRow('a', { a: 'read' });
/** Another endpoint at the URL of X. */
const Y: EndpointRow = { ...X, key: 'key-other', name: 'Other' };

const snapshotOf = (...endpoints: EndpointRow[]): Snapshot =>
  buildSnapshot([accountRow('a'), accountRow('b')], endpoints, PUBLIC_URL);

/** A promise the test settles. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** A token is the resource it is for, except 'bad'. */
const infoFor = (token: string): AuthInfo => ({
  token,
  clientId: 'client',
  scopes: [],
  expiresAt: Date.now() / 1000 + 3600,
  resource: new URL(token),
});

interface Setup {
  endpoints: McpEndpoints;
  /** Makes `next` the current snapshot and tells the endpoints. */
  change: (next: Snapshot) => void;
  verify: ReturnType<typeof vi.fn<OAuthTokenVerifier['verifyAccessToken']>>;
  depsFor: ReturnType<typeof vi.fn<(snapshot: Snapshot) => ToolDeps>>;
  /** What list_labels waits for. */
  labels: ReturnType<typeof deferred<[]>>;
  /** The snapshot of every list_labels call that has started. */
  calls: Snapshot[];
  /** Settles when list_labels runs. */
  called: ReturnType<typeof deferred<Snapshot>>;
}

function setup(first: Snapshot): Setup {
  let current = first;
  const labels = deferred<[]>();
  const called = deferred<Snapshot>();
  const calls: Snapshot[] = [];
  const verify = vi.fn<OAuthTokenVerifier['verifyAccessToken']>((token) =>
    token === 'bad' ? Promise.reject(new Error('bad token')) : Promise.resolve(infoFor(token)),
  );
  const depsFor = vi.fn((snapshot: Snapshot): ToolDeps => {
    const provider: Partial<MailProvider> = {
      listLabels: () => {
        calls.push(snapshot);
        called.resolve(snapshot);
        return labels.promise;
      },
    };
    return {
      providerFor: () => provider as MailProvider,
      writerFor: () => {
        throw new Error('no write tool runs here');
      },
      log: () => undefined,
    };
  });
  const endpoints = new McpEndpoints({
    current: () => current,
    depsFor,
    verifier: { verifyAccessToken: verify },
  });
  return {
    endpoints,
    change: (next) => {
      current = next;
      endpoints.snapshotChanged();
    },
    verify,
    depsFor,
    labels,
    calls,
    called,
  };
}

/** A request of the 2026-07-28 protocol, the kind that close() aborts. */
function modern(
  method: string,
  params: { name?: string; arguments?: object; notifications?: object } = {},
  token = A,
): Request {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2026-07-28',
    'mcp-method': method,
  });
  if (params.name !== undefined) headers.set('mcp-name', params.name);
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  return new Request(A, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
  });
}

const listTools = (): Request => modern('tools/list');
const listLabels = (): Request => modern('tools/call', { name: 'list_labels', arguments: {} });
/** The same call as an older client sends it: answered at once with a stream, before the tool ends. */
const legacyListLabels = (signal?: AbortSignal): Request =>
  new Request(A, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${A}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_labels', arguments: {} },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
const subscribe = (): Request =>
  modern('subscriptions/listen', { notifications: { toolsListChanged: true } });

/** The answer of a request to the endpoint `a`, which must exist. */
function serveA(s: Setup, request: Request): Promise<Response> {
  const answer = s.endpoints.serve('/mcp/a', request);
  if (answer === undefined) throw new Error('no endpoint at /mcp/a');
  return answer;
}

/** The spies on the handler that was made as number `index`. */
function handlerSpies(index: number) {
  const result = vi.mocked(createMcpHandler).mock.results[index];
  if (result?.type !== 'return') throw new Error('no such handler');
  return {
    close: vi.spyOn(result.value, 'close'),
    toolsChanged: vi.spyOn(result.value.notify, 'toolsChanged'),
  };
}

const toolsAnswer = z.object({
  result: z.object({ tools: z.array(z.object({ name: z.string(), title: z.string() })) }),
});

/** The title of the search tool, which names the account of a single-account endpoint. */
async function searchTitle(response: Response): Promise<string | undefined> {
  const { tools } = toolsAnswer.parse(await response.json()).result;
  return tools.find((tool) => tool.name === 'search')?.title;
}

afterEach(() => {
  vi.mocked(createMcpHandler).mockClear();
});

describe('McpEndpoints', () => {
  it('gives the server the name of the endpoint, not of its account', async () => {
    const s = setup(snapshotOf({ ...X, name: 'Office mail' }));
    const answer = await serveA(s, modern('server/discover'));
    const text = await answer.text();
    expect(text).toContain('"title":"MailMCP Office mail"');
    expect(text).toContain('a@example.org');
  });

  it('tells a new session about a filter change on the same endpoint', async () => {
    const filtered = (sender: string): Snapshot =>
      snapshotOf({ ...X, filters: new Map([['a', storedRule(ruleFrom(sender))]]) });
    const s = setup(snapshotOf(X));
    const discover = async (): Promise<string> =>
      (await serveA(s, modern('server/discover'))).text();
    expect(await discover()).not.toContain('Only part of this mailbox');
    s.change(filtered('bob'));
    expect(await discover()).toContain('sender is bob@example.com');
    s.change(filtered('carol'));
    expect(await discover()).toContain('sender is carol@example.com');
  });

  it('looks at no token and makes nothing for a path without an endpoint', () => {
    const s = setup(snapshotOf(X));
    for (const path of ['/mcp/none', '/mcp/', '/mcp/__proto__']) {
      expect(s.endpoints.serve(path, listTools())).toBeUndefined();
    }
    expect(s.verify).not.toHaveBeenCalled();
    expect(s.depsFor).not.toHaveBeenCalled();
    expect(createMcpHandler).not.toHaveBeenCalled();
  });

  it('makes one handler per endpoint, however many requests come', async () => {
    const s = setup(snapshotOf(X));
    for (let i = 0; i < 3; i += 1) expect((await serveA(s, listTools())).status).toBe(200);
    s.change(snapshotOf({ ...X, name: 'Renamed' }));
    expect((await serveA(s, listTools())).status).toBe(200);
    expect(createMcpHandler).toHaveBeenCalledTimes(1);
  });

  it('a request that started before a change answers from its own snapshot', async () => {
    const before = snapshotOf(X);
    const s = setup(before);
    const checked = deferred<AuthInfo>();
    s.verify.mockReturnValueOnce(checked.promise);
    const running = serveA(s, listLabels());
    const listing = deferred<AuthInfo>();
    s.verify.mockReturnValueOnce(listing.promise);
    const runningList = serveA(s, listTools());

    // The same endpoint now reaches the other account.
    s.change(snapshotOf({ ...X, access: new Map([['b', 'read']]) }));
    checked.resolve(infoFor(A));
    listing.resolve(infoFor(A));
    s.labels.resolve([]);
    expect(await s.called.promise).toBe(before);
    expect((await running).status).toBe(200);
    expect(await searchTitle(await runningList)).toMatch(/\(a\)$/);
    expect(await searchTitle(await serveA(s, listTools()))).toMatch(/\(b\)$/);
  });

  it('deleting an endpoint does not abort its running call', async () => {
    const s = setup(snapshotOf(X));
    const running = serveA(s, listLabels());
    await s.called.promise;
    const { close } = handlerSpies(0);
    s.change(snapshotOf());
    expect(s.endpoints.serve('/mcp/a', listTools())).toBeUndefined();
    expect(close).not.toHaveBeenCalled();

    s.labels.resolve([]);
    const answer = await running;
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain('"result"');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a new endpoint at the old URL gets its own handler while the old one still runs', async () => {
    const s = setup(snapshotOf(X));
    const running = serveA(s, listLabels());
    await s.called.promise;
    s.change(snapshotOf(Y));
    expect((await serveA(s, listTools())).status).toBe(200);
    expect(createMcpHandler).toHaveBeenCalledTimes(2);
    const [old, fresh] = [handlerSpies(0), handlerSpies(1)];
    s.labels.resolve([]);
    expect((await running).status).toBe(200);
    expect(old.close).toHaveBeenCalledTimes(1);
    expect(fresh.close).not.toHaveBeenCalled();
  });

  it('closes the handler of a deleted endpoint after the last of several requests', async () => {
    const s = setup(snapshotOf(X));
    const running = serveA(s, listLabels());
    await s.called.promise;
    const checked = deferred<AuthInfo>();
    s.verify.mockReturnValueOnce(checked.promise);
    const waiting = serveA(s, listTools());
    const { close } = handlerSpies(0);
    s.change(snapshotOf());
    s.labels.resolve([]);
    await running;
    expect(close).not.toHaveBeenCalled();
    checked.resolve(infoFor(A));
    expect((await waiting).status).toBe(200);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the handler of a deleted endpoint also when its last request fails', async () => {
    const s = setup(snapshotOf(X));
    await serveA(s, listTools());
    const refuse = deferred<AuthInfo>();
    s.verify.mockReturnValueOnce(refuse.promise.then(() => Promise.reject(new Error('refused'))));
    const failing = serveA(s, listTools());
    const { close } = handlerSpies(0);
    s.change(snapshotOf());
    expect(close).not.toHaveBeenCalled();
    refuse.resolve(infoFor(A));
    expect((await failing).status).toBe(500);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes an idle handler at once when its endpoint moves to another URL', async () => {
    const s = setup(snapshotOf(X));
    await serveA(s, listTools());
    const { close, toolsChanged } = handlerSpies(0);
    s.change(snapshotOf({ ...X, slug: 'moved' }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(toolsChanged).not.toHaveBeenCalled();
  });

  it.each([
    ['ends', 'end'],
    ['is given up by the client', 'cancel'],
    ['fails', 'error'],
  ] as const)('a streaming response counts as running until its body %s', async (_, how) => {
    const s = setup(snapshotOf(X));
    await serveA(s, listTools());
    const handler = vi.mocked(createMcpHandler).mock.results[0];
    if (handler?.type !== 'return') throw new Error('no handler');
    let source: ReadableStreamDefaultController<Uint8Array> | undefined;
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        source = controller;
      },
      cancel: cancelled,
    });
    vi.spyOn(handler.value, 'fetch').mockResolvedValueOnce(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const { close } = handlerSpies(0);
    const answer = await serveA(s, listLabels());
    expect(answer.headers.get('content-type')).toBe('text/event-stream');
    s.change(snapshotOf());
    const answerBody: ReadableStream<Uint8Array> | null = answer.body;
    const reader = answerBody?.getReader();
    source?.enqueue(new TextEncoder().encode('data: 1\n\n'));
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe('data: 1\n\n');
    expect(close).not.toHaveBeenCalled();

    if (how === 'end') {
      source?.close();
      expect((await reader?.read())?.done).toBe(true);
    } else if (how === 'cancel') {
      await reader?.cancel('gone');
      expect(cancelled).toHaveBeenCalledWith('gone');
    } else {
      source?.error(new Error('broken'));
      await expect(reader?.read()).rejects.toThrow('broken');
    }
    expect(close).toHaveBeenCalledTimes(1);
  });

  describe('a client that disconnects during its call', () => {
    /** Starts a call with a streamed answer; disconnect() does what the Node server does then. */
    async function startCall(s: Setup) {
      const running = s.calls.length;
      const client = new AbortController();
      const answer = await serveA(s, legacyListLabels(client.signal));
      expect(answer.headers.get('content-type')).toBe('text/event-stream');
      await vi.waitFor(() => {
        expect(s.calls).toHaveLength(running + 1);
      });
      const disconnect = async (): Promise<void> => {
        client.abort();
        await answer.body?.cancel();
        await settled();
      };
      return { answer, disconnect };
    }

    /** Lets every callback that is already due run. */
    const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

    it.each([
      ['older', legacyListLabels],
      ['modern', listLabels],
    ])('does not abort the %s call of another client on a deleted endpoint', async (_, other) => {
      const s = setup(snapshotOf(X));
      const first = await startCall(s);
      const second = serveA(s, other());
      await vi.waitFor(() => {
        expect(s.calls).toHaveLength(2);
      });
      const { close } = handlerSpies(0);
      s.change(snapshotOf());
      await first.disconnect();
      expect(close).not.toHaveBeenCalled();

      s.labels.resolve([]);
      const answer = await second;
      expect(answer.status).toBe(200);
      expect(await answer.text()).toContain('"result"');
      await settled();
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('does not keep the handler of an endpoint that is deleted later', async () => {
      const s = setup(snapshotOf(X));
      const subscription = await serveA(s, subscribe());
      const first = await startCall(s);
      const second = await startCall(s);
      const { close } = handlerSpies(0);
      await first.disconnect();
      s.labels.resolve([]);
      expect(await second.answer.text()).toContain('"result"');
      expect(close).not.toHaveBeenCalled();

      s.change(snapshotOf());
      expect(close).toHaveBeenCalledTimes(1);
      expect(await subscription.text()).toContain('"resultType":"complete"');
    });

    it('closes the handler of a deleted endpoint once when its call was the last', async () => {
      const s = setup(snapshotOf(X));
      const first = await startCall(s);
      const { close } = handlerSpies(0);
      s.change(snapshotOf());
      expect(close).not.toHaveBeenCalled();
      await first.disconnect();
      expect(close).toHaveBeenCalledTimes(1);
      s.labels.resolve([]);
      await settled();
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  it('an open subscription does not keep its snapshot in memory', async () => {
    setFlagsFromString('--expose-gc');
    const collect = z.function().parse(runInNewContext('gc'));
    const s = setup(snapshotOf(X));
    const subscription = await serveA(s, subscribe());
    const old = new WeakRef(s.depsFor.mock.calls[0]?.[0] ?? {});
    s.change(snapshotOf(X));
    // The spy keeps its arguments.
    s.depsFor.mockClear();
    await vi.waitFor(() => {
      collect();
      // A failed check on the object itself would keep it in the error.
      expect(old.deref() === undefined).toBe(true);
    });
    s.change(snapshotOf());
    expect(await subscription.text()).toContain('"resultType":"complete"');
  });

  it('tells subscribed clients that the tools changed', async () => {
    const s = setup(snapshotOf(X, endpointRow('b', { b: 'read' })));
    const subscription = await serveA(s, subscribe());
    await s.endpoints.serve('/mcp/b', modern('tools/list', {}, `${PUBLIC_URL.origin}/mcp/b`));
    const [a, b] = [handlerSpies(0), handlerSpies(1)];
    s.change(snapshotOf(X));
    expect(a.toolsChanged).toHaveBeenCalledTimes(1);
    expect(b.toolsChanged).not.toHaveBeenCalled();
    expect(b.close).toHaveBeenCalledTimes(1);

    // An open subscription does not keep the handler of a deleted endpoint: it is ended.
    s.change(snapshotOf());
    expect(a.close).toHaveBeenCalledTimes(1);
    const events = await subscription.text();
    expect(events.match(/notifications\/tools\/list_changed/g)).toHaveLength(1);
    expect(events).toContain('"resultType":"complete"');
  });
});
