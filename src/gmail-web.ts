import { MailError } from './errors.js';

/**
 * A conversation or message named the way the Gmail web interface names it (D51): a link such
 * as https://mail.google.com/mail/u/0/#inbox/<token>, the bare <token>, or the 16-digit hex id
 * of older links and the Gmail API. The ids are decimal strings, as X-GM-THRID and X-GM-MSGID
 * spell them. The account is not part of it: /u/0/ is the browser's sign-in slot.
 */
export type GmailWebRef =
  { kind: 'thread'; gmailThreadId: string } | { kind: 'message'; gmailMessageId: string };

/** The web token alphabet: base 40, consonants only, so it never looks like one of our ids. */
const TOKEN_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz';
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const TOKEN = /^[BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz]{16,64}$/;
const HEX_ID = /^[0-9a-f]{16}$/;
const GMAIL_HOST = 'mail.google.com';
const MAX_ID = 2n ** 64n - 1n;

/**
 * The token read as a base-40 number, written in base64 and decoded: "f:<decimal>" or
 * "thread-f:<decimal>" for a conversation, "msg-f:<decimal>" for a message. The "-a" forms
 * (Gmail's newer, server-side ids) carry no X-GM id.
 */
function decodeToken(token: string): string {
  let value = 0n;
  for (const char of token) value = value * 40n + BigInt(TOKEN_ALPHABET.indexOf(char));
  let base64 = '';
  while (value > 0n) {
    base64 = (BASE64_ALPHABET[Number(value % 64n)] ?? '') + base64;
    value /= 64n;
  }
  return Buffer.from(base64, 'base64').toString('latin1');
}

/** A decimal X-GM id within 64 bits, or null. */
function decimalId(text: string): string | null {
  if (!/^\d{1,20}$/.test(text)) return null;
  const value = BigInt(text);
  return value <= MAX_ID ? value.toString() : null;
}

function unresolvable(input: string): MailError {
  return new MailError(
    'invalid_id',
    `"${input}" is a Gmail link this server cannot resolve; search for the message instead.`,
  );
}

/** The last segment of a Gmail link's #fragment, without its ?query; null for other URLs. */
function linkToken(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.hostname !== GMAIL_HOST) return null;
  const segments = url.hash.replace(/^#/, '').split('?')[0]?.split('/') ?? [];
  return segments.at(-1) ?? '';
}

/**
 * The Gmail web reference in `input`, or null when it is not one (then it is one of our own
 * opaque ids). A Gmail link or token that names no X-GM id throws invalid_id.
 */
export function parseGmailWebRef(input: string): GmailWebRef | null {
  const trimmed = input.trim();
  const fromLink = linkToken(trimmed);
  const token = fromLink ?? trimmed;
  if (HEX_ID.test(token)) return { kind: 'thread', gmailThreadId: BigInt(`0x${token}`).toString() };
  if (!TOKEN.test(token)) {
    if (fromLink !== null) throw unresolvable(trimmed);
    return null;
  }
  const decoded = /^(thread-f|f|msg-f):(.*)$/.exec(decodeToken(token));
  const id = decoded === null ? null : decimalId(decoded[2] ?? '');
  if (decoded === null || id === null) throw unresolvable(trimmed);
  return decoded[1] === 'msg-f'
    ? { kind: 'message', gmailMessageId: id }
    : { kind: 'thread', gmailThreadId: id };
}
