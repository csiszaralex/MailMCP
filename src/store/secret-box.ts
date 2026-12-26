import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';

export const DATA_KEY_BYTES = 32;

const ALGORITHM = 'aes-256-gcm';
/** The first byte of every sealed value, so a later format can be told apart. */
const FORMAT = 0x01;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** A sealed value is: format byte, iv, tag, ciphertext. */
const TAG_START = 1 + IV_BYTES;
const CIPHERTEXT_START = TAG_START + TAG_BYTES;

/** The known value that tells whether a key is the database's own (D55). */
const CHECK_TEXT = 'mailmcp';
const CHECK_AAD = Buffer.from(JSON.stringify(['mailmcp-key-check']));

/** What a stored password is bound to; every field is authenticated (D55). */
export type PasswordBinding = Pick<Account, 'key' | 'provider' | 'username' | 'imap' | 'smtp'>;

/** A new value for MAILMCP_DATA_KEY, in base64. */
export function newDataKey(): string {
  return randomBytes(DATA_KEY_BYTES).toString('base64');
}

/** JSON quotes and separates the fields, so text cannot slide from one field into the next. */
function passwordAad(binding: PasswordBinding): Buffer {
  return Buffer.from(
    JSON.stringify([
      'mailmcp-password',
      binding.key,
      binding.provider,
      binding.username,
      binding.imap.host,
      binding.imap.port,
      binding.smtp.host,
      binding.smtp.port,
    ]),
  );
}

/** Encrypts the mailbox passwords for the database with AES-256-GCM (D55). */
export class SecretBox {
  readonly #key: Buffer;

  constructor(key: Buffer) {
    // Checked here because open() would report a key of the wrong size as a value that does not open.
    if (key.length !== DATA_KEY_BYTES) {
      throw new MailError(
        'config_invalid',
        `The data key must be ${String(DATA_KEY_BYTES)} bytes long.`,
      );
    }
    this.#key = key;
  }

  sealPassword(password: string, binding: PasswordBinding): Uint8Array {
    return this.#seal(password, passwordAad(binding));
  }

  /** The error is the same for every cause and has no cause attached: it must not carry a secret. */
  openPassword(sealed: Uint8Array, binding: PasswordBinding): string {
    const password = this.#open(sealed, passwordAad(binding));
    if (password === undefined) {
      throw new MailError(
        'config_invalid',
        'The stored mailbox password cannot be decrypted: MAILMCP_DATA_KEY, the account or the stored value has changed.',
      );
    }
    return password;
  }

  sealCheck(): Uint8Array {
    return this.#seal(CHECK_TEXT, CHECK_AAD);
  }

  /** Whether this key sealed the check value. */
  opensCheck(sealed: Uint8Array): boolean {
    return this.#open(sealed, CHECK_AAD) === CHECK_TEXT;
  }

  #seal(text: string, aad: Buffer): Uint8Array {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.#key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.of(FORMAT), iv, cipher.getAuthTag(), encrypted]);
  }

  /** The text, or undefined when the value is malformed or was not sealed with this key and aad. */
  #open(sealed: Uint8Array, aad: Buffer): string | undefined {
    if (sealed.length < CIPHERTEXT_START || sealed[0] !== FORMAT) return undefined;
    try {
      const decipher = createDecipheriv(ALGORITHM, this.#key, sealed.subarray(1, TAG_START), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(aad);
      decipher.setAuthTag(sealed.subarray(TAG_START, CIPHERTEXT_START));
      return Buffer.concat([
        decipher.update(sealed.subarray(CIPHERTEXT_START)),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return undefined;
    }
  }
}

/** The random iv in hex. A new one per sealing, so it names the connection's current version. */
export function connectionKeyOf(sealed: Uint8Array): string {
  return Buffer.from(sealed.subarray(1, TAG_START)).toString('hex');
}
