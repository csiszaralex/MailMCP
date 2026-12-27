import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { CimdResolver } from '../../src/auth/cimd.js';
import { AuthorizationFlow, endpointLookup } from '../../src/auth/flow.js';
import { CredentialChecker } from '../../src/auth/credentials.js';
import { LoginLimiter } from '../../src/auth/limiter.js';
import { hashPassword, parsePasswordHash } from '../../src/auth/password.js';
import { TokenService, type Clock } from '../../src/auth/tokens.js';
import { Registry } from '../../src/config/registry.js';
import type { Snapshot } from '../../src/config/snapshot.js';
import type { Account } from '../../src/config/types.js';
import { createApp } from '../../src/http/app.js';
import type { HttpErrorRecord } from '../../src/log.js';
import type { MailProvider } from '../../src/mail/types.js';
import type { ToolDeps } from '../../src/server.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { DATA_KEY_BYTES, SecretBox } from '../../src/store/secret-box.js';
import { Store, type LoginSurface } from '../../src/store/store.js';
import { accountNamed } from './account-fixture.js';
import { accountRow, endpointRow } from './config-row-fixture.js';
import { openVersion2 } from './store-fixture.js';

/** The app under test: createApp with the real auth modules and registry on an in-memory database. */

export const PUBLIC_URL = new URL('http://127.0.0.1:8787');
/** In-process requests carry no Host header (the Node server adds it on the wire). */
export const LOCAL_HOST = PUBLIC_URL.host;
/** The peer address every in-process request comes from. */
export const CLIENT_IP = '203.0.113.7';

export const PASSWORD = 'correct horse battery staple';
/** The RFC 6238 test key. */
export const TOTP_SECRET = Buffer.from('12345678901234567890');
const PASSWORD_HASH = parsePasswordHash(hashPassword(PASSWORD));

export const CLAUDE_CODE_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
const CLAUDE_CODE_DOC = {
  client_id: CLAUDE_CODE_ID,
  client_name: 'Claude Code',
  client_uri: 'https://claude.ai',
  redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
};

const ACCOUNTS: readonly Account[] = [accountNamed('a'), accountNamed('b')];

const readOnlyDeps = (snapshot: Snapshot): ToolDeps => ({
  providerFor: (key) =>
    ({ account: snapshot.mailAccounts.get(key) }) as Partial<MailProvider> as MailProvider,
  writerFor: () => {
    throw new Error('every account is read-only, so no write tool asks for a writer');
  },
  log: () => undefined,
});

/** The sign-in check of one surface, as main.ts builds it, for PASSWORD and TOTP_SECRET. */
export function credentialsFor(
  store: Store,
  clock: Clock,
  surface: LoginSurface,
): CredentialChecker {
  return new CredentialChecker({
    limiter: new LoginLimiter(store, clock, surface),
    store,
    passwordHash: PASSWORD_HASH,
    totpSecret: TOTP_SECRET,
    clock,
  });
}

export interface TestApp {
  app: Hono;
  /** A change made here reaches the app, as in the real server. */
  registry: Registry;
  flow: AuthorizationFlow;
  tokens: TokenService;
  store: Store;
  /** Close it when the test is done. */
  db: DatabaseSync;
  /** The injected clock's current time in milliseconds. */
  now: () => number;
  advance: (ms: number) => void;
  /** Sends a request to the app with the Host header a real client would send. */
  fetch: typeof fetch;
  /** What the app logged about errors no route handled. */
  httpErrors: HttpErrorRecord[];
}

/**
 * The clock starts at the real time: the SDK's Bearer gate checks expiresAt against Date.now(),
 * so a token issued on a fixed clock far from today would look expired or never expire.
 * accounts and depsFor default to ACCOUNTS without mail access; a caller with a real provider passes
 * its own. Each account also gets the endpoint endpointRow builds for it, at the account's level.
 */
export function createTestApp(
  publicUrl: URL = PUBLIC_URL,
  accounts: readonly Account[] = ACCOUNTS,
  depsFor: (snapshot: Snapshot) => ToolDeps = readOnlyDeps,
): TestApp {
  let time = Date.now();
  const clock = (): number => time;
  const log = (): void => undefined;
  const httpErrors: HttpErrorRecord[] = [];
  const db = openVersion2();
  const store = new Store(db);
  const box = new SecretBox(randomBytes(DATA_KEY_BYTES));
  const config = new ConfigStore(db);
  for (const { level, ...account } of accounts) {
    // Sealed one by one, because the connection key comes from the sealed value.
    const sealedPassword = box.sealPassword('invented password', account);
    config.insertAccount(accountRow(account.key, { ...account, limit: level, sealedPassword }));
    config.insertEndpoint(endpointRow(account.id, { [account.key]: level }));
  }
  const registry = new Registry({
    db,
    box,
    publicUrl,
    clock,
    logError: (err) => {
      throw err;
    },
  });
  const current = (): Snapshot => registry.current();
  const fetchCimd: typeof fetch = (input) =>
    Promise.resolve(
      input === CLAUDE_CODE_ID
        ? new Response(JSON.stringify(CLAUDE_CODE_DOC), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response('not found', { status: 404 }),
    );
  const tokens = new TokenService(store, clock, log);
  const flow = new AuthorizationFlow({
    publicUrl,
    endpointFor: endpointLookup(current),
    cimd: new CimdResolver(fetchCimd, clock),
    tokens,
    credentials: credentialsFor(store, clock, 'public'),
    clock,
    log,
  });
  const { app, snapshotChanged } = createApp({
    publicUrl,
    current,
    depsFor,
    oauth: { flow, tokens, behindProxy: false, remoteAddress: () => CLIENT_IP },
    logError: (record) => {
      httpErrors.push(record);
    },
  });
  registry.onChange(snapshotChanged);
  return {
    app,
    registry,
    flow,
    tokens,
    store,
    db,
    now: clock,
    advance: (ms) => {
      time += ms;
    },
    fetch: (input, init) => {
      const request = new Request(input, init);
      request.headers.set('host', publicUrl.host);
      return Promise.resolve(app.fetch(request));
    },
    httpErrors,
  };
}

/** Issues an access token for a resource directly, without the login round. */
export function accessTokenFor(tokens: TokenService, resource: string): string {
  const grantId = tokens.createGrant({
    clientId: CLAUDE_CODE_ID,
    resource,
    scope: 'offline_access',
  });
  return tokens.issue(grantId, CLIENT_IP).access_token;
}
