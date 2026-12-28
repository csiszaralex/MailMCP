import { SeenLabels } from '../../src/filter/seen-labels.js';
import type { AdminLogRecord } from '../../src/admin/log.js';
import { createAdminApp } from '../../src/admin/app.js';
import type { CredentialChecker } from '../../src/auth/credentials.js';
import { totpAt } from '../../src/auth/totp.js';
import type { Account } from '../../src/config/types.js';
import type { IndexState } from '../../src/filter/index-builder.js';
import type { FilterRule } from '../../src/filter/rule.js';
import type { GoogleOAuth } from '../../src/google/oauth.js';
import { GoogleTokens } from '../../src/google/tokens.js';
import type { GoogleRecord, HttpErrorRecord } from '../../src/log.js';
import type { ConnectionTester, TestOutcome } from '../../src/mail/connection-test.js';
import { credentialLookup } from '../../src/mail/credentials.js';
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
  /** With the fields of the Credential it got. */
  logins: { account: Account; password?: string; accessToken?: string }[];
  answer: () => TestOutcome | Promise<TestOutcome>;
}

/** Stands in for FilterIndex and for the mail server's list of labels. */
export interface FakeFilters {
  /** What the pages asked the state of. */
  states: { account: Account; rule: FilterRule }[];
  state: IndexState;
  /** The accounts whose labels were asked for. */
  listed: Account[];
  labels: () => string[] | null | Promise<string[] | null>;
}

export interface AdminTest {
  /** The public side; its db, clock and registry are the admin's too. */
  main: TestApp;
  app: ReturnType<typeof createAdminApp>;
  credentials: CredentialChecker;
  tester: FakeTester;
  filters: FakeFilters;
  /** What the mail layer would tell of the labels it saw. */
  seenLabels: SeenLabels;
  records: AdminLogRecord[];
  httpErrors: HttpErrorRecord[];
  /** What GoogleTokens logged. */
  googleRecords: GoogleRecord[];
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

export const unescape = (text: string): string =>
  text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
const attribute = (tag: string, name: string): string | undefined => {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? undefined : unescape(value);
};

/** The fields a browser would send from the account form of a page. */
export function formOf(page: string): Record<string, string> {
  const editor = /<form[^>]*\sid="editor"[\s\S]*?<\/form>/.exec(page)?.[0];
  if (editor === undefined) throw new Error('The page has no account form.');
  const form: Record<string, string> = {};
  for (const [tag] of editor.matchAll(/<input[^>]*>/g)) {
    const name = attribute(tag, 'name');
    const type = attribute(tag, 'type');
    if (name === undefined) continue;
    if ((type === 'radio' || type === 'checkbox') && !/\schecked[\s/>]/.test(tag)) continue;
    form[name] = attribute(tag, 'value') ?? (type === 'checkbox' ? 'on' : '');
  }
  const signature = /<textarea[^>]*>([\s\S]*?)<\/textarea\s*>/.exec(editor)?.[1] ?? '';
  // As a browser reads and sends it.
  form.signature = unescape(signature).replace(/^\n/, '').replaceAll('\n', '\r\n');
  return form;
}

/** The `name=value` of the cookie a response sets. */
export function cookieOf(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

export function createAdminTest(
  adminUrl: URL = ADMIN_URL,
  behindProxy = false,
  /**
   * For a test with a real mail server: its own public side and a real tester. `oauth` stands in for
   * Google, which is not set up without it.
   */
  own: {
    main?: TestApp;
    tester?: Pick<ConnectionTester, 'test'>;
    oauth?: Pick<GoogleOAuth, 'authorizationUrl' | 'exchange' | 'refresh'>;
  } = {},
): AdminTest {
  const main = own.main ?? createTestApp();
  const records: AdminLogRecord[] = [];
  const httpErrors: HttpErrorRecord[] = [];
  const googleRecords: GoogleRecord[] = [];
  const credentials = credentialsFor(main.store, main.now, 'admin');
  const tester: FakeTester = { logins: [], answer: () => ({ result: 'ok' }) };
  const filters: FakeFilters = {
    states: [],
    state: { kind: 'ready' },
    listed: [],
    labels: () => null,
  };
  const seenLabels = new SeenLabels();
  let ip = CLIENT_IP;
  const googleTokens = new GoogleTokens({
    oauth: own.oauth,
    registry: main.registry,
    adminUrl,
    clock: main.now,
    log: (record) => {
      googleRecords.push(record);
    },
  });
  const app = createAdminApp({
    adminUrl,
    credentials,
    clock: main.now,
    registry: main.registry,
    tokens: main.tokens,
    tester: own.tester ?? {
      test: async (account, credential) => {
        tester.logins.push({ account, ...credential });
        return tester.answer();
      },
    },
    credentialFor: credentialLookup(main.registry, googleTokens),
    google: own.oauth,
    filterIndex: {
      state: (account, rule) => {
        filters.states.push({ account, rule });
        return filters.state;
      },
    },
    labelsOf: async (account) => {
      filters.listed.push(account);
      return filters.labels();
    },
    seenLabels,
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
    filters,
    seenLabels,
    records,
    httpErrors,
    googleRecords,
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
