import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_CODE_ID,
  CLIENT_IP,
  LOCAL_HOST,
  PASSWORD,
  PUBLIC_URL,
  type TestApp,
} from './auth-fixture.js';
import { ADMIN_URL, cookieOf, createAdminTest, type AdminTest } from './admin-fixture.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CSP =
  "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const STATIC = ['/site.css', '/site.js', '/filter.js', '/google-callback.js', '/favicon.svg'];

const open: TestApp[] = [];

afterEach(() => {
  for (const { db } of open.splice(0)) db.close();
});

function setup(adminUrl?: URL, behindProxy?: boolean): AdminTest {
  const test = createAdminTest(adminUrl, behindProxy);
  open.push(test.main);
  return test;
}

/** Every route a session is needed for, so that one added later is covered here by itself. */
const ROUTES = ((): string[] => {
  const { app, main } = createAdminTest();
  main.db.close();
  const withoutSession = new Set([
    'GET /sign-in',
    'POST /sign-in',
    'POST /language',
    // They answer without a session too, see admin-google.test.ts.
    'GET /google/callback',
    'POST /google/callback',
    ...STATIC.map((path) => `GET ${path}`),
  ]);
  const own = app.routes
    .filter(({ method }) => method !== 'ALL')
    .map(({ method, path }) => `${method} ${path.replace(/:\w+/g, 'x')}`)
    .filter((route) => !withoutSession.has(route));
  return [...new Set([...own, 'GET /unknown', 'POST /unknown', 'GET /mcp', 'GET /language'])];
})();

function split(route: string): { method: string; path: string } {
  const [method = '', path = ''] = route.split(' ');
  return { method, path };
}

async function expectSignedIn(test: AdminTest, cookie: string, yes: boolean): Promise<void> {
  const response = await test.request('/', { cookie });
  expect(response.status).toBe(yes ? 200 : 303);
  if (!yes) expect(response.headers.get('location')).toBe('/sign-in');
}

/** The public sign-in with these credentials; tells whether it was accepted. */
async function publicSignIn(test: AdminTest, totp: string, ip = CLIENT_IP): Promise<string> {
  const { flow } = test.main;
  const started = await flow.start(
    {
      response_type: 'code',
      client_id: CLAUDE_CODE_ID,
      redirect_uri: 'http://127.0.0.1:53124/callback',
      code_challenge: createHash('sha256').update('v'.repeat(43)).digest('base64url'),
      code_challenge_method: 'S256',
      resource: `${PUBLIC_URL.origin}/mcp`,
    },
    ip,
  );
  if (started.kind !== 'login') throw new Error(`The public sign-in gave ${started.kind}.`);
  return flow.complete({ requestId: started.requestId, password: PASSWORD, totp, ip }).kind;
}

describe('admin sign-in', () => {
  it('signs in, sets the cookie and opens the overview; signs out and the cookie is dead', async () => {
    const test = setup();
    const response = await test.post('/sign-in', { password: PASSWORD, totp: test.code() });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    const cookie = cookieOf(response);
    const overview = await test.request('/', { cookie });
    expect(overview.status).toBe(200);
    expect(overview.headers.get('content-type')).toBe('text/html; charset=UTF-8');
    expect(await overview.text()).toContain('action="/sign-out"');

    const out = await test.post('/sign-out', {}, cookie);
    expect(out.status).toBe(303);
    expect(out.headers.get('location')).toBe('/sign-in');
    expect(out.headers.get('set-cookie')).toBe(
      '__Host-mailmcp_admin=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict',
    );
    await expectSignedIn(test, cookie, false);
  });

  it('the cookie has the __Host- prefix and Secure on https, neither on http loopback', async () => {
    const setCookie = async (url: URL): Promise<string | null> => {
      const test = setup(url);
      const response = await test.post('/sign-in', { password: PASSWORD, totp: test.code() });
      return response.headers.get('set-cookie');
    };
    expect(await setCookie(ADMIN_URL)).toMatch(
      /^__Host-mailmcp_admin=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict$/,
    );
    expect(await setCookie(new URL('http://127.0.0.1:8788'))).toMatch(
      /^mailmcp_admin=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict$/,
    );
  });

  it('a new sign-in gives a new id and ends the old session; a made-up id is never taken over', async () => {
    const test = setup();
    const first = await test.signIn();
    test.main.advance(30_000);
    const again = await test.post('/sign-in', { password: PASSWORD, totp: test.code() }, first);
    const second = cookieOf(again);
    expect(second).not.toBe(first);
    await expectSignedIn(test, first, false);
    await expectSignedIn(test, second, true);

    const planted = `__Host-mailmcp_admin=${'a'.repeat(43)}`;
    test.main.advance(30_000);
    await test.post('/sign-in', { password: PASSWORD, totp: test.code() }, planted);
    await expectSignedIn(test, planted, false);
  });

  it('shows the form, and leads on to the overview when already signed in', async () => {
    const test = setup();
    const form = await test.request('/sign-in');
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('name="totp"');
    const signedIn = await test.request('/sign-in', { cookie: await test.signIn() });
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get('location')).toBe('/');
  });

  it('refuses wrong credentials without a session, and a failed try keeps the old one', async () => {
    const test = setup();
    const cookie = await test.signIn();
    const response = await test.post('/sign-in', { password: 'wrong', totp: '000000' }, cookie);
    expect(response.status).toBe(422);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.text()).toContain('class="error"');
    await expectSignedIn(test, cookie, true);
    // Missing fields are wrong credentials too.
    expect((await test.post('/sign-in', {})).status).toBe(422);
  });

  it('ends a session after 30 idle minutes and after 12 hours of use', async () => {
    const test = setup();
    const idle = await test.signIn();
    test.main.advance(30 * MINUTE - 1);
    await expectSignedIn(test, idle, true);
    test.main.advance(30 * MINUTE);
    await expectSignedIn(test, idle, false);

    const used = await test.signIn();
    for (let at = 0; at < 12 * HOUR - 20 * MINUTE; at += 20 * MINUTE) {
      test.main.advance(20 * MINUTE);
      await expectSignedIn(test, used, true);
    }
    test.main.advance(20 * MINUTE);
    await expectSignedIn(test, used, false);
  });

  it('a static file does not keep a session alive', async () => {
    const test = setup();
    const cookie = await test.signIn();
    test.main.advance(20 * MINUTE);
    await test.request('/site.css', { cookie });
    test.main.advance(10 * MINUTE);
    await expectSignedIn(test, cookie, false);
  });

  it('a code used on the public sign-in is refused here, and the other way round', async () => {
    const test = setup();
    const first = test.code();
    expect(await publicSignIn(test, first)).toBe('redirect');
    expect((await test.post('/sign-in', { password: PASSWORD, totp: first })).status).toBe(422);
    test.main.advance(30_000);
    const second = test.code();
    expect((await test.post('/sign-in', { password: PASSWORD, totp: second })).status).toBe(303);
    expect(await publicSignIn(test, second)).toBe('login');
  });

  it('five failures here ban the address on the public sign-in too; twenty there do not slow this one', async () => {
    const test = setup();
    for (let i = 0; i < 5; i += 1) await test.post('/sign-in', { password: 'wrong', totp: '' });
    expect(await publicSignIn(test, test.code())).toBe('blocked');
    const banned = await test.post('/sign-in', { password: PASSWORD, totp: test.code() });
    expect(banned.status).toBe(429);
    expect(banned.headers.get('retry-after')).toBe('900');

    for (let i = 0; i < 20; i += 1) await publicSignIn(test, '', `198.51.100.${String(i)}`);
    // The first check at the threshold is let through, the next one has to wait.
    expect(await publicSignIn(test, '', '192.0.2.1')).toBe('login');
    expect(await publicSignIn(test, '', '192.0.2.2')).toBe('blocked');
    test.setIp('192.0.2.3');
    for (let i = 0; i < 3; i += 1) {
      expect((await test.post('/sign-in', { password: 'wrong', totp: '' })).status).toBe(422);
    }
    expect((await test.post('/sign-in', { password: PASSWORD, totp: test.code() })).status).toBe(
      303,
    );
  });

  it('behind the proxy logs and bans the address the proxy added, not the one the client sent', async () => {
    const test = setup(ADMIN_URL, true);
    const signIn = async (forwardedFor: string, password: string): Promise<number> => {
      const form = { password, totp: test.code() };
      const headers = { 'x-forwarded-for': forwardedFor };
      return (await test.request('/sign-in', { form, headers })).status;
    };
    // A new made-up address in front of the real one each time does not avoid the ban.
    for (let i = 0; i < 5; i += 1) {
      expect(await signIn(`192.0.2.${String(i)}, 198.51.100.1`, 'wrong')).toBe(422);
    }
    expect(await signIn('192.0.2.9, 198.51.100.1', PASSWORD)).toBe(429);
    expect(await signIn('198.51.100.1, 198.51.100.2', PASSWORD)).toBe(303);
    expect(test.records).toEqual([
      ...Array.from({ length: 5 }, () => ({ event: 'admin_login_failed', ip: '198.51.100.1' })),
      { event: 'admin_login_blocked', ip: '198.51.100.1' },
      { event: 'admin_login_ok', ip: '198.51.100.2' },
    ]);
  });

  it('without a proxy ignores X-Forwarded-For', async () => {
    const test = setup();
    const headers = { 'x-forwarded-for': '198.51.100.1' };
    await test.request('/sign-in', { form: { password: 'wrong' }, headers });
    expect(test.records).toEqual([{ event: 'admin_login_failed', ip: CLIENT_IP }]);
  });

  it('logs a sign-in without password and code', async () => {
    const test = setup();
    const totp = test.code();
    await test.post('/sign-in', { password: 'invented wrong one', totp });
    const response = await test.post('/sign-in', { password: PASSWORD, totp });
    await test.post('/sign-out', {}, cookieOf(response));
    for (let i = 0; i < 6; i += 1) await test.post('/sign-in', { password: 'wrong', totp });
    // Whole records, so nothing else can be in them.
    const event = (name: string): object => ({ event: `admin_${name}`, ip: CLIENT_IP });
    expect(test.records).toEqual([
      event('login_failed'),
      event('login_ok'),
      event('logout'),
      ...Array.from({ length: 5 }, () => event('login_failed')),
      event('login_blocked'),
    ]);
  });
});

describe('admin request protection', () => {
  it.each(ROUTES)('%s without a session changes nothing and goes to sign-in', async (route) => {
    const test = setup();
    const { method, path } = split(route);
    const before = test.main.registry.current();
    for (const cookie of [undefined, '__Host-mailmcp_admin=x', 'mailmcp_admin=x']) {
      const response = await test.request(path, { method, cookie });
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/sign-in');
      expect(await response.text()).toBe('');
    }
    expect(test.main.registry.current()).toBe(before);
    expect(test.records).toEqual([]);
  });

  it('covers the routes there are', () => {
    expect(ROUTES).toEqual(expect.arrayContaining(['GET /', 'POST /sign-out']));
  });

  it('refuses another Host, also with the right name and another port', async () => {
    const test = setup();
    const cookie = await test.signIn();
    const hosts = [
      undefined,
      LOCAL_HOST,
      'evil.example',
      'admin.example.com:8788',
      'admin.example.com.evil.example',
    ];
    for (const host of hosts) {
      for (const path of ['/', '/sign-in', ...STATIC]) {
        const response = await test.request(path, { cookie, headers: { host } });
        expect(response.status).toBe(421);
        expect(await response.text()).toBe('');
      }
    }
    const local = setup(new URL('http://127.0.0.1:8788'));
    const other = await local.request('/sign-in', { headers: { host: '127.0.0.1:8787' } });
    expect(other.status).toBe(421);
  });

  it.each([
    ['missing', undefined],
    ['null', 'null'],
    ['https://evil.example', 'https://evil.example'],
    ['the public origin', PUBLIC_URL.origin],
    ['the http form of its own', 'http://admin.example.com'],
    ['its own with another port', 'https://admin.example.com:8443'],
  ])('refuses a POST with Origin %s', async (_, origin) => {
    const test = setup();
    const cookie = await test.signIn();
    const headers = { origin };
    const signIn = { password: PASSWORD, totp: test.code() };
    for (const [path, form] of [
      ['/sign-in', signIn],
      ['/sign-out', {}],
      ['/language', { lang: 'en', back: '/' }],
    ] as const) {
      const response = await test.request(path, { form, cookie, headers });
      expect(response.status).toBe(403);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    await expectSignedIn(test, cookie, true);
  });

  it('takes only a form, once per field and up to 64 KiB', async () => {
    const test = setup();
    const send = async (body: string, type = 'application/x-www-form-urlencoded') => {
      const response = await test.app.fetch(
        new Request(`http://${ADMIN_URL.host}/language`, {
          method: 'POST',
          headers: { host: ADMIN_URL.host, origin: ADMIN_URL.origin, 'content-type': type },
          body,
        }),
      );
      return response.status;
    };
    expect(await send('lang=en&back=/')).toBe(303);
    // As fetch sends a URLSearchParams.
    expect(await send('lang=en', 'application/x-www-form-urlencoded;charset=UTF-8')).toBe(303);
    for (const type of ['text/plain', 'application/json', 'multipart/form-data; boundary=x']) {
      expect(await send('lang=en', type)).toBe(415);
    }
    expect(await send('lang=en&lang=hu')).toBe(400);
    const limit = 64 * 1024;
    expect(await send(`x=${'a'.repeat(limit - 2)}`)).toBe(303);
    expect(await send(`x=${'a'.repeat(limit - 1)}`)).toBe(413);
  });

  it('answers any other method with 405', async () => {
    const test = setup();
    const cookie = await test.signIn();
    for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const response = await test.request('/', { method, cookie });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD, POST');
    }
  });

  it('every response has the security headers, also redirects and errors', async () => {
    const test = setup();
    const cookie = await test.signIn();
    vi.spyOn(test.credentials, 'check').mockImplementationOnce(() => {
      throw new Error('invented');
    });
    const responses: [number, Response][] = [
      [200, await test.request('/', { cookie })],
      [200, await test.request('/', { cookie, method: 'HEAD' })],
      [200, await test.request('/sign-in')],
      [200, await test.request('/site.js')],
      [303, await test.request('/')],
      [303, await test.post('/language', { lang: 'en', back: '/' })],
      [404, await test.request('/unknown', { cookie })],
      [404, await test.post('/unknown', {}, cookie)],
      [405, await test.request('/', { method: 'PUT' })],
      [421, await test.request('/', { headers: { host: 'evil.example' } })],
      [403, await test.request('/sign-in', { form: {}, headers: { origin: 'null' } })],
      [415, await test.request('/sign-in', { form: {}, headers: { 'content-type': 'a/b' } })],
      [413, await test.post('/sign-in', { password: 'a'.repeat(70_000) })],
      [500, await test.post('/sign-in', { password: PASSWORD, totp: test.code() })],
      [422, await test.post('/sign-in', { password: 'wrong', totp: '' })],
    ];
    for (const [status, { status: actual, headers }] of responses) {
      expect(actual).toBe(status);
      expect(headers.get('content-security-policy')).toBe(CSP);
      expect(headers.get('cache-control')).toBe('no-store');
      expect(headers.get('referrer-policy')).toBe('same-origin');
      expect(headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('answers an unexpected error with 500 and logs its class only', async () => {
    const test = setup();
    vi.spyOn(test.credentials, 'check').mockImplementationOnce(() => {
      throw new TypeError('secret detail');
    });
    const response = await test.post('/sign-in', { password: PASSWORD, totp: '' });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Internal error');
    expect(test.httpErrors).toEqual([
      {
        event: 'http_error',
        error: { name: 'TypeError', code: null, responseStatus: null, serverResponseCode: null },
      },
    ]);
  });

  it('the two apps share no route', async () => {
    const test = setup();
    const cookie = await test.signIn();
    for (const path of [
      '/mcp',
      '/mcp/a',
      '/authorize',
      '/token',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      for (const method of ['GET', 'POST']) {
        expect((await test.request(path, { cookie, method })).status).toBe(404);
      }
    }
    const { origin } = PUBLIC_URL;
    for (const path of ['/', '/sign-in', '/sign-out', '/language', '/accounts/new', ...STATIC]) {
      for (const method of ['GET', 'POST']) {
        const response = await test.main.fetch(`${origin}${path}`, { method, headers: { cookie } });
        expect(response.status).toBe(404);
      }
    }
  });
});

describe('admin pages and files', () => {
  it('serves the static files without a session', async () => {
    const test = setup();
    for (const [name, type] of [
      ['site.css', 'text/css; charset=utf-8'],
      ['site.js', 'text/javascript; charset=utf-8'],
      ['google-callback.js', 'text/javascript; charset=utf-8'],
      ['favicon.svg', 'image/svg+xml'],
    ] as const) {
      const response = await test.request(`/${name}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(type);
      expect(await response.text()).toBe(readFileSync(`src/admin/static/${name}`, 'utf8'));
      const head = await test.request(`/${name}`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-type')).toBe(type);
      expect(await head.text()).toBe('');
    }
  });

  it('serves nothing else from the disk', async () => {
    const test = setup();
    const cookie = await test.signIn();
    for (const path of ['/static/site.css', '/app.ts', '/%2e%2e/app.ts', '/..%2fapp.ts']) {
      expect((await test.request(path, { cookie })).status).toBe(404);
    }
  });

  it('shows the page for a missing address in the chosen language', async () => {
    const test = setup();
    const cookie = await test.signIn();
    const page = async (cookies: string): Promise<string> => {
      const response = await test.request('/unknown?a=1', { cookie: cookies });
      expect(response.status).toBe(404);
      return response.text();
    };
    const hungarian = await page(cookie);
    expect(hungarian).toContain('Ez az oldal nem található');
    expect(hungarian).toContain('name="back" value="/unknown"');
    expect(await page(`${cookie}; lang=en`)).toContain('Nothing here');
  });

  it('takes the theme from its cookie, and only a known one', async () => {
    const test = setup();
    const page = async (cookie?: string): Promise<string> =>
      (await test.request('/sign-in', { cookie })).text();
    expect(await page('theme=dark')).toContain('data-theme="dark"');
    expect(await page('theme=light')).toContain('data-theme="light"');
    expect(await page('theme=other')).not.toMatch(/<html[^>]*data-theme/);
    expect(await page()).not.toMatch(/<html[^>]*data-theme/);
  });

  it('switches the language, also when signed out', async () => {
    const test = setup();
    const english = await test.post('/language', { lang: 'en', back: '/sign-in' });
    expect(english.status).toBe(303);
    expect(english.headers.get('location')).toBe('/sign-in');
    expect(english.headers.get('set-cookie')).toBe(
      'lang=en; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Strict',
    );
    const other = await test.post('/language', { lang: 'x; Domain=example.com', back: '/' });
    expect(cookieOf(other)).toBe('lang=hu');
  });

  it.each([
    ['/accounts/abc?x=1&y=%2F', '/accounts/abc?x=1&y=%2F'],
    ['/%C3%A1#part', '/%C3%A1'],
    ['', '/'],
    ['accounts', '/'],
    ['//evil.example', '/'],
    ['//evil.example/accounts', '/'],
    ['/\\evil.example', '/'],
    ['\\\\evil.example', '/'],
    ['/\t/evil.example', '/'],
    ['/\n/evil.example', '/'],
    ['\t//evil.example', '/'],
    ['/.//evil.example', '/'],
    ['/%2e//evil.example', '/'],
    ['/x/..//evil.example', '/'],
    ['///evil.example', '/'],
    ['//admin.example.com//evil.example', '/'],
    ['https://evil.example/', '/'],
    ['https://admin.example.com/accounts', '/'],
    ['javascript:alert(1)', '/'],
    ['//[', '/'],
  ])('the language switch goes back from %j to %s', async (back, location) => {
    const response = await setup().post('/language', { lang: 'en', back });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(location);
  });
});
