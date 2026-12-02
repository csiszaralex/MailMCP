import { describe, expect, it } from 'vitest';
import { parseGmailWebRef } from '../../src/gmail-web.js';
import { encodeMessageId, encodeThreadId } from '../../src/ids.js';

const TOKEN_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz';
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** The inverse of the decoder: text → base64 digits → one number → base 40 consonants. */
function webToken(text: string): string {
  let value = 0n;
  for (const char of Buffer.from(text, 'latin1').toString('base64').replace(/=+$/, '')) {
    value = value * 64n + BigInt(BASE64_ALPHABET.indexOf(char));
  }
  let token = '';
  while (value > 0n) {
    token = (TOKEN_ALPHABET[Number(value % 40n)] ?? '') + token;
    value /= 40n;
  }
  return token;
}

const THREAD = '1790000000000000001';
const MESSAGE = '1790000000000000002';

describe('parseGmailWebRef', () => {
  it('reads a conversation token in both prefix forms', () => {
    for (const prefix of ['f', 'thread-f']) {
      expect(parseGmailWebRef(webToken(`${prefix}:${THREAD}`))).toEqual({
        kind: 'thread',
        gmailThreadId: THREAD,
      });
    }
  });

  it('reads a message token', () => {
    expect(parseGmailWebRef(webToken(`msg-f:${MESSAGE}`))).toEqual({
      kind: 'message',
      gmailMessageId: MESSAGE,
    });
  });

  it('takes the token from the last segment of a Gmail link, whatever the view', () => {
    const token = webToken(`f:${THREAD}`);
    for (const link of [
      `https://mail.google.com/mail/u/0/#inbox/${token}`,
      `https://mail.google.com/mail/u/3/#label/Work%2FProjects/${token}`,
      `https://mail.google.com/mail/u/0/#search/from%3Abob/${token}?compose=new`,
      `  https://mail.google.com/mail/u/0/#all/${token}  `,
    ]) {
      expect(parseGmailWebRef(link), link).toEqual({ kind: 'thread', gmailThreadId: THREAD });
    }
  });

  it('reads the 16-digit hex id of older links as a conversation', () => {
    const hex = BigInt(THREAD).toString(16).padStart(16, '0');
    expect(parseGmailWebRef(`https://mail.google.com/mail/u/0/#inbox/${hex}`)).toEqual({
      kind: 'thread',
      gmailThreadId: THREAD,
    });
    expect(parseGmailWebRef(hex)).toEqual({ kind: 'thread', gmailThreadId: THREAD });
  });

  it('leaves our own ids to the id decoder', () => {
    const ours = [
      encodeThreadId({ kind: 'gmail', account: 'personal', gmailThreadId: THREAD }),
      encodeMessageId({ account: 'work', mailbox: 'INBOX', uidValidity: '1', uid: 7 }),
      'not an id',
      '',
    ];
    for (const id of ours) expect(parseGmailWebRef(id), id).toBeNull();
  });

  it('refuses a Gmail link or token that names no X-GM id', () => {
    const refused = [
      webToken('thread-a:r-1234567890123456789'),
      webToken(`f:${'9'.repeat(21)}`),
      webToken('f:18446744073709551616'),
      'https://mail.google.com/mail/u/0/#inbox',
      'https://mail.google.com/mail/u/0/#inbox/not-a-token',
    ];
    for (const input of refused) {
      expect(() => parseGmailWebRef(input), input).toThrow(
        expect.objectContaining({ code: 'invalid_id' }) as Error,
      );
    }
  });

  it('keeps the largest 64-bit id', () => {
    expect(parseGmailWebRef(webToken('f:18446744073709551615'))).toEqual({
      kind: 'thread',
      gmailThreadId: '18446744073709551615',
    });
  });
});
