import { buffer } from 'node:stream/consumers';
import type { FetchMessageObject, FetchQueryObject, SearchObject } from 'imapflow';
import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';
import type { SearchIndex } from '../filter/index-builder.js';
import type { FilterRule } from '../filter/rule.js';
import { encodeMessageId, type MessageRef, type ThreadRef } from '../ids.js';
import type { ImapClient } from '../imap/client.js';
import { openedPath, resolveMailbox } from '../imap/mailboxes.js';
import { withMailbox, type OpenMailbox } from '../imap/mailbox-lock.js';
import type { ImapPool } from '../imap/pool.js';
import { gmailSearch, translateQuery } from '../search/query.js';
import {
  assertRawSize,
  BODY_TEXT_LIMIT_BYTES,
  rawBody,
  RAW_LIMIT_BYTES,
  renderText,
  type RenderedBody,
  type TextPart,
} from './body.js';
import { assertCurrent, assertOwnAccount, messageGone } from './ref-checks.js';
import { sortedUids, threadLocation, threadMessages } from './thread-locate.js';
import {
  collectAttachmentParts,
  collectAttachments,
  messageDate,
  minDecodedSize,
  messageThreadId,
  receivedDate,
  replyToAddresses,
  textParts,
  threadIdFields,
  toAddresses,
} from './message-parts.js';
import type {
  AttachmentContent,
  BodyFormat,
  GmailMessageHit,
  LabelInfo,
  MailProvider,
  MessageDetail,
  MessageSummary,
  SearchPage,
  ThreadPage,
} from './types.js';
import type { Visibility } from './visibility.js';

export const ATTACHMENT_LIMIT_BYTES = 12 * 1024 * 1024;
export const THREAD_MESSAGE_LIMIT = 50;
/** How long a filtered search waits for its index (D105). */
const INDEX_WAIT_MS = 5000;

function attachmentTooLarge(): MailError {
  return new MailError(
    'too_large',
    `The attachment is larger than ${String(ATTACHMENT_LIMIT_BYTES)} bytes.`,
  );
}

/**
 * Reads the mail of one account for one endpoint. Every lock in which it reads a message asks
 * `visibility` first, also when the call has asked in an earlier lock (D97).
 */
export class ImapMailProvider implements MailProvider {
  constructor(
    readonly account: Account,
    private readonly pool: ImapPool,
    private readonly visibility: Visibility,
    private readonly index: SearchIndex,
  ) {}

  get #gmail(): boolean {
    return this.account.provider === 'gmail';
  }

  search(query: string, offset: number, limit: number): Promise<SearchPage> {
    if (this.visibility.filter.kind !== 'none') return this.#filteredSearch(query, offset, limit);
    return this.pool.use(this.account, async (client) => {
      const { path, criteria } = await this.#searchTarget(client, query);
      return this.#page(client, path, criteria, offset, limit);
    });
  }

  /**
   * As a search without a filter, but only of what the index lets through, so that neither the count
   * nor the pages tell anything about the rest (D103).
   */
  async #filteredSearch(query: string, offset: number, limit: number): Promise<SearchPage> {
    const { filter } = this.visibility;
    const rules = filter.kind === 'rules' ? filter.rules : [];
    const path = await this.pool.use(this.account, async (client) => {
      const target = await this.#searchTarget(client, query);
      const opened = openedPath(client, target.path);
      if (rules.length > 0 && this.index.isReady(this.account, rules, opened)) return opened;
      // What is wrong with the filter or the folder comes before the wait, and nothing is built then.
      return withMailbox(client, opened, { access: 'read', from: 'query' }, async (mailbox) => {
        await this.visibility.assertMailbox(client, mailbox);
        return mailbox.path;
      });
    });
    // Without a lock, because the build needs it.
    await this.index.ready(this.account, rules, path, INDEX_WAIT_MS);
    return this.pool.use(this.account, async (client) => {
      const { criteria } = await this.#searchTarget(client, query);
      return withMailbox(client, path, { access: 'read', from: 'query' }, async (mailbox) => {
        const page =
          (await this.#filteredPage(client, mailbox, rules, criteria, offset, limit)) ??
          (await this.#filteredPage(client, mailbox, rules, criteria, offset, limit));
        if (page !== null) return page;
        throw new MailError('search_failed', 'The mail changed during the search; try again.');
      });
    });
  }

  /**
   * null when a message of the page turned out to be hidden. The commands sent depend on what is
   * visible only: a query that finds hidden mail has to look like one that finds nothing, also by
   * the time it takes.
   */
  async #filteredPage(
    client: ImapClient,
    mailbox: OpenMailbox,
    rules: readonly FilterRule[],
    criteria: SearchObject,
    offset: number,
    limit: number,
  ): Promise<SearchPage | null> {
    // Copies, because the folders are listed once for each object: the check has to see a label that
    // was renamed since the index was asked.
    const before = { ...mailbox };
    await this.visibility.assertMailbox(client, before);
    const allowed = await this.index.allowed(client, this.account, rules, before);
    const found = sortedUids(await client.search(criteria, { uid: true }), 'desc');
    const uids = found.filter((uid) => allowed.has(uid));
    const slice = uids.slice(offset, offset + limit);
    if (slice.length === 0) return { total: uids.length, messages: [] };
    const checked = await this.visibility.check(client, { ...mailbox }, slice, {
      ownDrafts: false,
    });
    if (checked.hidden.length > 0) return null;
    const { visible } = checked;
    const messages = visible.length === 0 ? [] : await this.#summaries(client, mailbox, visible);
    return { total: uids.length, messages };
  }

  listDrafts(offset: number, limit: number): Promise<SearchPage> {
    return this.pool.use(this.account, async (client) => {
      const path = await resolveMailbox(
        client,
        { kind: 'special', use: '\\Drafts' },
        this.account.mailboxes,
      );
      return this.#page(client, path, { all: true }, offset, limit);
    });
  }

  // async: a foreign id must reject the returned promise, not throw before one exists.
  async getMessage(ref: MessageRef, format: BodyFormat): Promise<MessageDetail> {
    assertOwnAccount(this.account, ref.account);
    return this.pool.use(this.account, (client) =>
      withMailbox(client, ref.mailbox, { access: 'read', from: 'id' }, async (mailbox) => {
        assertCurrent(ref, mailbox.uidValidity);
        await this.visibility.assertVisible(client, mailbox, ref.uid);
        const [detail] = await this.#details(client, mailbox, [ref.uid], format);
        if (detail === undefined) throw messageGone();
        return detail;
      }),
    );
  }

  async getThread(ref: ThreadRef, format: BodyFormat): Promise<ThreadPage> {
    assertOwnAccount(this.account, ref.account);
    if (format === 'raw') {
      // Up to THREAD_MESSAGE_LIMIT raw sources of RAW_LIMIT_BYTES each would not fit in memory.
      throw new MailError(
        'unsupported_format',
        'The raw format is not available for a whole thread; use get_message for one message.',
      );
    }
    return this.pool.use(this.account, async (client) => {
      const { account, visibility } = this;
      const { path, criteria } = await threadLocation(client, account, visibility, ref);
      return withMailbox(client, path, { access: 'read', from: 'id' }, async (mailbox) => {
        const { visible, hidden } = await threadMessages(
          client,
          account,
          visibility,
          mailbox,
          ref,
          criteria,
        );
        if (visible.length === 0) {
          throw new MailError('not_found', 'No messages of this thread were found; search again.');
        }
        const newest = visible.slice(-THREAD_MESSAGE_LIMIT);
        return {
          messages: await this.#details(client, mailbox, newest, format),
          olderOmitted: visible.length - newest.length,
          hiddenByFilter: hidden.length,
        };
      });
    });
  }

  async findGmailMessage(gmailMessageId: string): Promise<GmailMessageHit | null> {
    if (!this.#gmail) throw new Error(`Account "${this.account.id}" is not a Gmail account.`);
    return this.pool.use(this.account, async (client) => {
      const path = await resolveMailbox(
        client,
        { kind: 'special', use: '\\All' },
        this.account.mailboxes,
      );
      return withMailbox(client, path, { access: 'read', from: 'id' }, async (mailbox) => {
        await this.visibility.assertMailbox(client, mailbox);
        // imapflow sends emailId as X-GM-MSGID on a server without OBJECTID.
        const [uid] = sortedUids(
          await client.search({ emailId: gmailMessageId }, { uid: true }),
          'asc',
        );
        if (uid === undefined) return null;
        await this.visibility.assertVisible(client, mailbox, uid);
        const msg = await client.fetchOne(
          String(uid),
          { uid: true, threadId: true },
          { uid: true },
        );
        if (msg === false || msg.threadId === undefined) return null;
        return {
          ref: {
            account: this.account.key,
            mailbox: mailbox.path,
            uidValidity: mailbox.uidValidity,
            uid,
          },
          gmailThreadId: msg.threadId,
        };
      });
    });
  }

  async downloadAttachment(ref: MessageRef, attachmentId: string): Promise<AttachmentContent> {
    assertOwnAccount(this.account, ref.account);
    return this.pool.use(this.account, (client) =>
      withMailbox(client, ref.mailbox, { access: 'read', from: 'id' }, async (mailbox) => {
        assertCurrent(ref, mailbox.uidValidity);
        await this.visibility.assertVisible(client, mailbox, ref.uid);
        const msg = await client.fetchOne(
          String(ref.uid),
          { uid: true, bodyStructure: true },
          { uid: true },
        );
        if (msg === false) throw new MailError('not_found', 'Message not found.');
        const part = collectAttachmentParts(msg.bodyStructure).find(
          (p) => p.info.attachmentId === attachmentId,
        );
        if (part === undefined) {
          throw new MailError(
            'not_found',
            `Attachment ${attachmentId} not found; use get_message to list attachments.`,
          );
        }
        const { info } = part;
        // Refused on the server's size first: the download alone costs memory (D49).
        if (minDecodedSize(info.size, part.encoding) > ATTACHMENT_LIMIT_BYTES) {
          throw attachmentTooLarge();
        }
        const download = await client.download(String(ref.uid), attachmentId, {
          uid: true,
          maxBytes: ATTACHMENT_LIMIT_BYTES + 1,
        });
        if (download.content === undefined)
          throw new MailError('not_found', 'Attachment content not found.');
        const data = await buffer(download.content);
        if (data.length > ATTACHMENT_LIMIT_BYTES) throw attachmentTooLarge();
        return { filename: info.filename, mimeType: info.mimeType, data };
      }),
    );
  }

  listLabels(): Promise<LabelInfo[]> {
    return this.pool.use(this.account, async (client) =>
      (await client.list())
        .filter((box) => !box.flags.has('\\Noselect'))
        .map((box) => ({ name: box.path, specialUse: box.specialUse ?? null })),
    );
  }

  async #searchTarget(
    client: ImapClient,
    query: string,
  ): Promise<{ path: string; criteria: SearchObject }> {
    if (this.#gmail) {
      const { mailbox, gmraw } = gmailSearch(query);
      const path = await resolveMailbox(
        client,
        { kind: 'special', use: mailbox },
        this.account.mailboxes,
      );
      return { path, criteria: gmraw.trim() === '' ? { all: true } : { gmraw } };
    }
    const translated = translateQuery(query);
    const path = await resolveMailbox(client, translated.mailbox, this.account.mailboxes);
    return { path, criteria: translated.criteria };
  }

  /** One page of what the criteria find, counted after the filter (D103); own drafts are in it. */
  #page(
    client: ImapClient,
    path: string,
    criteria: SearchObject,
    offset: number,
    limit: number,
  ): Promise<SearchPage> {
    return withMailbox(client, path, { access: 'read', from: 'query' }, async (mailbox) => {
      await this.visibility.assertMailbox(client, mailbox);
      const uids = sortedUids(await client.search(criteria, { uid: true }), 'desc');
      const { visible } = await this.visibility.check(client, mailbox, uids, { ownDrafts: true });
      const slice = visible.slice(offset, offset + limit);
      const messages = slice.length === 0 ? [] : await this.#summaries(client, mailbox, slice);
      return { total: visible.length, messages };
    });
  }

  #summaryQuery(): FetchQueryObject {
    return {
      uid: true,
      envelope: true,
      flags: true,
      internalDate: true,
      ...threadIdFields(this.account),
      ...(this.#gmail ? { labels: true } : {}),
    };
  }

  async #summaries(
    client: ImapClient,
    mailbox: OpenMailbox,
    uids: number[],
  ): Promise<MessageSummary[]> {
    const fetched = await client.fetchAll(uids.join(','), this.#summaryQuery(), { uid: true });
    const byUid = new Map(fetched.map((msg) => [msg.uid, msg]));
    return uids.flatMap((uid) => {
      const msg = byUid.get(uid);
      return msg === undefined ? [] : [this.#summary(mailbox, msg)];
    });
  }

  async #details(
    client: ImapClient,
    mailbox: OpenMailbox,
    uids: number[],
    format: BodyFormat,
  ): Promise<MessageDetail[]> {
    if (uids.length === 0) return [];
    // Metadata only: bodies are fetched below one message at a time, never as full sources.
    const query: FetchQueryObject = { ...this.#summaryQuery(), bodyStructure: true, size: true };
    const fetched = await client.fetchAll(uids.join(','), query, { uid: true });
    const byUid = new Map(fetched.map((msg) => [msg.uid, msg]));
    const details: MessageDetail[] = [];
    for (const uid of uids) {
      const msg = byUid.get(uid);
      if (msg === undefined) continue;
      details.push({
        ...this.#summary(mailbox, msg),
        replyTo: replyToAddresses(msg.envelope ?? {}),
        messageIdHeader: msg.envelope?.messageId ?? null,
        inReplyTo: msg.envelope?.inReplyTo ?? null,
        attachments: collectAttachments(msg.bodyStructure),
        format,
        ...(format === 'metadata'
          ? { body: null, truncated: false }
          : await this.#body(client, msg, format)),
      });
    }
    return details;
  }

  async #body(
    client: ImapClient,
    msg: FetchMessageObject,
    format: 'plain' | 'html' | 'raw',
  ): Promise<RenderedBody> {
    if (format === 'raw') {
      assertRawSize(msg.size ?? 0);
      const full = await client.fetchOne(
        String(msg.uid),
        { uid: true, source: { maxLength: RAW_LIMIT_BYTES + 1 } },
        { uid: true },
      );
      if (full === false || full.source === undefined) throw messageGone();
      return { body: rawBody(full.source), truncated: false };
    }
    const parts: TextPart[] = [];
    let budget = BODY_TEXT_LIMIT_BYTES;
    for (const ref of textParts(msg.bodyStructure, format)) {
      if (budget <= 0) {
        // Budget spent: the remaining parts are not downloaded, the body is truncated.
        const last = parts.at(-1);
        if (last !== undefined) last.cut = true;
        break;
      }
      const download = await client.download(String(msg.uid), ref.part, {
        uid: true,
        maxBytes: budget + 1,
      });
      if (download.content === undefined) continue;
      const data = await buffer(download.content);
      const cut = data.length > budget;
      const content = cut ? data.subarray(0, budget) : data;
      budget -= content.length;
      parts.push({ type: ref.type, charset: download.meta.charset, content, cut });
    }
    return renderText(parts, format);
  }

  #summary({ path, uidValidity }: OpenMailbox, msg: FetchMessageObject): MessageSummary {
    return {
      id: encodeMessageId({ account: this.account.key, mailbox: path, uidValidity, uid: msg.uid }),
      threadId: messageThreadId(this.account, path, msg),
      account: this.account.id,
      mailbox: path,
      date: messageDate(msg),
      receivedAt: receivedDate(msg),
      from: toAddresses(msg.envelope?.from),
      to: toAddresses(msg.envelope?.to),
      cc: toAddresses(msg.envelope?.cc),
      subject: msg.envelope?.subject ?? '',
      flags: [...(msg.flags ?? [])],
      labels: [...(msg.labels ?? [])],
    };
  }
}
