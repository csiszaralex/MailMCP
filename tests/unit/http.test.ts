import { afterEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ACCESS_TOKEN_TTL_MS } from '../../src/auth/tokens.js';
import { totpAt } from '../../src/auth/totp.js';
import { MAX_REQUEST_BODY_BYTES } from '../../src/http/mcp-endpoints.js';
import {
  accessTokenFor,
  CLAUDE_CODE_ID,
  CLIENT_IP,
  createTestApp,
  LOCAL_HOST,
  PASSWORD,
  TOTP_SECRET,
  type TestApp,
} from './auth-fixture.js';

const ORIGIN = 'http://127.0.0.1:8787';
const resource = (path: string): string => `${ORIGIN}${path}`;

const clients: Client[] = [];
const apps: TestApp[] = [];

function setup(publicUrl?: URL): TestApp {
  const test = createTestApp(publicUrl);
  apps.push(test);
  return test;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  for (const test of apps.splice(0)) test.db.close();
});

async function connect(test: TestApp, path: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(resource(path)), {
    fetch: (input, init) => {
      const request = new Request(input, init);
      request.headers.set('authorization', `Bearer ${token}`);
      return test.fetch(request);
    },
  });
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(transport);
  clients.push(client);
  return client;
}

/** A JSON-RPC POST as an MCP client sends it, with an optional Bearer token. */
function post(test: TestApp, path: string, token?: string, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = {
    host: LOCAL_HOST,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...extra,
  };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return test.app.request(resource(path), {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
}

function metadataUrl(path: string): string {
  return `${ORIGIN}/.well-known/oauth-protected-resource${path}`;
}

describe('HTTP app', () => {
  it('serves all accounts on /mcp', async () => {
    const test = setup();
    const client = await connect(test, '/mcp', accessTokenFor(test.tokens, resource('/mcp')));
    const search = (await client.listTools()).tools.find((t) => t.name === 'search');
    expect(Object.keys(search?.inputSchema.properties ?? {})).toContain('account');
  });

  it('serves one account on /mcp/<id>', async () => {
    const test = setup();
    const client = await connect(test, '/mcp/b', accessTokenFor(test.tokens, resource('/mcp/b')));
    const search = (await client.listTools()).tools.find((t) => t.name === 'search');
    expect(Object.keys(search?.inputSchema.properties ?? {})).not.toContain('account');
  });

  it('returns 404 for unknown accounts and paths, before asking for a token', async () => {
    const test = setup();
    const headers = { host: LOCAL_HOST };
    const unknownAccount = await test.app.request(resource('/mcp/nope'), {
      method: 'POST',
      headers,
    });
    expect(unknownAccount.status).toBe(404);
    expect((await test.app.request(resource('/other'), { headers })).status).toBe(404);
  });

  it('rejects a foreign Host header (DNS rebinding)', async () => {
    const test = setup();
    const token = accessTokenFor(test.tokens, resource('/mcp'));
    const response = await test.app.request('http://evil.example/mcp', {
      method: 'POST',
      headers: {
        host: 'evil.example',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(response.status).toBe(403);
  });

  it('rejects a foreign Origin header', async () => {
    const test = setup();
    const token = accessTokenFor(test.tokens, resource('/mcp'));
    const response = await post(test, '/mcp', token, { origin: 'http://evil.example' });
    expect(response.status).toBe(403);
  });

  it('serves the metadata to a foreign Origin while /mcp still refuses it', async () => {
    const test = setup();
    const origin = { origin: 'https://client.example' };
    for (const path of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource/mcp/a',
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const response = await test.fetch(`${ORIGIN}${path}`, { method, headers: origin });
        expect(response.status).toBe(200);
        expect(response.headers.get('access-control-allow-origin')).toBe('*');
      }
    }
    const token = accessTokenFor(test.tokens, resource('/mcp'));
    expect((await post(test, '/mcp', token, origin)).status).toBe(403);
    const form = await test.fetch(`${ORIGIN}/token`, {
      method: 'POST',
      headers: origin,
      body: new URLSearchParams({ grant_type: 'refresh_token' }),
    });
    expect(form.status).toBe(403);
  });

  it('checks the Host of a metadata request too', async () => {
    const test = setup();
    const response = await test.app.request(`${ORIGIN}/.well-known/oauth-authorization-server`, {
      headers: { host: 'evil.example' },
    });
    expect(response.status).toBe(403);
  });

  it('rejects an Origin with our hostname but another port or scheme (D30)', async () => {
    const test = setup();
    const token = accessTokenFor(test.tokens, resource('/mcp'));
    for (const origin of ['http://127.0.0.1:9999', 'https://127.0.0.1:8787', 'null']) {
      expect((await post(test, '/mcp', token, { origin })).status).toBe(403);
    }
    expect((await post(test, '/mcp', token, { origin: ORIGIN })).status).toBe(200);
  });

  // https, because the SDK's buildOAuthProtectedResourceMetadata accepts an http issuer only for
  // localhost and 127.0.0.1.
  it('accepts the Host and Origin of a bracketed IPv6 public URL', async () => {
    const test = setup(new URL('https://[::1]:8787'));
    const ipv6 = 'https://[::1]:8787/mcp';
    const token = accessTokenFor(test.tokens, ipv6);
    const response = await test.fetch(ipv6, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        origin: 'https://[::1]:8787',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(200);
  });
});

describe('Bearer gate', () => {
  it('answers 401 without a token and points to the endpoint metadata', async () => {
    const response = await post(setup(), '/mcp/b');
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      `resource_metadata="${metadataUrl('/mcp/b')}"`,
    );
  });

  it('answers 401 for an unknown token', async () => {
    const response = await post(setup(), '/mcp', 'not-a-token');
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      `resource_metadata="${metadataUrl('/mcp')}"`,
    );
  });

  it('the token of one endpoint is refused on another and on /mcp', async () => {
    const test = setup();
    const token = accessTokenFor(test.tokens, resource('/mcp/a'));
    expect((await post(test, '/mcp/a', token)).status).toBe(200);
    const aggregate = await post(test, '/mcp', token);
    expect(aggregate.status).toBe(401);
    expect(aggregate.headers.get('www-authenticate')).toContain(
      `resource_metadata="${metadataUrl('/mcp')}"`,
    );
    const other = await post(test, '/mcp/b', token);
    expect(other.status).toBe(401);
    expect(other.headers.get('www-authenticate')).toContain(
      `resource_metadata="${metadataUrl('/mcp/b')}"`,
    );
  });

  it('refuses a /mcp token on /mcp/a (Review Focus 2)', async () => {
    const test = setup();
    const token = accessTokenFor(test.tokens, resource('/mcp'));
    expect((await post(test, '/mcp', token)).status).toBe(200);
    expect((await post(test, '/mcp/a', token)).status).toBe(401);
  });

  it('refuses an expired token', async () => {
    const test = setup();
    const token = accessTokenFor(test.tokens, resource('/mcp/a'));
    test.advance(ACCESS_TOKEN_TTL_MS + 1000);
    const response = await post(test, '/mcp/a', token);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('refuses a token of a revoked grant', async () => {
    const test = setup();
    const grantId = test.tokens.createGrant({
      clientId: CLAUDE_CODE_ID,
      resource: resource('/mcp/a'),
      scope: 'offline_access',
    });
    const token = test.tokens.issue(grantId, CLIENT_IP).access_token;
    test.tokens.revokeGrant(grantId);
    expect((await post(test, '/mcp/a', token)).status).toBe(401);
  });
});

describe('endpoints that change while the server runs', () => {
  const REDIRECT = 'http://127.0.0.1:53124/callback';
  /** RFC 7636 appendix B. */
  const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

  function addEndpoint(test: TestApp, slug: string, name: string): string {
    const input = { slug, name, access: new Map([['b', 'read' as const]]), filters: new Map() };
    const result = test.registry.saveEndpoint(null, input, undefined);
    if (!result.ok) throw new Error('the endpoint was refused');
    return result.value;
  }

  /** Deletes the endpoint `a` and creates another one at its URL. */
  function replaceA(test: TestApp): void {
    expect(test.registry.deleteEndpoint('key-a')).toBe(true);
    addEndpoint(test, 'a', 'Another endpoint');
  }

  async function openForm(test: TestApp, path: string): Promise<string> {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: CLAUDE_CODE_ID,
      redirect_uri: REDIRECT,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
      resource: resource(path),
    });
    const page = await test.fetch(`${ORIGIN}/authorize?${query.toString()}`);
    expect(page.status).toBe(200);
    return page.text();
  }

  function signIn(test: TestApp, page: string): Promise<Response> {
    const request = /name="request" value="([^"]+)"/.exec(page)?.[1] ?? '';
    const totp = totpAt(TOTP_SECRET, Math.floor(test.now() / 30_000));
    return test.fetch(`${ORIGIN}/authorize`, {
      method: 'POST',
      headers: { origin: ORIGIN },
      body: new URLSearchParams({ request, password: PASSWORD, totp }),
    });
  }

  function redeem(test: TestApp, signedIn: Response): Promise<Response> {
    const location = new URL(signedIn.headers.get('location') ?? '');
    return test.fetch(`${ORIGIN}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: location.searchParams.get('code') ?? '',
        client_id: CLAUDE_CODE_ID,
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
      }),
    });
  }

  it('serves an endpoint created after the start, with its metadata, and 404s a deleted one', async () => {
    const test = setup();
    expect((await post(test, '/mcp/office')).status).toBe(404);
    expect((await test.fetch(metadataUrl('/mcp/office'))).status).toBe(404);

    const key = addEndpoint(test, 'office', 'Office mail');
    const metadata = await test.fetch(metadataUrl('/mcp/office'));
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({ resource: resource('/mcp/office') });
    const signedIn = await signIn(test, await openForm(test, '/mcp/office'));
    const redeemed = await redeem(test, signedIn);
    const token = z.object({ access_token: z.string() }).parse(await redeemed.json()).access_token;
    const client = await connect(test, '/mcp/office', token);
    expect(client.getServerVersion()?.title).toBe('MailMCP Office mail');
    expect(client.getInstructions()).toContain('b@example.org');

    expect(test.registry.deleteEndpoint(key)).toBe(true);
    expect((await post(test, '/mcp/office', token)).status).toBe(404);
    expect((await test.fetch(metadataUrl('/mcp/office'))).status).toBe(404);
  });

  it('a token for /mcp/a stops working when a is deleted, also after a new endpoint takes the slug', async () => {
    const test = setup();
    const token = accessTokenFor(test.tokens, resource('/mcp/a'));
    expect((await post(test, '/mcp/a', token)).status).toBe(200);
    expect(test.registry.deleteEndpoint('key-a')).toBe(true);
    expect((await post(test, '/mcp/a', token)).status).toBe(404);
    addEndpoint(test, 'a', 'Another endpoint');
    expect((await post(test, '/mcp/a', token)).status).toBe(401);
    const fresh = accessTokenFor(test.tokens, resource('/mcp/a'));
    expect((await post(test, '/mcp/a', fresh)).status).toBe(200);
  });

  it('a sign-in form opened before the endpoint was replaced gives an error page and creates no grant', async () => {
    const test = setup();
    const createGrant = vi.spyOn(test.tokens, 'createGrant');
    const page = await openForm(test, '/mcp/a');
    replaceA(test);
    const answer = await signIn(test, page);
    expect(answer.status).toBe(400);
    expect(await answer.text()).toContain('unknown or expired');
    expect(createGrant).not.toHaveBeenCalled();
  });

  it('a code issued before the endpoint was replaced is not redeemed', async () => {
    const test = setup();
    const signedIn = await signIn(test, await openForm(test, '/mcp/a'));
    expect(signedIn.status).toBe(302);
    replaceA(test);
    const answer = await redeem(test, signedIn);
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('a code of an endpoint that changed its slug is not redeemed', async () => {
    const test = setup();
    const signedIn = await signIn(test, await openForm(test, '/mcp/a'));
    const input = {
      slug: 'moved',
      name: 'a',
      access: new Map([['a', 'read' as const]]),
      filters: new Map(),
    };
    expect(test.registry.saveEndpoint('key-a', input, undefined).ok).toBe(true);
    expect((await redeem(test, signedIn)).status).toBe(400);
  });

  it('shows the display name on the sign-in page, escaped', async () => {
    const test = setup();
    addEndpoint(test, 'office', '<b>x</b>');
    const page = await openForm(test, '/mcp/office');
    expect(page).toContain(`wants access to &lt;b&gt;x&lt;/b&gt; (${resource('/mcp/office')})`);
    expect(page).not.toContain('<b>');
  });
});

describe('request body limit', () => {
  const postRaw = (test: TestApp, body: string, extra: Record<string, string> = {}) =>
    test.app.request(resource('/mcp'), {
      method: 'POST',
      headers: {
        host: LOCAL_HOST,
        authorization: `Bearer ${accessTokenFor(test.tokens, resource('/mcp'))}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...extra,
      },
      body,
    });

  it('accepts a request above the SDK default of 4 MiB', async () => {
    const padding = 'x'.repeat(5 * 1024 * 1024);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { padding },
    });
    expect((await postRaw(setup(), body)).status).not.toBe(413);
  });

  it('answers 413 above MAX_REQUEST_BODY_BYTES with a valid token', async () => {
    const response = await postRaw(setup(), '{}', {
      'content-length': String(MAX_REQUEST_BODY_BYTES + 1),
    });
    expect(response.status).toBe(413);
  });
});

describe('unhandled errors', () => {
  const secret = 'secret value 42';

  it('answers a generic 500 and logs only the error class', async () => {
    const test = setup();
    vi.spyOn(test.flow, 'start').mockRejectedValue(new TypeError(secret));
    const response = await test.fetch(`${ORIGIN}/authorize?client_id=x`);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toBe('Internal error');
    expect(test.httpErrors).toEqual([
      {
        event: 'http_error',
        error: { name: 'TypeError', code: null, responseStatus: null, serverResponseCode: null },
      },
    ]);
    expect(JSON.stringify(test.httpErrors)).not.toContain(secret);
  });

  it('answers server_error as no-store JSON on /token', async () => {
    const test = setup();
    vi.spyOn(test.tokens, 'refresh').mockImplementation(() => {
      throw new RangeError(secret);
    });
    const response = await test.fetch(`${ORIGIN}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'r',
        client_id: CLAUDE_CODE_ID,
      }),
    });
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toMatchObject({ error: 'server_error' });
    expect(test.httpErrors.map((r) => r.error.name)).toEqual(['RangeError']);
  });
});
