import * as z from 'zod';
import type { Clock } from '../auth/tokens.js';
import { parseJsonText } from '../boundary.js';
import type { GoogleClient } from '../config/runtime.js';
import { readLimitedText } from '../limited-text.js';

/** D89: fixed addresses, so no setting can send the client secret or a token elsewhere. */
const AUTHORIZATION_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** The scope IMAP and SMTP need; the owner can refuse it on Google's page (D82). */
const MAIL_SCOPE = 'https://mail.google.com/';
const SCOPES = `openid email ${MAIL_SCOPE}`;

/** D87, D89: the limits of one request; the time covers reading the body too. */
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BYTES = 65_536;

export type GoogleErrorReason =
  /** Google no longer takes the refresh token, or did not take the code. */
  | 'invalid_grant'
  /** Google refused the client id or secret: every Google account is affected (D88). */
  | 'client'
  /** Network failure, timeout, HTTP 429 or 5xx: a later try may work. */
  | 'unavailable'
  | 'invalid_response'
  | 'no_refresh_token'
  | 'scope_missing'
  | 'email_unverified';

const MESSAGES: Readonly<Record<GoogleErrorReason, string>> = {
  invalid_grant: 'Google refused the authorization code or the refresh token.',
  client: 'Google refused the OAuth client.',
  unavailable: 'Google could not be reached or is temporarily unavailable.',
  invalid_response: 'Google gave an unexpected answer.',
  no_refresh_token: 'Google gave no refresh token.',
  scope_missing: 'Access to the mailbox was not granted.',
  email_unverified: 'Google has not verified the email address.',
};

/**
 * The message is a fixed text and there is no `cause`: Google's answer and the request both hold
 * credentials, and neither may reach a log or a page.
 */
export class GoogleError extends Error {
  readonly reason: GoogleErrorReason;

  constructor(reason: GoogleErrorReason) {
    super(MESSAGES[reason]);
    this.name = 'GoogleError';
    this.reason = reason;
  }
}

export interface GoogleAccess {
  accessToken: string;
  /** Milliseconds, on the injected clock. */
  expiresAt: number;
}

export interface GoogleSignIn extends GoogleAccess {
  refreshToken: string;
  /** The verified address of the Google account that signed in. */
  email: string;
}

const CLIENT_ERRORS: ReadonlySet<string> = new Set([
  'invalid_client',
  'deleted_client',
  'unauthorized_client',
]);

const errorSchema = z.object({ error: z.string() });

const accessSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});

const signInSchema = accessSchema.extend({
  refresh_token: z.string().min(1).optional(),
  scope: z.string(),
  id_token: z.string(),
});

const claimsSchema = z.object({
  iss: z.enum(['https://accounts.google.com', 'accounts.google.com']),
  aud: z.string(),
  exp: z.number(),
  email: z.string().min(1),
  email_verified: z.boolean().optional(),
});

/** Outside data by its schema; text that is not JSON or does not fit is an invalid_response. */
function parseAs<T>(schema: z.ZodType<T>, text: string): T {
  let raw;
  try {
    raw = parseJsonText(text);
  } catch {
    throw new GoogleError('invalid_response');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new GoogleError('invalid_response');
  return parsed.data;
}

/** What a refused request means, from the RFC 6749 `error` field of the body. */
function refusal(text: string): GoogleError {
  const { error } = parseAs(errorSchema, text);
  if (error === 'invalid_grant') return new GoogleError('invalid_grant');
  return new GoogleError(CLIENT_ERRORS.has(error) ? 'client' : 'invalid_response');
}

/** A body that arrived but is not UTF-8, unlike the TypeError of a failed fetch. */
function isDecodingError(err: Error): boolean {
  return 'code' in err && err.code === 'ERR_ENCODING_INVALID_ENCODED_DATA';
}

/** Google's authorization and token endpoints (D76, D80, D82, D88, D89). It keeps no state. */
export class GoogleOAuth {
  private readonly client: GoogleClient;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;

  constructor(client: GoogleClient, fetchFn: typeof fetch, clock: Clock) {
    this.client = client;
    this.fetchFn = fetchFn;
    this.clock = clock;
  }

  /** The Google page the browser is sent to. */
  authorizationUrl(request: {
    redirectUri: string;
    state: string;
    codeChallenge: string;
    loginHint: string;
  }): URL {
    const url = new URL(AUTHORIZATION_URL);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.client.clientId,
      redirect_uri: request.redirectUri,
      scope: SCOPES,
      state: request.state,
      code_challenge: request.codeChallenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      // Without it a repeated sign-in would bring no refresh token (D80).
      prompt: 'consent',
      login_hint: request.loginHint,
    }).toString();
    return url;
  }

  /** Redeems the code of a sign-in and checks what must hold before it is saved (D82). */
  async exchange(request: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<GoogleSignIn> {
    const askedAt = this.clock();
    const text = await this.requestToken({
      grant_type: 'authorization_code',
      code: request.code,
      code_verifier: request.codeVerifier,
      redirect_uri: request.redirectUri,
    });
    const answer = parseAs(signInSchema, text);
    if (answer.refresh_token === undefined) throw new GoogleError('no_refresh_token');
    if (!answer.scope.split(' ').includes(MAIL_SCOPE)) throw new GoogleError('scope_missing');
    return {
      ...toAccess(answer, askedAt),
      refreshToken: answer.refresh_token,
      email: this.verifiedEmail(answer.id_token),
    };
  }

  /** A new access token. */
  async refresh(refreshToken: string): Promise<GoogleAccess> {
    const askedAt = this.clock();
    const text = await this.requestToken({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    return toAccess(parseAs(accessSchema, text), askedAt);
  }

  /**
   * The signature is not checked: the token comes straight from Google's token endpoint over TLS,
   * which already proves who sent it (D89). An ID token from anywhere else must not be read here.
   */
  private verifiedEmail(idToken: string): string {
    const payload = Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8');
    const claims = parseAs(claimsSchema, payload);
    if (claims.aud !== this.client.clientId || claims.exp * 1000 <= this.clock()) {
      throw new GoogleError('invalid_response');
    }
    if (claims.email_verified !== true) throw new GoogleError('email_unverified');
    return claims.email;
  }

  /** The body of a 200 answer; anything else throws a GoogleError. */
  private async requestToken(grant: Record<string, string>): Promise<string> {
    let ok: boolean;
    let text: string;
    try {
      const response = await this.fetchFn(TOKEN_URL, {
        method: 'POST',
        // A followed redirect could send the secrets in the body to another address.
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: 'application/json' },
        body: new URLSearchParams({
          client_id: this.client.clientId,
          client_secret: this.client.clientSecret,
          ...grant,
        }),
      });
      // By status alone: the body of such an answer need not be JSON.
      if (response.status === 429 || response.status >= 500) {
        await response.body?.cancel();
        throw new GoogleError('unavailable');
      }
      ok = response.status === 200;
      text = await readLimitedText(response, MAX_BYTES, () => new GoogleError('invalid_response'));
    } catch (err) {
      if (err instanceof GoogleError) throw err;
      const undecodable = err instanceof Error && isDecodingError(err);
      throw new GoogleError(undecodable ? 'invalid_response' : 'unavailable');
    }
    if (!ok) throw refusal(text);
    return text;
  }
}

/** Counted from before the request, so the token is never taken as valid for too long. */
function toAccess(answer: z.infer<typeof accessSchema>, askedAt: number): GoogleAccess {
  return { accessToken: answer.access_token, expiresAt: askedAt + answer.expires_in * 1000 };
}

const GMAIL_DOMAINS: ReadonlySet<string> = new Set(['gmail.com', 'googlemail.com']);

function mailboxKey(address: string): string {
  const lower = address.toLowerCase();
  const at = lower.lastIndexOf('@');
  if (at < 0 || !GMAIL_DOMAINS.has(lower.slice(at + 1))) return lower;
  return `${lower.slice(0, at).replaceAll('.', '')}@gmail.com`;
}

/**
 * Whether two addresses name one mailbox (D82): letter case never counts, and Gmail takes its two
 * domains as one and ignores dots before the @.
 */
export function sameMailbox(a: string, b: string): boolean {
  return mailboxKey(a) === mailboxKey(b);
}
