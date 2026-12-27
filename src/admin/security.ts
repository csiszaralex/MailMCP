import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

/** D70. The pages have no inline script or style, so 'self' is enough. */
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Cache-Control': 'no-store',
  // Not no-referrer: with that a browser sends Origin: null on a form, which requestRules refuses.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

/** Must be the first middleware: then it also covers what the later ones and onError answer. */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(name, value);
};

/**
 * Every request must name exactly the admin host, and every POST must come from the admin origin;
 * a missing Origin is refused too (D70). Together with the SameSite=Strict cookie this stands in for
 * a CSRF token, so no route may change anything on a GET.
 */
export function requestRules(adminUrl: URL): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.header('host') !== adminUrl.host) return c.body(null, 421);
    const { method } = c.req;
    if (method === 'POST') {
      if (c.req.header('origin') !== adminUrl.origin) {
        return c.text("The form must be sent from this server's own page.", 403);
      }
    } else if (method !== 'GET' && method !== 'HEAD') {
      return c.text('Method Not Allowed', 405, { Allow: 'GET, HEAD, POST' });
    }
    await next();
    return undefined;
  };
}

const COOKIE_NAME = 'mailmcp_admin';
const PREFERENCE_MAX_AGE_SECONDS = 365 * 86_400;

/** The cookies the server sets. On https they are Secure; http is only for loopback (D68). */
export class AdminCookies {
  readonly #name: string;
  readonly #options: { path: string; httpOnly: boolean; secure: boolean; sameSite: 'Strict' };

  constructor(adminUrl: URL) {
    const secure = adminUrl.protocol === 'https:';
    // A browser takes the prefix only with Secure, and then no other host can set the cookie.
    this.#name = secure ? `__Host-${COOKIE_NAME}` : COOKIE_NAME;
    this.#options = { path: '/', httpOnly: true, secure, sameSite: 'Strict' };
  }

  sessionId(c: Context): string | undefined {
    return getCookie(c, this.#name);
  }

  setSessionId(c: Context, id: string): void {
    setCookie(c, this.#name, id, this.#options);
  }

  clearSessionId(c: Context): void {
    deleteCookie(c, this.#name, this.#options);
  }

  setLanguage(c: Context, language: string): void {
    setCookie(c, 'lang', language, { ...this.#options, maxAge: PREFERENCE_MAX_AGE_SECONDS });
  }
}
