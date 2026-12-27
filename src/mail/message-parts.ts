import type {
  FetchMessageObject,
  FetchQueryObject,
  MessageAddressObject,
  MessageStructureObject,
} from 'imapflow';
import type { Account } from '../config/types.js';
import { encodeThreadId } from '../ids.js';
import type { Address, AttachmentInfo } from './types.js';

export function toAddresses(list: MessageAddressObject[] | undefined): Address[] {
  return (list ?? []).flatMap((entry) =>
    entry.address === undefined || entry.address === ''
      ? []
      : [{ name: entry.name ?? '', address: entry.address }],
  );
}

function comparable(address: string): string {
  return address.trim().toLowerCase();
}

/**
 * The envelope's Reply-To, or none when it names exactly the From addresses: without a Reply-To
 * header the server fills the envelope's reply-to from From (RFC 3501), and showing that copy
 * would suggest the sender asked for replies elsewhere. Hiding it keeps reply recipients as they
 * were, since an empty Reply-To makes replyRecipients use From. A Reply-To naming only some of
 * several From addresses stays, because it narrows the reply. Addresses are compared whole and
 * lowercased, not by addressKey: a "+tag" variant of the sender is a deliberate Reply-To.
 */
export function replyToAddresses(envelope: {
  from?: MessageAddressObject[] | undefined;
  replyTo?: MessageAddressObject[] | undefined;
}): Address[] {
  const replyTo = toAddresses(envelope.replyTo);
  const replyKeys = new Set(replyTo.map((a) => comparable(a.address)));
  const fromKeys = new Set(toAddresses(envelope.from).map((a) => comparable(a.address)));
  const same = replyKeys.size === fromKeys.size && [...replyKeys].every((k) => fromKeys.has(k));
  return same ? [] : replyTo;
}

function isoDate(value: Date | string | undefined): string | null {
  if (value === undefined) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** For display: the sender's Date header, else the server's internal date. */
export function messageDate(msg: FetchMessageObject): string | null {
  return isoDate(msg.envelope?.date ?? msg.internalDate);
}

/** For ordering: the server's internal (receive) date, which the sender cannot set. */
export function receivedDate(msg: FetchMessageObject): string | null {
  return isoDate(msg.internalDate);
}

/** An attachment with the transfer encoding its BODYSTRUCTURE names (undefined when it names none). */
export interface AttachmentPart {
  info: AttachmentInfo;
  encoding: string | undefined;
}

/** Every attachment of a message, with its encoding for minDecodedSize. */
export function collectAttachmentParts(
  structure: MessageStructureObject | undefined,
): AttachmentPart[] {
  if (structure === undefined) return [];
  const filename = structure.dispositionParameters?.filename ?? structure.parameters?.name;
  const part = (fallbackName: string): AttachmentPart => ({
    info: {
      attachmentId: structure.part ?? '1',
      filename: filename ?? fallbackName,
      mimeType: structure.type,
      size: structure.size ?? 0,
    },
    encoding: structure.encoding,
  });
  // An attached mail is one attachment; its own parts belong to it, not to this message.
  if (structure.type === 'message/rfc822') return [part('message.eml')];
  if (structure.childNodes !== undefined && structure.childNodes.length > 0) {
    return structure.childNodes.flatMap((child) => collectAttachmentParts(child));
  }
  const isAttachment =
    structure.disposition === 'attachment' ||
    (filename !== undefined && !structure.type.startsWith('text/'));
  return isAttachment ? [part('attachment')] : [];
}

export function collectAttachments(
  structure: MessageStructureObject | undefined,
): AttachmentInfo[] {
  return collectAttachmentParts(structure).map((p) => p.info);
}

/**
 * Encoded lines are assumed to carry at least this many characters before their CRLF. RFC 2045
 * allows up to 76 for base64 and quoted-printable, and mailers write 76.
 */
const MIN_LINE = 64;

/**
 * A lower bound of a part's decoded size from its encoded size on the server, so an attachment
 * that cannot fit a limit is refused before it is downloaded (D49). With lines shorter than
 * MIN_LINE the bound can overstate the file by a few percent. A missing or unknown encoding gives
 * no bound.
 */
export function minDecodedSize(size: number, encoding: string | undefined): number {
  if (encoding === undefined) return 0;
  switch (encoding.toLowerCase()) {
    case 'base64':
      // Minus 3 bytes: the last line's CRLF and up to two "=" padding characters carry no data.
      return Math.max(0, Math.floor((((size * MIN_LINE) / (MIN_LINE + 2)) * 3) / 4) - 3);
    case 'quoted-printable': {
      // The densest case: every byte escaped as "=XX", each line ending in a soft break "=" + CRLF.
      const bytesPerLine = Math.floor((MIN_LINE - 1) / 3);
      return Math.floor((size * bytesPerLine) / (MIN_LINE + 2));
    }
    case '7bit':
    case '8bit':
    case 'binary':
      return size;
    default:
      return 0;
  }
}

/** The Message-IDs of a fetched References header (`headers: ['references']`), in order. */
export function referenceIds(headers: Buffer | undefined): string[] {
  const unfolded = headers?.toString('utf8').replace(/\r?\n[ \t]+/g, ' ') ?? '';
  const references = /^references:(.*)$/im.exec(unfolded)?.[1];
  return references === undefined ? [] : (references.match(/<[^<>\s]+>/g) ?? []);
}

/** Whether the text is one complete Message-ID, as referenceIds finds them. */
export const isMessageId = (text: string): boolean => /^<[^<>\s]+>$/.test(text);

/** The thread root for servers without X-GM-THRID: first References entry, else own Message-ID. */
export function threadRootId(
  headers: Buffer | undefined,
  ownMessageId: string | undefined,
): string | undefined {
  return referenceIds(headers)[0] ?? ownMessageId;
}

/** The fetch fields messageThreadId needs: X-GM-THRID on Gmail, else the envelope and References. */
export function threadIdFields(account: Account): FetchQueryObject {
  return account.provider === 'gmail'
    ? { threadId: true }
    : { envelope: true, headers: ['references'] };
}

/** The thread id of a message fetched with threadIdFields. */
export function messageThreadId(account: Account, path: string, msg: FetchMessageObject): string {
  if (account.provider === 'gmail' && msg.threadId !== undefined) {
    return encodeThreadId({ kind: 'gmail', account: account.key, gmailThreadId: msg.threadId });
  }
  return encodeThreadId({
    kind: 'references',
    account: account.key,
    mailbox: path,
    rootMessageId: threadRootId(msg.headers, msg.envelope?.messageId) ?? '',
  });
}

export type TextType = 'text/plain' | 'text/html';

export interface TextPartRef {
  /** IMAP body part number; "1" for a single-part message. */
  part: string;
  type: TextType;
}

function inlineTextLeaves(structure: MessageStructureObject): TextPartRef[] {
  if (structure.childNodes !== undefined && structure.childNodes.length > 0) {
    // An attached message/rfc822 has its own body: its text is not part of this mail's body.
    if (structure.type === 'message/rfc822') return [];
    return structure.childNodes.flatMap((child) => inlineTextLeaves(child));
  }
  if (structure.disposition === 'attachment') return [];
  if (structure.type !== 'text/plain' && structure.type !== 'text/html') return [];
  return [{ part: structure.part ?? '1', type: structure.type }];
}

/**
 * The body parts to download for a format: the parts of the preferred type, else those of
 * the other text type (mailparser then converts between html and text).
 */
export function textParts(
  structure: MessageStructureObject | undefined,
  format: 'plain' | 'html',
): TextPartRef[] {
  if (structure === undefined) return [];
  const leaves = inlineTextLeaves(structure);
  const preferred: TextType = format === 'plain' ? 'text/plain' : 'text/html';
  const own = leaves.filter((leaf) => leaf.type === preferred);
  return own.length > 0 ? own : leaves.filter((leaf) => leaf.type !== preferred);
}
