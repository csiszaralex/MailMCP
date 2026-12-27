import type { AdminLogRecord } from '../../src/admin/log.js';
import { createAdminApp } from '../../src/admin/app.js';
import type { CredentialChecker } from '../../src/auth/credentials.js';
import { totpAt } from '../../src/auth/totp.js';
import type { Account } from '../../src/config/types.js';
import type { HttpErrorRecord } from '../../src/log.js';
import type { TestOutcome } from '../../src/mail/connection-test.js';
import {
  CLIENT_IP,
  createTestApp,
  credentialsFor,
  PASSWORD,
  TOTP_SECRET,
  type TestApp,
} from './auth-fixture.js';

/** The admin app under test, next to the public app on the same database, as in main.ts. */

export const ADMIN_URL = new URL('https://admin.example.com');
const STEP_MS = 30_000;

export interface AdminRequest {
  method?: string;
  /** `name=value`, as a browser sends it back. */
  cookie?: string | undefined;
  /** Sent as a form. */
  form?: Record<string, string>;
  /** Over the ones a browser would send; undefined takes one away. */
  headers?: Record<string, string | undefined>;
}

/** Stands in for ConnectionTester: no mail server, and every test succeeds until `answer` is set. */
export interface FakeTester {
  logins: { account: Account; password: string }[];
  answer: () => TestOutcome | Promise<TestOutcome>;
}

export interface AdminTest {
  /** The public side; its db, clock and registry are the admin's too. */
  main: TestApp;
  app: ReturnType<typeof createAdminApp>;
  credentials: CredentialChecker;
  tester: FakeTester;
  records: AdminLogRecord[];
  httpErrors: HttpErrorRecord[];
  /** The peer address of the next requests. */
  setIp: (ip: string) => void;
  /** With the Host of the admin and, for a POST, its Origin. */
  request: (path: string, request?: AdminRequest) => Promise<Response>;
  post: (path: string, form: Record<string, string>, cookie?: string) => Promise<Response>;
  /** The right code now; every sign-in needs one of a later step. */
  code: () => string;
  /** Signs in with a code that was not used yet and returns the cookie. */
  signIn: () => Promise<string>;
}

/** The `name=value` of the cookie a response sets. */
export function cookieOf(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

export function createAdminTest(adminUrl: URL = ADMIN_URL, behindProxy = false): AdminTest {
  const main = createTestApp();
  const records: AdminLogRecord[] = [];
  const httpErrors: HttpErrorRecord[] = [];
  const credentials = credentialsFor(main.store, main.now, 'admin');
  const tester: FakeTester = { logins: [], answer: () => ({ result: 'ok' }) };
  let ip = CLIENT_IP;
  const app = createAdminApp({
    adminUrl,
    credentials,
    clock: main.now,
    registry: main.registry,
    tokens: main.tokens,
    tester: {
      test: async (account, password) => {
        tester.logins.push({ account, password });
        return tester.answer();
      },
    },
    behindProxy,
    remoteAddress: () => ip,
    log: (record) => {
      records.push(record);
    },
    logError: (record) => {
      httpErrors.push(record);
    },
  });

  const request: AdminTest['request'] = async (path, options = {}) => {
    const { form, cookie } = options;
    const method = options.method ?? (form === undefined ? 'GET' : 'POST');
    const headers = new Headers();
    const defaults: AdminRequest['headers'] = {
      host: adminUrl.host,
      cookie,
      origin: method === 'POST' ? adminUrl.origin : undefined,
      'content-type': method === 'POST' ? 'application/x-www-form-urlencoded' : undefined,
    };
    for (const [name, value] of Object.entries({ ...defaults, ...options.headers })) {
      if (value !== undefined) headers.set(name, value);
    }
    const body = form === undefined ? null : new URLSearchParams(form).toString();
    // The scheme is http, as behind the proxy.
    return app.fetch(new Request(`http://${adminUrl.host}${path}`, { method, headers, body }));
  };
  const post: AdminTest['post'] = (path, form, cookie) => request(path, { form, cookie });
  const code = (): string => totpAt(TOTP_SECRET, Math.floor(main.now() / STEP_MS));

  return {
    main,
    app,
    credentials,
    tester,
    records,
    httpErrors,
    setIp: (next) => {
      ip = next;
    },
    request,
    post,
    code,
    signIn: async () => {
      main.advance(STEP_MS);
      const response = await post('/sign-in', { password: PASSWORD, totp: code() });
      if (response.status !== 303) throw new Error(`Sign-in gave ${String(response.status)}.`);
      return cookieOf(response);
    },
  };
}
