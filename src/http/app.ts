import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  hostHeaderValidationResponse,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import {
  endpointPath,
  AUTHORIZATION_SERVER_METADATA_PATH,
  MCP_PATH,
  PROTECTED_RESOURCE_METADATA_PREFIX,
  TOKEN_PATH,
} from '../auth/resources.js';
import type { Endpoint, Snapshot } from '../config/snapshot.js';
import { errorClass, type HttpErrorLogger } from '../log.js';
import type { ToolDeps } from '../server.js';
import { McpEndpoints } from './mcp-endpoints.js';
import { registerOAuthRoutes, tokenError, type OAuthRouteDeps } from './oauth-routes.js';

export interface AppOptions {
  /** MAILMCP_PUBLIC_URL: the only accepted Host and Origin, and the base of every resource. */
  publicUrl: URL;
  /** The snapshot to serve from; each request reads it once and works from that one (D65). */
  current: () => Snapshot;
  /** The mail access of an endpoint; called on every MCP request, so it must remember its answers. */
  depsFor: (snapshot: Snapshot, endpoint: Endpoint) => ToolDeps;
  oauth: Omit<OAuthRouteDeps, 'publicUrl' | 'current'>;
  /** Gets the class of every error no route handled. */
  logError: HttpErrorLogger;
}

/** 403 in the SDK's validation response shape when a present Origin is not exactly ours. */
function foreignOrigin(origin: string | undefined, allowed: string): Response | undefined {
  if (origin === undefined || origin === '' || origin === allowed) return undefined;
  return Response.json(
    { jsonrpc: '2.0', error: { code: -32000, message: 'Invalid Origin' }, id: null },
    { status: 403 },
  );
}

/**
 * GET and HEAD of the OAuth metadata documents skip the Origin check on purpose: they are public,
 * carry Access-Control-Allow-Origin: *, and a client's backend or a browser-based client may send
 * its own Origin. The Host check still applies to them.
 */
function isPublicMetadata(method: string, path: string): boolean {
  return (
    (method === 'GET' || method === 'HEAD') &&
    (path === AUTHORIZATION_SERVER_METADATA_PATH ||
      path.startsWith(`${PROTECTED_RESOURCE_METADATA_PREFIX}/`))
  );
}

/**
 * The MCP endpoints and the OAuth routes (D30, D33). Every request's Host must carry the public
 * URL's hostname (DNS rebinding) and an Origin, when present, must be the public origin, or the
 * answer is 403; only the metadata documents accept any Origin (isPublicMetadata). Each MCP endpoint
 * accepts only a Bearer token issued for its own resource identifier, so a token for /mcp/a is
 * refused on /mcp and /mcp/b. A 401 points to that endpoint's protected resource metadata.
 */
export function createApp(options: AppOptions): {
  app: Hono;
  /** Call it after every change of the snapshot, when current() already gives the new one. */
  snapshotChanged: () => void;
} {
  const { publicUrl, current } = options;
  const endpoints = new McpEndpoints({
    current,
    depsFor: options.depsFor,
    verifier: options.oauth.tokens,
  });

  // Both SDK checks compare URL hostnames, which keep the brackets of an IPv6 literal ('[::1]'),
  // so publicUrl.hostname matches the parsed Host and Origin as is. They ignore the port, and the
  // Origin check the scheme too, so foreignOrigin adds the exact origin match D30 asks for.
  const allowedHostnames = [publicUrl.hostname];
  const app = new Hono();
  app.use('*', async (c, next) => {
    const rejected =
      hostHeaderValidationResponse(c.req.raw, allowedHostnames) ??
      (isPublicMetadata(c.req.method, c.req.path)
        ? undefined
        : (originValidationResponse(c.req.raw, allowedHostnames) ??
          foreignOrigin(c.req.header('origin'), publicUrl.origin)));
    if (rejected !== undefined) return rejected;
    await next();
    return undefined;
  });
  registerOAuthRoutes(app, { publicUrl, current, ...options.oauth });
  app.all(MCP_PATH, (c) => endpoints.serve(MCP_PATH, c.req.raw) ?? c.notFound());
  // An unknown endpoint answers 404 before the token is looked at.
  app.all(
    `${MCP_PATH}/:slug`,
    (c) => endpoints.serve(endpointPath(c.req.param('slug')), c.req.raw) ?? c.notFound(),
  );
  app.notFound((c) => c.text('Not found', 404));
  // The answer and the log say nothing of the error but its class: the message or the stack
  // may carry a request value.
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    options.logError({ event: 'http_error', error: errorClass(err) });
    if (c.req.path === TOKEN_PATH) {
      return tokenError('server_error', 'The server could not handle the request.', 500);
    }
    return c.text('Internal error', 500);
  });
  return {
    app,
    snapshotChanged: () => {
      endpoints.snapshotChanged();
    },
  };
}
