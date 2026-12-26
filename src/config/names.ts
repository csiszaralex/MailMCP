import { randomBytes } from 'node:crypto';

/** Longest account id and endpoint slug (D54, D61). */
export const NAME_MAX_CHARS = 32;

/**
 * An account id or an endpoint slug: lowercase letters, digits and inner dashes. Kept simple because
 * both appear in URLs, and the id in an env var name (passwordEnvName in load.ts).
 */
export const NAME_PATTERN = new RegExp(
  `^[a-z0-9](?:[a-z0-9-]{0,${String(NAME_MAX_CHARS - 2)}}[a-z0-9])?$`,
);

/** Longest display name (D54). */
export const DISPLAY_NAME_MAX_CHARS = 60;

/** Two display names count as the same if this gives the same text for both. */
export function foldName(name: string): string {
  return name.trim().normalize('NFC').toLocaleLowerCase('hu');
}

const KEY_BYTES = 8;

/** A new internal key. Its 16 characters keep it apart from BUILT_IN_ENDPOINT_KEY in snapshot.ts. */
export function newKey(): string {
  return randomBytes(KEY_BYTES).toString('hex');
}
