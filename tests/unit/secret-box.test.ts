import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MailError } from '../../src/errors.js';
import {
  connectionKeyOf,
  DATA_KEY_BYTES,
  newDataKey,
  type SecretBinding,
  SecretBox,
} from '../../src/store/secret-box.js';
import { SEALED_IN_VERSION_2 } from './store-fixture.js';

const PASSWORD = 'invented pässword 1234';
const BINDING: SecretBinding = {
  key: 'work',
  auth: 'password',
  provider: 'imap',
  username: 'alex@example.com',
  imap: { host: 'imap.example.com', port: 993 },
  smtp: { host: 'smtp.example.com', port: 465 },
};

/** Where the parts of a sealed value start: format byte, iv, tag, ciphertext. */
const IV_AT = 1;
const TAG_AT = 13;
const CIPHERTEXT_AT = 29;

const key = randomBytes(DATA_KEY_BYTES);
const box = new SecretBox(key);

function flipped(sealed: Uint8Array, at: number): Uint8Array {
  const copy = Uint8Array.from(sealed);
  copy[at] = (copy[at] ?? 0) ^ 1;
  return copy;
}

function refusal(sealed: Uint8Array, binding = BINDING, opener = box): MailError {
  try {
    opener.openSecret(sealed, binding);
  } catch (err) {
    if (err instanceof MailError) return err;
    throw err;
  }
  throw new Error('openSecret did not throw');
}

describe('SecretBox secrets', () => {
  it.each([PASSWORD, ''])('opens what it sealed', (password) => {
    expect(box.openSecret(box.sealSecret(password, BINDING), BINDING)).toBe(password);
  });

  it('opens with another instance of the same key', () => {
    const sealed = box.sealSecret(PASSWORD, BINDING);
    expect(new SecretBox(Buffer.from(key)).openSecret(sealed, { ...BINDING })).toBe(PASSWORD);
  });

  it('writes the format byte, iv, tag and ciphertext', () => {
    const sealed = box.sealSecret(PASSWORD, BINDING);
    expect(sealed[0]).toBe(1);
    expect(sealed).toHaveLength(CIPHERTEXT_AT + Buffer.byteLength(PASSWORD));
    expect(Buffer.from(sealed).includes(PASSWORD)).toBe(false);
  });

  it('seals the same password differently each time', () => {
    const first = box.sealSecret(PASSWORD, BINDING);
    const second = box.sealSecret(PASSWORD, BINDING);
    expect(Buffer.from(first).equals(second)).toBe(false);
    expect(connectionKeyOf(first)).not.toBe(connectionKeyOf(second));
  });

  it.each<[string, Partial<SecretBinding>]>([
    ['key', { key: 'home' }],
    ['provider', { provider: 'gmail' }],
    ['username', { username: 'other@example.com' }],
    ['imap host', { imap: { host: 'imap.example.org', port: 993 } }],
    ['imap port', { imap: { host: 'imap.example.com', port: 143 } }],
    ['smtp host', { smtp: { host: 'smtp.example.org', port: 465 } }],
    ['smtp port', { smtp: { host: 'smtp.example.com', port: 587 } }],
  ])('refuses a password whose %s changed', (_field, change) => {
    const sealed = box.sealSecret(PASSWORD, BINDING);
    expect(refusal(sealed, { ...BINDING, ...change }).code).toBe('config_invalid');
  });

  it('opens a password and a key check that were sealed before schema version 3', () => {
    const { dataKey, binding, password, sealed, sealedCheck } = SEALED_IN_VERSION_2;
    const old = new SecretBox(dataKey);
    expect(old.openSecret(sealed, { ...binding, auth: 'password' })).toBe(password);
    expect(old.opensCheck(sealedCheck)).toBe(true);
  });

  it('opens a password only as a password and a Google token only as a Google token', () => {
    const asPassword: SecretBinding = { ...BINDING, provider: 'gmail', auth: 'password' };
    const asGoogle: SecretBinding = { ...asPassword, auth: 'google' };
    for (const [own, other] of [
      [asPassword, asGoogle],
      [asGoogle, asPassword],
    ] as const) {
      const sealed = box.sealSecret(PASSWORD, own);
      expect(box.openSecret(sealed, own)).toBe(PASSWORD);
      expect(refusal(sealed, other).code).toBe('config_invalid');
    }
  });

  it.each<[string, Partial<SecretBinding>]>([
    ['key', { key: 'home' }],
    ['username', { username: 'other@example.com' }],
    ['imap host', { imap: { host: 'imap.example.org', port: 993 } }],
    ['smtp port', { smtp: { host: 'smtp.example.com', port: 587 } }],
  ])('binds a Google token to the connection too: %s', (_field, change) => {
    const google: SecretBinding = { ...BINDING, provider: 'gmail', auth: 'google' };
    const sealed = box.sealSecret(PASSWORD, google);
    expect(refusal(sealed, { ...google, ...change }).code).toBe('config_invalid');
  });

  it('refuses a row moved to another account', () => {
    const other: SecretBinding = { ...BINDING, key: 'home', username: 'home@example.org' };
    const sealed = box.sealSecret(PASSWORD, BINDING);
    expect(refusal(sealed, other).code).toBe('config_invalid');
  });

  it('keeps neighbouring fields apart', () => {
    // Joined with plain quotes and commas, these two would read the same.
    const bound = (username: string, host: string): SecretBinding => ({
      ...BINDING,
      username,
      imap: { host, port: 993 },
    });
    const sealed = box.sealSecret(PASSWORD, bound('a', 'b","c'));
    expect(refusal(sealed, bound('a","b', 'c')).code).toBe('config_invalid');
  });

  it.each([
    ['format byte', 0],
    ['iv', IV_AT],
    ['tag', TAG_AT],
    ['ciphertext', CIPHERTEXT_AT],
  ])('refuses a flipped byte in the %s', (_part, at) => {
    const sealed = box.sealSecret(PASSWORD, BINDING);
    expect(refusal(flipped(sealed, at)).code).toBe('config_invalid');
  });

  it('refuses a value cut short at any length', () => {
    const sealed = box.sealSecret(PASSWORD, BINDING);
    for (let length = 0; length < sealed.length; length++) {
      expect(refusal(sealed.subarray(0, length)).code).toBe('config_invalid');
    }
  });

  it('refuses another key', () => {
    const sealed = box.sealSecret(PASSWORD, BINDING);
    const other = new SecretBox(randomBytes(DATA_KEY_BYTES));
    expect(refusal(sealed, BINDING, other).code).toBe('config_invalid');
  });

  it('refuses a sealed check value', () => {
    expect(refusal(box.sealCheck()).code).toBe('config_invalid');
  });

  it('names no secret in its errors', () => {
    const sealed = box.sealSecret(PASSWORD, BINDING);
    const damaged = flipped(sealed, CIPHERTEXT_AT);
    const moved = refusal(sealed, { ...BINDING, key: 'home' });
    // Every failure looks the same, so the text cannot carry anything from the value.
    for (const err of [moved, refusal(damaged), refusal(new Uint8Array())]) {
      expect(err.message).toBe(moved.message);
      expect(err.cause).toBeUndefined();
      const shown = `${err.message}\n${err.stack ?? ''}`;
      for (const secret of [
        PASSWORD,
        key.toString('base64'),
        key.toString('hex'),
        Buffer.from(sealed).toString('base64'),
        Buffer.from(sealed).toString('hex'),
      ]) {
        expect(shown.includes(secret)).toBe(false);
      }
    }
  });
});

describe('SecretBox key', () => {
  it.each([0, 16, 31, 33])('refuses a key of %i bytes', (length) => {
    expect(() => new SecretBox(Buffer.alloc(length))).toThrow(MailError);
  });
});

describe('SecretBox check value', () => {
  it('opens only with the key that sealed it', () => {
    const check = box.sealCheck();
    expect(box.opensCheck(check)).toBe(true);
    expect(new SecretBox(randomBytes(DATA_KEY_BYTES)).opensCheck(check)).toBe(false);
  });

  it('refuses damaged values and a sealed password', () => {
    expect(box.opensCheck(new Uint8Array())).toBe(false);
    expect(box.opensCheck(flipped(box.sealCheck(), TAG_AT))).toBe(false);
    expect(box.opensCheck(box.sealSecret(PASSWORD, BINDING))).toBe(false);
  });
});

describe('connectionKeyOf', () => {
  it('is the iv in hex', () => {
    const sealed = box.sealSecret(PASSWORD, BINDING);
    expect(connectionKeyOf(sealed)).toBe(Buffer.from(sealed.slice(IV_AT, TAG_AT)).toString('hex'));
  });
});

describe('newDataKey', () => {
  it('is 32 random bytes in base64', () => {
    const first = newDataKey();
    expect(Buffer.from(first, 'base64')).toHaveLength(DATA_KEY_BYTES);
    expect(first === newDataKey()).toBe(false);
  });
});
