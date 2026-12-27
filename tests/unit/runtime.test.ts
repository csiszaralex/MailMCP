import { describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/auth/password.js';
import {
  DEFAULT_ADMIN_PORT,
  DEFAULT_PORT,
  isLoopbackHost,
  loadHealthTarget,
  loadRuntime,
  parseDataKey,
  parseDebug,
  parsePort,
} from '../../src/config/runtime.js';
import { MailError } from '../../src/errors.js';
import { DATA_KEY_BYTES } from '../../src/store/secret-box.js';

const HASH = hashPassword('correct horse battery staple');
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const DATA_KEY = Buffer.alloc(DATA_KEY_BYTES, 7).toString('base64');

const BASE = {
  MAILMCP_PUBLIC_URL: 'http://127.0.0.1:8787',
  MAILMCP_ADMIN_PASSWORD_HASH: HASH,
  MAILMCP_TOTP_SECRET: SECRET,
  MAILMCP_DATA_KEY: DATA_KEY,
};

function failure(env: Record<string, string | undefined>): MailError {
  try {
    loadRuntime(env);
  } catch (err) {
    if (err instanceof MailError) return err;
    throw err;
  }
  throw new Error('loadRuntime did not throw');
}

/** A config_invalid error that names the variable. */
function expectEnvError(parse: () => void, variable: string): void {
  expect(parse).toThrow(
    expect.objectContaining({
      code: 'config_invalid',
      message: expect.stringContaining(variable) as string,
    }) as Error,
  );
}

describe('parsePort', () => {
  it('defaults when unset and accepts a valid port', () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(parsePort('9000')).toBe(9000);
  });

  it('rejects anything but an integer from 1 to 65535', () => {
    for (const bad of ['', 'abc', '0', '65536', '80.5', ' 80', '-1']) {
      expectEnvError(() => parsePort(bad), 'MAILMCP_PORT');
    }
  });
});

describe('parseDebug', () => {
  it('is off when unset or 0 and on for 1', () => {
    expect(parseDebug(undefined)).toBe(false);
    expect(parseDebug('0')).toBe(false);
    expect(parseDebug('1')).toBe(true);
  });

  it('rejects anything else', () => {
    for (const bad of ['yes', '', 'true', '2', ' 1']) {
      expectEnvError(() => parseDebug(bad), 'MAILMCP_DEBUG');
    }
  });
});

describe('loadRuntime', () => {
  it('applies the defaults', () => {
    const config = loadRuntime(BASE);
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(8787);
    expect(config.dataDir).toBe('./data');
    expect(config.accountsFile).toBe('accounts.yaml');
    expect(config.dataKey).toEqual(Buffer.alloc(DATA_KEY_BYTES, 7));
    expect(config.behindProxy).toBe(false);
    expect(config.debug).toBe(false);
    expect(config.publicUrl.origin).toBe('http://127.0.0.1:8787');
    expect(config.totpSecret.length).toBe(20);
    expect(config.passwordHash.salt.length).toBeGreaterThan(0);
  });

  it('reads the optional variables', () => {
    const config = loadRuntime({
      ...BASE,
      MAILMCP_HOST: '0.0.0.0',
      MAILMCP_PORT: '9000',
      MAILMCP_DATA_DIR: '/var/lib/mailmcp',
      MAILMCP_ACCOUNTS_FILE: '/config/accounts.yaml',
      MAILMCP_BEHIND_PROXY: '1',
    });
    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(9000);
    expect(config.dataDir).toBe('/var/lib/mailmcp');
    expect(config.accountsFile).toBe('/config/accounts.yaml');
    expect(config.behindProxy).toBe(true);
  });

  it('takes an empty accounts file variable as unset', () => {
    // An empty path would not exist, and the server would start without accounts.
    expect(loadRuntime({ ...BASE, MAILMCP_ACCOUNTS_FILE: '' }).accountsFile).toBe('accounts.yaml');
  });

  it('requires MAILMCP_DATA_KEY and never quotes it', () => {
    for (const missing of [undefined, '']) {
      const err = failure({ ...BASE, MAILMCP_DATA_KEY: missing });
      expect(err.code).toBe('config_invalid');
      expect(err.message).toBe('MAILMCP_DATA_KEY is required.');
    }
    const short = DATA_KEY.slice(4);
    const err = failure({ ...BASE, MAILMCP_DATA_KEY: short });
    expect(err.message).toContain('MAILMCP_DATA_KEY must be 32 bytes in base64.');
    expect(err.message).not.toContain(short);
  });

  it('rejects a missing or empty public url and names the variable', () => {
    const rest = { ...BASE, MAILMCP_PUBLIC_URL: undefined };
    expect(failure(rest).code).toBe('config_invalid');
    expect(failure(rest).message).toContain('MAILMCP_PUBLIC_URL');
    expect(failure({ ...BASE, MAILMCP_PUBLIC_URL: '' }).message).toContain('MAILMCP_PUBLIC_URL');
  });

  it('allows http only on loopback', () => {
    expect(failure({ ...BASE, MAILMCP_PUBLIC_URL: 'http://mail.example.com' }).message).toContain(
      'MAILMCP_PUBLIC_URL',
    );
    expect(
      loadRuntime({ ...BASE, MAILMCP_PUBLIC_URL: 'https://mail.example.com' }).publicUrl.href,
    ).toBe('https://mail.example.com/');
    expect(
      loadRuntime({ ...BASE, MAILMCP_PUBLIC_URL: 'http://localhost:8787' }).publicUrl.origin,
    ).toBe('http://localhost:8787');
    // The SDK refuses an http issuer on [::1], so the start-up must refuse it first.
    expect(failure({ ...BASE, MAILMCP_PUBLIC_URL: 'http://[::1]:8787' }).message).toContain(
      'MAILMCP_PUBLIC_URL',
    );
    expect(
      loadRuntime({ ...BASE, MAILMCP_PUBLIC_URL: 'https://[::1]:8787' }).publicUrl.origin,
    ).toBe('https://[::1]:8787');
  });

  it('rejects other schemes and unparsable urls', () => {
    for (const url of ['ftp://x.example', 'not a url', 'x.example']) {
      expect(failure({ ...BASE, MAILMCP_PUBLIC_URL: url }).message).toContain('MAILMCP_PUBLIC_URL');
    }
  });

  it('rejects a path, query, fragment or credentials in the public url', () => {
    for (const url of [
      'https://x.example/mcp',
      'https://x.example/?a=1',
      'https://x.example/#frag',
      'https://user@x.example/',
      'https://user:pw@x.example/',
    ]) {
      const err = failure({ ...BASE, MAILMCP_PUBLIC_URL: url });
      expect(err.code).toBe('config_invalid');
      expect(err.message).toContain('MAILMCP_PUBLIC_URL');
      expect(err.message).not.toContain(url);
    }
  });

  it('accepts a trailing slash and stores the origin only', () => {
    const config = loadRuntime({ ...BASE, MAILMCP_PUBLIC_URL: 'https://x.example/' });
    expect(config.publicUrl.origin).toBe('https://x.example');
    expect(config.publicUrl.pathname).toBe('/');
  });

  it('rejects a missing or invalid password hash without echoing it', () => {
    const rest = { ...BASE, MAILMCP_ADMIN_PASSWORD_HASH: undefined };
    expect(failure(rest).message).toContain('MAILMCP_ADMIN_PASSWORD_HASH');
    const bad = '$argon2id$not-a-real-hash-value';
    const err = failure({ ...BASE, MAILMCP_ADMIN_PASSWORD_HASH: bad });
    expect(err.message).toContain('MAILMCP_ADMIN_PASSWORD_HASH');
    expect(err.message).not.toContain(bad);
  });

  it('rejects a missing, invalid or short totp secret without echoing it', () => {
    const rest = { ...BASE, MAILMCP_TOTP_SECRET: undefined };
    expect(failure(rest).message).toContain('MAILMCP_TOTP_SECRET');
    const invalid = 'not*base32!secret';
    const invalidErr = failure({ ...BASE, MAILMCP_TOTP_SECRET: invalid });
    expect(invalidErr.message).toContain('MAILMCP_TOTP_SECRET');
    expect(invalidErr.message).not.toContain(invalid);
    const short = 'GEZDGNBVGY3TQOJ';
    const shortErr = failure({ ...BASE, MAILMCP_TOTP_SECRET: short });
    expect(shortErr.message).toContain('MAILMCP_TOTP_SECRET');
    expect(shortErr.message).not.toContain(short);
  });

  it('rejects an invalid behind-proxy flag', () => {
    expect(failure({ ...BASE, MAILMCP_BEHIND_PROXY: 'yes' }).message).toContain(
      'MAILMCP_BEHIND_PROXY',
    );
    expect(loadRuntime({ ...BASE, MAILMCP_BEHIND_PROXY: '0' }).behindProxy).toBe(false);
  });

  it('rejects a bad port or debug flag', () => {
    expect(failure({ ...BASE, MAILMCP_PORT: 'abc' }).message).toContain('MAILMCP_PORT');
    expect(failure({ ...BASE, MAILMCP_DEBUG: 'yes' }).message).toContain('MAILMCP_DEBUG');
  });

  it('allows debug only when both the public url and the host are loopback (D25, D30)', () => {
    expect(loadRuntime({ ...BASE, MAILMCP_DEBUG: '1' }).debug).toBe(true);
    const publicErr = failure({
      ...BASE,
      MAILMCP_PUBLIC_URL: 'https://mail.example.com',
      MAILMCP_DEBUG: '1',
    });
    expect(publicErr.code).toBe('config_invalid');
    expect(publicErr.message).toContain('D25');
    expect(publicErr.message).toContain('the protocol debug log only runs locally');
    const hostErr = failure({ ...BASE, MAILMCP_HOST: '0.0.0.0', MAILMCP_DEBUG: '1' });
    expect(hostErr.message).toContain('D25');
    expect(hostErr.message).toContain('the protocol debug log only runs locally');
  });
});

describe('loadRuntime with an admin interface', () => {
  const ADMIN = { ...BASE, MAILMCP_ADMIN_URL: 'https://admin.example.com' };

  it('has none without MAILMCP_ADMIN_URL and then ignores the port', () => {
    expect(loadRuntime(BASE).admin).toBeUndefined();
    for (const url of [undefined, '']) {
      const env = { ...BASE, MAILMCP_ADMIN_URL: url, MAILMCP_ADMIN_PORT: 'abc' };
      expect(loadRuntime(env).admin).toBeUndefined();
    }
  });

  it('reads the url and the port', () => {
    expect(loadRuntime(ADMIN).admin).toEqual({
      url: new URL('https://admin.example.com'),
      port: DEFAULT_ADMIN_PORT,
    });
    expect(DEFAULT_ADMIN_PORT).toBe(8788);
    expect(loadRuntime({ ...ADMIN, MAILMCP_ADMIN_PORT: '9001' }).admin?.port).toBe(9001);
  });

  it('holds the url to the rules of the public one and names its own variable', () => {
    for (const url of [
      'http://admin.example.com',
      'http://[::1]:8788',
      'not a url',
      'https://admin.example.com/admin',
      'https://user:pw@admin.example.com',
    ]) {
      const { code, message } = failure({ ...BASE, MAILMCP_ADMIN_URL: url });
      expect(code).toBe('config_invalid');
      expect(message).toMatch(/^MAILMCP_ADMIN_URL must /);
      expect(message).not.toContain('MAILMCP_PUBLIC_URL');
      expect(message).not.toContain(url);
    }
    expect(failure({ ...ADMIN, MAILMCP_ADMIN_PORT: 'abc' }).message).toMatch(
      /^MAILMCP_ADMIN_PORT must be an integer/,
    );
  });

  it('refuses the host name of the public side; on loopback another port is enough', () => {
    const sameName =
      'MAILMCP_ADMIN_URL must have another host name than MAILMCP_PUBLIC_URL (on loopback another port is enough).';
    for (const [publicUrl, url] of [
      ['https://mail.example.com', 'https://mail.example.com'],
      ['https://mail.example.com', 'https://mail.example.com:8443'],
      ['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
      ['http://127.0.0.1:8787', 'https://127.0.0.1:8787/'],
    ]) {
      const env = { ...BASE, MAILMCP_PUBLIC_URL: publicUrl, MAILMCP_ADMIN_URL: url };
      expect(failure(env).message).toBe(sameName);
    }
    const local = 'http://127.0.0.1:8788';
    expect(loadRuntime({ ...BASE, MAILMCP_ADMIN_URL: local }).admin?.url.origin).toBe(local);
  });

  it('refuses the port of the public side', () => {
    const samePort = 'MAILMCP_ADMIN_PORT must be another port than MAILMCP_PORT.';
    expect(failure({ ...ADMIN, MAILMCP_ADMIN_PORT: '8787' }).message).toBe(samePort);
    expect(failure({ ...ADMIN, MAILMCP_PORT: '8788' }).message).toBe(samePort);
  });

  it('allows debug only with a loopback admin url too (D25)', () => {
    const local = { ...BASE, MAILMCP_ADMIN_URL: 'http://127.0.0.1:8788', MAILMCP_DEBUG: '1' };
    expect(loadRuntime(local).debug).toBe(true);
    const { message } = failure({ ...ADMIN, MAILMCP_DEBUG: '1' });
    expect(message).toContain('D25');
    expect(message).toContain('MAILMCP_ADMIN_URL');
  });
});

describe('loadRuntime with a Google client', () => {
  const ID = 'MAILMCP_GOOGLE_CLIENT_ID';
  const SECRET_NAME = 'MAILMCP_GOOGLE_CLIENT_SECRET';

  it('reads both variables', () => {
    expect(loadRuntime({ ...BASE, [ID]: 'client-1', [SECRET_NAME]: 'secret-1' }).google).toEqual({
      clientId: 'client-1',
      clientSecret: 'secret-1',
    });
  });

  it('has none when both are unset or empty', () => {
    expect(loadRuntime(BASE).google).toBeUndefined();
    expect(loadRuntime({ ...BASE, [ID]: '', [SECRET_NAME]: '' }).google).toBeUndefined();
  });

  it.each([
    [ID, SECRET_NAME],
    [SECRET_NAME, ID],
  ])('refuses %s alone, naming the missing one and quoting no value', (present, missing) => {
    for (const empty of [undefined, '']) {
      const err = failure({ ...BASE, [present]: 'value-1', [missing]: empty });
      expect(err.code).toBe('config_invalid');
      expect(err.message).toBe(`${missing} is required when ${present} is set.`);
    }
  });
});

describe('isLoopbackHost', () => {
  it('recognises the loopback names', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of ['0.0.0.0', 'mail.example.com', '192.168.1.5', '']) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });
});

describe('parseDataKey', () => {
  /** 0xff bytes encode to slashes, which is where base64 and its url-safe form differ. */
  const encoded = (bytes: number): string => Buffer.alloc(bytes, 0xff).toString('base64');

  it('decodes 32 bytes of base64', () => {
    expect(parseDataKey(encoded(DATA_KEY_BYTES))).toEqual(Buffer.alloc(DATA_KEY_BYTES, 0xff));
  });

  it.each([
    ['an empty value', ''],
    ['31 bytes', encoded(31)],
    ['33 bytes', encoded(33)],
    ['trailing garbage', `${encoded(32)}!`],
    ['a trailing line break', `${encoded(32)}\n`],
    ['a missing padding', encoded(32).replace('=', '')],
    ['the url-safe form', encoded(32).replaceAll('/', '_')],
  ])('refuses %s without quoting it', (_case, text) => {
    expect(() => parseDataKey(text)).toThrow(
      expect.objectContaining({
        code: 'config_invalid',
        message:
          'MAILMCP_DATA_KEY must be 32 bytes in base64. Create one with the data-key command.',
      }) as Error,
    );
  });
});

describe('loadHealthTarget', () => {
  it('connects to the default host and port and sends the public host', () => {
    expect(loadHealthTarget({ MAILMCP_PUBLIC_URL: 'https://mail.example' })).toEqual({
      host: '127.0.0.1',
      port: 8787,
      hostHeader: 'mail.example',
    });
  });

  it('reaches a wildcard listen address through loopback', () => {
    const base = { MAILMCP_PUBLIC_URL: 'https://mail.example', MAILMCP_PORT: '9000' };
    expect(loadHealthTarget({ ...base, MAILMCP_HOST: '0.0.0.0' }).host).toBe('127.0.0.1');
    expect(loadHealthTarget({ ...base, MAILMCP_HOST: '::' }).host).toBe('::1');
    expect(loadHealthTarget({ ...base, MAILMCP_HOST: '10.0.0.5' })).toEqual({
      host: '10.0.0.5',
      port: 9000,
      hostHeader: 'mail.example',
    });
  });

  it('keeps the port of the public url in the host header', () => {
    expect(loadHealthTarget({ MAILMCP_PUBLIC_URL: 'http://127.0.0.1:8787' }).hostHeader).toBe(
      '127.0.0.1:8787',
    );
  });

  it('health needs no data key', () => {
    const base = { MAILMCP_PUBLIC_URL: 'https://mail.example' };
    expect(loadHealthTarget({ ...base, MAILMCP_DATA_KEY: 'not a key' })).toEqual(
      loadHealthTarget(base),
    );
  });

  it('needs no secret but rejects a bad public url or port', () => {
    expect(() => loadHealthTarget({})).toThrow('MAILMCP_PUBLIC_URL is required.');
    expect(() => loadHealthTarget({ MAILMCP_PUBLIC_URL: 'http://mail.example' })).toThrow(
      'must use https',
    );
    expect(() =>
      loadHealthTarget({ MAILMCP_PUBLIC_URL: 'https://mail.example', MAILMCP_PORT: 'x' }),
    ).toThrow(MailError);
  });
});
