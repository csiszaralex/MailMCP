import { base32Decode } from '../auth/totp.js';
import { parsePasswordHash, type PasswordHash } from '../auth/password.js';
import { MailError } from '../errors.js';
import { DATA_KEY_BYTES } from '../store/secret-box.js';
import { DEFAULT_DATA_DIR } from '../store/store.js';

type Env = Readonly<Record<string, string | undefined>>;

const MIN_TOTP_SECRET_BYTES = 10;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_ACCOUNTS_FILE = 'accounts.yaml';

export const DEFAULT_PORT = 8787;
export const DEFAULT_ADMIN_PORT = 8788;

/** MAILMCP_PORT or `name`: unset means the default; anything but a decimal 1-65535 stops the start. */
export function parsePort(
  value: string | undefined,
  name = 'MAILMCP_PORT',
  unset = DEFAULT_PORT,
): number {
  if (value === undefined) return unset;
  const port = /^\d{1,5}$/.test(value) ? Number(value) : NaN;
  if (!(port >= 1 && port <= 65535)) {
    throw new MailError(
      'config_invalid',
      `${name} must be an integer from 1 to 65535, got "${value}".`,
    );
  }
  return port;
}

/** MAILMCP_DEBUG: unset or 0 is off, 1 is on; anything else stops the start. */
export function parseDebug(value: string | undefined): boolean {
  if (value === undefined || value === '0') return false;
  if (value === '1') return true;
  throw new MailError('config_invalid', `MAILMCP_DEBUG must be 0 or 1, got "${value}".`);
}

/** The OAuth client of the owner's Google Cloud project (D76). */
export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

export interface RuntimeConfig {
  /** Origin only, e.g. http://127.0.0.1:8787 */
  publicUrl: URL;
  host: string;
  port: number;
  /** The admin interface (D68); undefined means it does not run. */
  admin: { url: URL; port: number } | undefined;
  dataDir: string;
  /** Read at a start until its accounts are imported, which happens once (D57). */
  accountsFile: string;
  behindProxy: boolean;
  debug: boolean;
  passwordHash: PasswordHash;
  totpSecret: Buffer;
  /** Encrypts the mailbox passwords and the Google tokens in the database (D55, D77). */
  dataKey: Buffer;
  /** For Google sign-in (D76); undefined means it is not set up. */
  google: GoogleClient | undefined;
}

/**
 * The loopback host names. `new URL('http://[::1]:8787').hostname` keeps the brackets, while
 * MAILMCP_HOST is written without them, so both spellings count.
 */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname);
}

function invalid(message: string): MailError {
  return new MailError('config_invalid', message);
}

/** An unset or empty variable counts as missing. */
function read(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === '' ? undefined : value;
}

function required(env: Env, name: string): string {
  const value = read(env, name);
  if (value === undefined) throw invalid(`${name} is required.`);
  return value;
}

/**
 * The hosts on which the public URL may use http (D30), and by the same rule the admin URL (D68).
 * Narrower than isLoopbackHost: the MCP SDK's buildOAuthProtectedResourceMetadata accepts an http
 * issuer only on localhost and 127.0.0.1, so http://[::1] would pass here and then fail every
 * request for that metadata.
 */
const HTTP_PUBLIC_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost']);

/**
 * MAILMCP_PUBLIC_URL or `name`. The errors never quote the value: a URL with credentials would print
 * a password.
 */
function parsePublicUrl(text: string, name = 'MAILMCP_PUBLIC_URL'): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid(`${name} must be an absolute URL.`);
  }
  const allowedScheme = HTTP_PUBLIC_HOSTS.has(url.hostname) ? ['http:', 'https:'] : ['https:'];
  if (!allowedScheme.includes(url.protocol)) {
    throw invalid(`${name} must use https (http is allowed only for 127.0.0.1 and localhost).`);
  }
  if (
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw invalid(`${name} must be an origin only: no path, query, fragment or credentials.`);
  }
  return new URL(url.origin);
}

function parseBehindProxy(value: string | undefined): boolean {
  if (value === undefined || value === '0') return false;
  if (value === '1') return true;
  throw invalid(`MAILMCP_BEHIND_PROXY must be 0 or 1, got "${value}".`);
}

/** The errors name the variable only: both values are credentials. */
function parseHash(value: string): PasswordHash {
  try {
    return parsePasswordHash(value);
  } catch {
    throw invalid('MAILMCP_ADMIN_PASSWORD_HASH is not a valid argon2id PHC hash.');
  }
}

function parseTotpSecret(value: string): Buffer {
  let secret: Buffer;
  try {
    secret = base32Decode(value);
  } catch {
    throw invalid('MAILMCP_TOTP_SECRET is not valid base32.');
  }
  if (secret.length < MIN_TOTP_SECRET_BYTES) {
    throw invalid(
      `MAILMCP_TOTP_SECRET must decode to at least ${String(MIN_TOTP_SECRET_BYTES)} bytes.`,
    );
  }
  return secret;
}

/**
 * MAILMCP_DATA_KEY (D55). Buffer.from skips characters that are not base64 and also takes the
 * url-safe form, so only a text that encodes back to itself counts. The error never quotes the value.
 */
export function parseDataKey(text: string): Buffer {
  const key = Buffer.from(text, 'base64');
  if (key.length !== DATA_KEY_BYTES || key.toString('base64') !== text) {
    throw invalid(
      `MAILMCP_DATA_KEY must be ${String(DATA_KEY_BYTES)} bytes in base64. Create one with the data-key command.`,
    );
  }
  return key;
}

/**
 * The admin needs a host name of its own: a reverse proxy routes by name, and cookies ignore the
 * port, so the public side would get the session cookie too (D68, D69). A local run on loopback may
 * use one name with two ports.
 */
function loadAdmin(env: Env, publicUrl: URL, publicPort: number): RuntimeConfig['admin'] {
  const text = read(env, 'MAILMCP_ADMIN_URL');
  if (text === undefined) return undefined;
  const url = parsePublicUrl(text, 'MAILMCP_ADMIN_URL');
  const port = parsePort(read(env, 'MAILMCP_ADMIN_PORT'), 'MAILMCP_ADMIN_PORT', DEFAULT_ADMIN_PORT);
  const sameName = url.hostname === publicUrl.hostname && !isLoopbackHost(url.hostname);
  if (sameName || url.host === publicUrl.host) {
    throw invalid(
      'MAILMCP_ADMIN_URL must have another host name than MAILMCP_PUBLIC_URL (on loopback another port is enough).',
    );
  }
  if (port === publicPort) {
    throw invalid('MAILMCP_ADMIN_PORT must be another port than MAILMCP_PORT.');
  }
  return { url, port };
}

/** Both variables or neither (D76). The errors name the variable only: the secret is a credential. */
function loadGoogle(env: Env): GoogleClient | undefined {
  const idName = 'MAILMCP_GOOGLE_CLIENT_ID';
  const secretName = 'MAILMCP_GOOGLE_CLIENT_SECRET';
  const clientId = read(env, idName);
  const clientSecret = read(env, secretName);
  if (clientId === undefined && clientSecret === undefined) return undefined;
  if (clientId === undefined) throw invalid(`${idName} is required when ${secretName} is set.`);
  if (clientSecret === undefined) throw invalid(`${secretName} is required when ${idName} is set.`);
  return { clientId, clientSecret };
}

export function loadRuntime(env: Env): RuntimeConfig {
  const publicUrl = parsePublicUrl(required(env, 'MAILMCP_PUBLIC_URL'));
  const host = read(env, 'MAILMCP_HOST') ?? DEFAULT_HOST;
  const port = parsePort(read(env, 'MAILMCP_PORT'));
  const admin = loadAdmin(env, publicUrl, port);
  const dataDir = read(env, 'MAILMCP_DATA_DIR') ?? DEFAULT_DATA_DIR;
  const accountsFile = read(env, 'MAILMCP_ACCOUNTS_FILE') ?? DEFAULT_ACCOUNTS_FILE;
  const behindProxy = parseBehindProxy(read(env, 'MAILMCP_BEHIND_PROXY'));
  const debug = parseDebug(read(env, 'MAILMCP_DEBUG'));
  const passwordHash = parseHash(required(env, 'MAILMCP_ADMIN_PASSWORD_HASH'));
  const totpSecret = parseTotpSecret(required(env, 'MAILMCP_TOTP_SECRET'));
  const dataKey = parseDataKey(required(env, 'MAILMCP_DATA_KEY'));
  const google = loadGoogle(env);

  // The admin URL counts too: a public one means a deployment, even behind a loopback MAILMCP_HOST.
  const hosts = [publicUrl.hostname, host, ...(admin === undefined ? [] : [admin.url.hostname])];
  if (debug && !hosts.every(isLoopbackHost)) {
    throw invalid(
      'MAILMCP_DEBUG=1 needs a loopback host in MAILMCP_PUBLIC_URL, MAILMCP_HOST and, if set, MAILMCP_ADMIN_URL: per D25 the protocol debug log only runs locally.',
    );
  }

  return {
    publicUrl,
    host,
    port,
    admin,
    dataDir,
    accountsFile,
    behindProxy,
    debug,
    passwordHash,
    totpSecret,
    dataKey,
    google,
  };
}

/** Where the healthcheck connects (D40). */
export interface HealthTarget {
  host: string;
  port: number;
  /** The Host header: the app answers only to its public host (D30). */
  hostHeader: string;
}

/** A wildcard listen address is not a destination; the server answers on loopback too. */
const WILDCARD_TO_LOOPBACK: ReadonlyMap<string, string> = new Map([
  ['0.0.0.0', '127.0.0.1'],
  ['::', '::1'],
]);

/** Reads only what the healthcheck needs, so it also runs without the secrets. */
export function loadHealthTarget(env: Env): HealthTarget {
  const publicUrl = parsePublicUrl(required(env, 'MAILMCP_PUBLIC_URL'));
  const listen = read(env, 'MAILMCP_HOST') ?? DEFAULT_HOST;
  return {
    host: WILDCARD_TO_LOOPBACK.get(listen) ?? listen,
    port: parsePort(read(env, 'MAILMCP_PORT')),
    hostHeader: publicUrl.host,
  };
}
