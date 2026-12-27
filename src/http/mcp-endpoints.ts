import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  requireBearerAuth,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import type { Endpoint, Snapshot } from '../config/snapshot.js';
import { OUTGOING_ATTACHMENTS_LIMIT_BYTES } from '../mail/compose.js';
import { buildMcpServer, type ToolDeps } from '../server.js';

/**
 * Request body limit (D14): the attachments as base64 (4/3 of their bytes) plus 2 MiB for the rest of the JSON.
 * Above the MCP SDK's default of 4 MiB, below 16 MiB.
 */
export const MAX_REQUEST_BODY_BYTES =
  Math.ceil((OUTGOING_ATTACHMENTS_LIMIT_BYTES * 4) / 3) + 2 * 1024 * 1024;

/** What one request works with from its start to its end (D65). */
interface RequestContext {
  endpoint: Endpoint;
  deps: ToolDeps;
}

/**
 * A subscription stays open until one side ends it, so it must not keep a handler alive. The
 * header can be trusted for this: the SDK refuses a modern request whose body names another method,
 * and close() does not abort the older kind of request.
 */
function isSubscription(request: Request): boolean {
  return request.headers.get('mcp-method') === 'subscriptions/listen';
}

/** Calls `ended` when the body of an event stream ends, fails or is given up by the client. */
function onStreamEnd(
  response: Response,
  body: ReadableStream<Uint8Array>,
  ended: () => void,
): Response {
  const reader = body.getReader();
  let cancelled = false;
  const watched = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        // The cancel settles this read too, and has already ended everything.
        if (cancelled) return;
        if (!done) {
          controller.enqueue(value);
          return;
        }
        ended();
        controller.close();
      } catch (err) {
        ended();
        controller.error(err);
      }
    },
    async cancel(reason) {
      cancelled = true;
      ended();
      await reader.cancel(reason);
    },
  });
  return new Response(watched, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** The Bearer gate and the MCP handler of one endpoint at one URL. */
class EndpointServer {
  /**
   * Holds the context in a box that run() empties: an open subscription keeps the async context it
   * was made in, and with it everything in there, until it ends.
   */
  readonly #context = new AsyncLocalStorage<{ request: RequestContext | undefined }>();
  readonly #gate: ReturnType<typeof requireBearerAuth>;
  readonly #handler = createMcpHandler(
    () => {
      // The SDK calls this in the async context of the fetch call in run().
      const context = this.#context.getStore()?.request;
      if (context === undefined) throw new Error('An MCP server is built only for a request.');
      const { endpoint, deps } = context;
      return buildMcpServer(
        { accounts: endpoint.accounts, builtIn: endpoint.slug === null, name: endpoint.name },
        deps,
      );
    },
    { maxRequestBodySize: MAX_REQUEST_BODY_BYTES },
  );
  #running = 0;
  #retired = false;

  constructor(resourceId: string, verifier: OAuthTokenVerifier) {
    const resource = new URL(resourceId);
    this.#gate = requireBearerAuth({
      verifier,
      expectedResource: resource,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    });
  }

  async run(context: RequestContext, request: Request): Promise<Response> {
    this.#running += 1;
    let running = true;
    // The only place that counts a request off, once however often it is called: one count too many
    // would close the handler under another request, or never.
    const ended = (): void => {
      if (!running) return;
      running = false;
      this.#running -= 1;
      this.#closeIfIdle();
    };
    const box: { request: RequestContext | undefined } = { request: context };
    let streaming = false;
    try {
      const auth = await this.#gate(request);
      if (auth instanceof Response) return auth;
      const response = await this.#context.run(box, () =>
        this.#handler.fetch(request, { authInfo: auth }),
      );
      // Any other answer is complete when the SDK returns it.
      const isStream = response.headers.get('content-type') === 'text/event-stream';
      if (!isStream || response.body === null || isSubscription(request)) return response;
      const watched = onStreamEnd(response, response.body, ended);
      streaming = true;
      return watched;
    } finally {
      // The SDK has built the server by now, and builds one per request.
      box.request = undefined;
      if (!streaming) ended();
    }
  }

  toolsChanged(): void {
    this.#handler.notify.toolsChanged();
  }

  /**
   * No new request comes here. The handler is closed after the last running one, because close()
   * aborts what still runs; it also ends the open subscriptions.
   */
  retire(): void {
    this.#retired = true;
    this.#closeIfIdle();
  }

  #closeIfIdle(): void {
    if (this.#retired && this.#running === 0) void this.#handler.close();
  }
}

/** A new endpoint at an old URL, and an old endpoint at a new URL, both get a server of their own. */
function serverKey(endpoint: Endpoint): string {
  return JSON.stringify([endpoint.key, endpoint.resource]);
}

/** Serves the MCP endpoints of the current snapshot (D61, D65). */
export class McpEndpoints {
  readonly #current: () => Snapshot;
  readonly #depsFor: (snapshot: Snapshot, endpoint: Endpoint) => ToolDeps;
  readonly #verifier: OAuthTokenVerifier;
  /** By serverKey, only for endpoints of the current snapshot, each from its first request on. */
  readonly #servers = new Map<string, EndpointServer>();

  constructor(options: {
    current: () => Snapshot;
    depsFor: (snapshot: Snapshot, endpoint: Endpoint) => ToolDeps;
    verifier: OAuthTokenVerifier;
  }) {
    this.#current = options.current;
    this.#depsFor = options.depsFor;
    this.#verifier = options.verifier;
  }

  /**
   * Undefined for a path without an endpoint, before the token is looked at. The snapshot is read
   * once, here, so a change while the token is checked does not reach this request.
   */
  serve(path: string, request: Request): Promise<Response> | undefined {
    const snapshot = this.#current();
    const endpoint = snapshot.byPath.get(path);
    if (endpoint === undefined) return undefined;
    const deps = this.#depsFor(snapshot, endpoint);
    return this.#serverOf(endpoint).run({ endpoint, deps }, request);
  }

  /** Call it after every change, when current() already gives the new snapshot. */
  snapshotChanged(): void {
    const served = new Set(this.#current().endpoints.map(serverKey));
    for (const [key, server] of this.#servers) {
      if (served.has(key)) {
        server.toolsChanged();
      } else {
        this.#servers.delete(key);
        server.retire();
      }
    }
  }

  #serverOf(endpoint: Endpoint): EndpointServer {
    const key = serverKey(endpoint);
    const known = this.#servers.get(key);
    if (known !== undefined) return known;
    const server = new EndpointServer(endpoint.resource, this.#verifier);
    this.#servers.set(key, server);
    return server;
  }
}
