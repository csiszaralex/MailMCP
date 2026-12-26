import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  hostHeaderValidationResponse,
  originValidationResponse,
  requireBearerAuth,
} from '@modelcontextprotocol/server';
import {
  accountMcpPath,
  AUTHORIZATION_SERVER_METADATA_PATH,
  MCP_PATH,
  PROTECTED_RESOURCE_METADATA_PREFIX,
  TOKEN_PATH,
} from '../auth/resources.js';
import type { Account } from '../config/types.js';
import { errorClass, type HttpErrorLogger } from '../log.js';
import { OUTGOING_ATTACHMENTS_LIMIT_BYTES } from '../mail/compose.js';
import { buildMcpServer, type ToolDeps } from '../server.js';
import { registerOAuthRoutes, tokenError, type OAuthRouteDeps } from './oauth-routes.js';

/**
 * Request body limit (D14): the attachments as base64 (4/3 of their bytes) plus 2 MiB for the rest of the JSON.
 * Above the MCP SDK's default of 4 MiB, below 16 MiB.
 */
export const MAX_REQUEST_BODY_BYTES =
  Math.ceil((OUTGOING_ATTACHMENTS_LIMIT_BYTES * 4) / 3) + 2 * 1024 * 1024;

export interface AppOptions {
  /** MAILMCP_PUBLIC_URL: the only accepted Host and Origin, and the base of every resource. */
  publicUrl: URL;
  /**
   * resourceUrls(publicUrl, the account ids): every MCP endpoint path and its resource. main.ts
   * hands the same map's values to the AuthorizationFlow, so both know one set of resources.
   */
  resources: ReadonlyMap<string, string>;
  oauth: Omit<OAuthRouteDeps, 'publicUrl' | 'resources'>;
  /** Gets the class of every error no route handled. */
  logError: HttpErrorLogger;
}

type McpHandler = ReturnType<typeof createMcpHandler>;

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
export function createApp(accounts: readonly Account[], deps: ToolDeps, options: AppOptions): Hono {
  const { publicUrl, resources } = options;
  const handlers = new Map<string, McpHandler>([
    [
      MCP_PATH,
      createMcpHandler(() => buildMcpServer({ accounts, builtIn: true, name: '' }, deps), {
        maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
      }),
    ],
    ...accounts.map((account): [string, McpHandler] => [
      accountMcpPath(account.id),
      createMcpHandler(
        () => buildMcpServer({ accounts: [account], builtIn: false, name: account.name }, deps),
        { maxRequestBodySize: MAX_REQUEST_BODY_BYTES },
      ),
    ]),
  ]);
  const endpoints = new Map(
    [...resources].map(([path, resourceId]) => {
      const handler = handlers.get(path);
      if (handler === undefined) throw new Error(`No MCP handler for ${path}.`);
      const resource = new URL(resourceId);
      const gate = requireBearerAuth({
        verifier: options.oauth.tokens,
        expectedResource: resource,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
      });
      const serve = async (request: Request): Promise<Response> => {
        const auth = await gate(request);
        if (auth instanceof Response) return auth;
        return handler.fetch(request, { authInfo: auth });
      };
      return [path, serve];
    }),
  );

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
  registerOAuthRoutes(app, { publicUrl, resources, ...options.oauth });
  app.all(MCP_PATH, (c) => endpoints.get(MCP_PATH)?.(c.req.raw) ?? c.notFound());
  // An unknown account answers 404 before the token is looked at.
  app.all(`${MCP_PATH}/:accountId`, (c) => {
    const serve = endpoints.get(accountMcpPath(c.req.param('accountId')));
    return serve === undefined ? c.notFound() : serve(c.req.raw);
  });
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
  return app;
}
