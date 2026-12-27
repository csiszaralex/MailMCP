import { createServer, type RequestListener, type Server } from 'node:http';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GoogleError,
  type GoogleErrorReason,
  GoogleOAuth,
  sameMailbox,
} from '../../src/google/oauth.js';

const START = 1_800_000_000_000;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MAIL_SCOPE = 'https://mail.google.com/';
const REDIRECT_URI = 'https://admin.example.com/google/callback';

const CLIENT = { clientId: 'client-1.example.com', clientSecret: 'SECRET-client' };
const CODE_REQUEST = {
  code: 'SECRET-code',
  codeVerifier: 'SECRET-verifier',
  redirectUri: REDIRECT_URI,
};
const REFRESH_TOKEN = 'SECRET-refresh';
const ACCESS_TOKEN = 'SECRET-access';
const EMAIL = 'anna@example.com';

const CLAIMS = {
  iss: 'https://accounts.google.com',
  aud: CLIENT.clientId,
  exp: START / 1000 + 3600,
  email: EMAIL,
  email_verified: true,
};

function idToken(claims: object): string {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part(claims)}.SECRET-signature`;
}

const SIGN_IN = {
  access_token: ACCESS_TOKEN,
  expires_in: 3599,
  refresh_token: REFRESH_TOKEN,
  scope: `openid ${MAIL_SCOPE} https://www.googleapis.com/auth/userinfo.email`,
  token_type: 'Bearer',
  id_token: idToken(CLAIMS),
};
const ACCESS = { access_token: ACCESS_TOKEN, expires_in: 3599, token_type: 'Bearer' };

function json(doc: object, status = 200): Response {
  return new Response(JSON.stringify(doc), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function oauthWith(respond: () => Response | Promise<Response>): {
  oauth: GoogleOAuth;
  fetchFn: ReturnType<typeof vi.fn<typeof fetch>>;
} {
  const fetchFn = vi.fn<typeof fetch>(async () => respond());
  return { oauth: new GoogleOAuth(CLIENT, fetchFn, () => START), fetchFn };
}

/** The error's reason, after checking that nothing printable of the error holds a secret. */
async function reasonOf(pending: Promise<object>): Promise<GoogleErrorReason> {
  try {
    await pending;
  } catch (err) {
    if (!(err instanceof GoogleError)) throw err;
    expect(err.cause).toBeUndefined();
    expect(inspect(err, { depth: null, showHidden: true })).not.toContain('SECRET');
    return err.reason;
  }
  throw new Error('expected a GoogleError');
}

const exchangeReason = (respond: () => Response | Promise<Response>): Promise<GoogleErrorReason> =>
  reasonOf(oauthWith(respond).oauth.exchange(CODE_REQUEST));
const refreshReason = (respond: () => Response | Promise<Response>): Promise<GoogleErrorReason> =>
  reasonOf(oauthWith(respond).oauth.refresh(REFRESH_TOKEN));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('authorizationUrl', () => {
  it('asks for a lasting mail access with PKCE and the account as a hint', () => {
    const { oauth, fetchFn } = oauthWith(() => json({}));
    const url = oauth.authorizationUrl({
      redirectUri: REDIRECT_URI,
      state: 'state-1',
      codeChallenge: 'challenge-1',
      loginHint: 'anna+x@example.com',
    });
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect([...url.searchParams].sort()).toEqual([
      ['access_type', 'offline'],
      ['client_id', CLIENT.clientId],
      ['code_challenge', 'challenge-1'],
      ['code_challenge_method', 'S256'],
      ['login_hint', 'anna+x@example.com'],
      ['prompt', 'consent'],
      ['redirect_uri', REDIRECT_URI],
      ['response_type', 'code'],
      ['scope', 'openid email https://mail.google.com/'],
      ['state', 'state-1'],
    ]);
    expect(url.href).not.toContain('SECRET');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('the token request', () => {
  async function requestOf(call: (oauth: GoogleOAuth) => Promise<object>): Promise<Request> {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { oauth, fetchFn } = oauthWith(() => json(SIGN_IN));
    await call(oauth);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe(TOKEN_URL);
    expect(init?.redirect).toBe('error');
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(init?.signal).toBe(timeout.mock.results[0]?.value);
    return new Request(TOKEN_URL, init);
  }

  it('exchanges the code with the PKCE verifier', async () => {
    const request = await requestOf((oauth) => oauth.exchange(CODE_REQUEST));
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toContain('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
      grant_type: 'authorization_code',
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
      code: CODE_REQUEST.code,
      code_verifier: CODE_REQUEST.codeVerifier,
      redirect_uri: REDIRECT_URI,
    });
  });

  it('refreshes with the refresh token', async () => {
    const request = await requestOf((oauth) => oauth.refresh(REFRESH_TOKEN));
    expect(request.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
      grant_type: 'refresh_token',
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
      refresh_token: REFRESH_TOKEN,
    });
  });
});

describe('a good answer', () => {
  it.each(['https://accounts.google.com', 'accounts.google.com'])(
    'gives the tokens and the address of an exchange (iss %s)',
    async (iss) => {
      const { oauth } = oauthWith(() =>
        json({ ...SIGN_IN, id_token: idToken({ ...CLAIMS, iss }) }),
      );
      await expect(oauth.exchange(CODE_REQUEST)).resolves.toEqual({
        accessToken: ACCESS_TOKEN,
        expiresAt: START + 3_599_000,
        refreshToken: REFRESH_TOKEN,
        email: EMAIL,
      });
    },
  );

  it('gives the access token of a refresh', async () => {
    const { oauth } = oauthWith(() => json(ACCESS));
    await expect(oauth.refresh(REFRESH_TOKEN)).resolves.toEqual({
      accessToken: ACCESS_TOKEN,
      expiresAt: START + 3_599_000,
    });
  });

  it('counts the lifetime from before the request, so a slow answer never extends it', async () => {
    let now = START;
    const oauth = new GoogleOAuth(
      CLIENT,
      () => {
        now += 9000;
        return Promise.resolve(json(ACCESS));
      },
      () => now,
    );
    expect((await oauth.refresh(REFRESH_TOKEN)).expiresAt).toBe(START + 3_599_000);
  });
});

describe('a failed request', () => {
  const html = (status: number) => (): Response =>
    new Response('<html>SECRET-body</html>', { status });
  const refused = (error: string, status: number) => (): Response =>
    json({ error, error_description: 'SECRET-description' }, status);

  it.each<[string, () => Response | Promise<Response>, GoogleErrorReason]>([
    ['invalid_grant', refused('invalid_grant', 400), 'invalid_grant'],
    ['invalid_client', refused('invalid_client', 401), 'client'],
    ['deleted_client', refused('deleted_client', 401), 'client'],
    ['unauthorized_client', refused('unauthorized_client', 401), 'client'],
    ['another error code', refused('invalid_request', 400), 'invalid_response'],
    ['an error name every object has', refused('constructor', 400), 'invalid_response'],
    [
      'an error that is not a string',
      () => json({ error: { code: 400 } }, 400),
      'invalid_response',
    ],
    ['an HTML 404', html(404), 'invalid_response'],
    ['an HTML 502', html(502), 'unavailable'],
    ['a 500 that names invalid_grant', refused('invalid_grant', 500), 'unavailable'],
    ['a 429 that names invalid_grant', refused('invalid_grant', 429), 'unavailable'],
    ['a 503 without a body', () => new Response(null, { status: 503 }), 'unavailable'],
    [
      'a network failure',
      () => Promise.reject(new TypeError('fetch failed', { cause: new Error('SECRET-cause') })),
      'unavailable',
    ],
    [
      'a timeout',
      () => Promise.reject(new DOMException('SECRET-timeout', 'TimeoutError')),
      'unavailable',
    ],
    ['an HTML 200', html(200), 'invalid_response'],
    ['an empty 200', () => new Response(null, { status: 200 }), 'invalid_response'],
    ['a 200 with an error in it', refused('invalid_grant', 200), 'invalid_response'],
    ['a body that is not UTF-8', () => new Response(Buffer.from([0xff])), 'invalid_response'],
    ['a missing access token', () => json({ expires_in: 3599 }), 'invalid_response'],
    ['an empty access token', () => json({ ...ACCESS, access_token: '' }), 'invalid_response'],
    ['a lifetime of zero', () => json({ ...ACCESS, expires_in: 0 }), 'invalid_response'],
  ])('classifies %s', async (_case, respond, reason) => {
    expect(await refreshReason(respond)).toBe(reason);
    expect(await exchangeReason(respond)).toBe(reason);
  });

  it('takes a body of 64 KiB and refuses one byte more', async () => {
    const text = JSON.stringify(ACCESS);
    const { oauth } = oauthWith(() => new Response(text.padEnd(65_536)));
    await expect(oauth.refresh(REFRESH_TOKEN)).resolves.toMatchObject({
      accessToken: ACCESS_TOKEN,
    });
    expect(await refreshReason(() => new Response(text.padEnd(65_537)))).toBe('invalid_response');
  });
});

describe('an exchange that must not be saved', () => {
  const withClaims = (change: object) => (): Response =>
    json({ ...SIGN_IN, id_token: idToken({ ...CLAIMS, ...change }) });
  const withAnswer = (change: object) => (): Response => json({ ...SIGN_IN, ...change });

  it.each<[string, () => Response, GoogleErrorReason]>([
    ['no refresh token', withAnswer({ refresh_token: undefined }), 'no_refresh_token'],
    ['no mail scope', withAnswer({ scope: 'openid email' }), 'scope_missing'],
    ['a longer scope', withAnswer({ scope: `openid ${MAIL_SCOPE}x` }), 'scope_missing'],
    ['no scope field', withAnswer({ scope: undefined }), 'invalid_response'],
    ['no ID token', withAnswer({ id_token: undefined }), 'invalid_response'],
    ['an ID token of one part', withAnswer({ id_token: 'SECRET' }), 'invalid_response'],
    ['an ID token that is not JSON', withAnswer({ id_token: 'a.SECRET.c' }), 'invalid_response'],
    ['another audience', withClaims({ aud: 'client-2.example.com' }), 'invalid_response'],
    ['another issuer', withClaims({ iss: 'https://example.com' }), 'invalid_response'],
    ['an ID token that expires now', withClaims({ exp: START / 1000 }), 'invalid_response'],
    ['no address', withClaims({ email: undefined }), 'invalid_response'],
    ['an unverified address', withClaims({ email_verified: false }), 'email_unverified'],
    ['no word on verification', withClaims({ email_verified: undefined }), 'email_unverified'],
  ])('refuses %s', async (_case, respond, reason) => {
    expect(await exchangeReason(respond)).toBe(reason);
  });
});

/** The real fetch against a local server: a mock would only show what the mock does. */
describe('with the real fetch', () => {
  let server: Server | undefined;

  async function localFetch(listener: RequestListener): Promise<typeof fetch> {
    const started = createServer(listener);
    server = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
    const address = started.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    return (_input, init) => fetch(`http://127.0.0.1:${String(address.port)}/token`, init);
  }

  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  it('stops at the time limit while the body is still arriving', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const local = await localFetch((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"access_token":');
    });
    let answered = false;
    const oauth = new GoogleOAuth(
      CLIENT,
      async (input, init) => {
        const response = await local(input, init);
        answered = true;
        setImmediate(() => {
          controller.abort(new DOMException('timed out', 'TimeoutError'));
        });
        return response;
      },
      () => START,
    );
    expect(await reasonOf(oauth.refresh(REFRESH_TOKEN))).toBe('unavailable');
    expect(answered).toBe(true);
  });

  it('does not follow a redirect, so the secrets go nowhere else', async () => {
    const paths: (string | undefined)[] = [];
    const local = await localFetch((req, res) => {
      paths.push(req.url);
      res.writeHead(307, { location: '/elsewhere' }).end();
    });
    const oauth = new GoogleOAuth(CLIENT, local, () => START);
    expect(await reasonOf(oauth.refresh(REFRESH_TOKEN))).toBe('unavailable');
    expect(paths).toEqual(['/token']);
  });
});

describe('sameMailbox', () => {
  it.each([
    ['anna@example.com', 'Anna@Example.COM'],
    ['anna.kiss@gmail.com', 'annakiss@gmail.com'],
    ['A.n.n.a@gmail.com', 'anna@googlemail.com'],
    ['anna@googlemail.com', 'anna@GMAIL.com'],
  ])('%s and %s are one mailbox', (a, b) => {
    expect(sameMailbox(a, b)).toBe(true);
    expect(sameMailbox(b, a)).toBe(true);
  });

  it.each([
    ['anna@example.com', 'bela@example.com'],
    ['anna.kiss@example.com', 'annakiss@example.com'],
    ['anna@gmail.com', 'anna@example.com'],
    ['anna+x@gmail.com', 'anna@gmail.com'],
    ['anna@gmail.com.example.org', 'anna@gmail.com'],
    ['anna@mail.gmail.com', 'anna@gmail.com'],
    ['anna', 'anna@gmail.com'],
  ])('%s and %s are two mailboxes', (a, b) => {
    expect(sameMailbox(a, b)).toBe(false);
    expect(sameMailbox(b, a)).toBe(false);
  });
});
