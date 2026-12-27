import type { ListResponse } from 'imapflow';
import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';
import { decodeMessageId, encodeMessageId, type MessageRef } from '../ids.js';
import type { ImapClient } from '../imap/client.js';
import { openedPath, resolveMailbox } from '../imap/mailboxes.js';
import {
  requireCapability,
  requireMove,
  unknownMailbox,
  withMailbox,
  type OpenMailbox,
} from '../imap/mailbox-lock.js';
import type { ImapPool } from '../imap/pool.js';
import type { SpecialUse } from '../search/query.js';
import type { SmtpSend } from '../smtp/sender.js';
import { draftIdentity, draftKey, type DraftOwners } from './draft-owners.js';
import {
  ARCHIVE,
  flagChange,
  folderDestination,
  gmailLabelChange,
  type FlagChange,
} from './label-plan.js';
import { buildMime, decodeAttachments, withoutBcc, type MimeSpec } from './compose.js';
import { messageThreadId, referenceIds, threadIdFields } from './message-parts.js';
import {
  accountSpec,
  envelopeFor,
  forwardSpec,
  plainAddresses,
  quotedOriginal,
  replyBody,
  replyContext,
  replySpec,
  sendSpec,
  signedBody,
  type ReplyContext,
} from './outgoing.js';
import { assertCurrent, assertOwnAccount, messageGone } from './ref-checks.js';
import { readStored } from './stored.js';
import { sortedUids, threadLocation, threadMessages } from './thread-locate.js';
import type { Address, MailProvider } from './types.js';
import type { Visibility } from './visibility.js';
import type {
  Composition,
  DraftOutcome,
  DraftPatch,
  ForwardInput,
  LabelAction,
  LabelChange,
  MailWriter,
  MoveOutcome,
  ReplyInput,
  SendOutcome,
  WriteTarget,
} from './write-types.js';

export const OLD_DRAFT_KEPT_WARNING =
  'The previous version of the draft could not be removed; delete it with delete_draft.';

export const SENT_COPY_FAILED_WARNING =
  'The message was sent, but its copy could not be stored in the Sent mailbox.';

export const SENT_COPY_WITHOUT_ID_WARNING =
  'The message was sent and copied to the Sent mailbox, but the server reported no id for the copy.';

export const SENT_DRAFT_KEPT_WARNING =
  'The message was sent, but the draft could not be removed; delete it with delete_draft.';

export const SENT_DRAFT_HIDDEN_WARNING =
  "The message was sent, but the owner's filter no longer gives access to its draft on this endpoint, so the draft was not removed.";

export const NOW_HIDDEN_WARNING =
  "The message is now hidden by the owner's filter on this endpoint.";

/** Of a write on a thread, about the messages it left alone. */
export function hiddenSkippedWarning(count: number): string {
  return `${String(count)} message(s) of this conversation are hidden by the owner's filter and were not changed.`;
}

/** The server accepted the message for some recipients and refused these, who get nothing. */
export function rejectedRecipientsWarning(addresses: string[]): string {
  return `The message was sent, but the mail server rejected these recipients, who will not receive it: ${addresses.join(', ')}.`;
}

const DRAFT_FLAGS = ['\\Draft', '\\Seen'];

/** Where untrash and unmark_spam move to: All Mail on Gmail, INBOX elsewhere (D24). */
const RESTORE = Symbol('restore');

/** The message an untrash or unmark_spam id must be in, and the hint when it is not. */
const RESTORE_SOURCES = {
  '\\Trash': 'This message is not in the trash; search in:trash for its current id.',
  '\\Junk': 'This message is not in spam; search in:spam for its current id.',
} as const;

/** update_draft without attachments on a draft that has some: the user must say what to keep. */
function keptAttachmentsRefusal(count: number): MailError {
  const what = count === 1 ? '1 attachment' : `${String(count)} attachments`;
  return new MailError(
    'invalid_argument',
    `This draft has ${what}; pass attachments: [] to drop them, or give them again.`,
  );
}

/** Every name the action takes away or makes: a rename takes along what is below the label. */
function namesTouched(action: LabelAction, listed: readonly ListResponse[]): string[] {
  if (action.action !== 'rename') return [action.name];
  const { name, newName } = action;
  const below = listed.filter((box) => box.path.startsWith(name + box.delimiter));
  return [name, newName, ...below.map((box) => newName + box.path.slice(name.length))];
}

/** A stored draft that a send removes afterwards. */
interface SentDraft {
  ref: MessageRef;
  key: string | undefined;
}

/**
 * Writes to one account for one endpoint. Every lock in which it reads or changes a message asks
 * `visibility` first, also when the call has asked in an earlier lock (D97). `reader` has to be the
 * provider of the same endpoint. `drafts` records what this endpoint writes even without a filter:
 * another endpoint that owned the draft before must lose it (D100).
 */
export class ImapMailWriter implements MailWriter {
  constructor(
    readonly account: Account,
    private readonly pool: ImapPool,
    private readonly reader: MailProvider,
    private readonly smtp: SmtpSend,
    private readonly visibility: Visibility,
    private readonly drafts: DraftOwners,
  ) {}

  async createDraft(c: Composition, replyTo: MessageRef | undefined): Promise<DraftOutcome> {
    const reply =
      replyTo === undefined
        ? undefined
        : await this.#replyContext(replyTo, c.htmlBody !== undefined, false);
    // A reply draft without any recipient takes them from the original (D19).
    const recipients =
      reply !== undefined && c.to.length + c.cc.length + c.bcc.length === 0
        ? { to: reply.to, cc: reply.cc }
        : { to: plainAddresses(c.to), cc: plainAddresses(c.cc) };
    const body =
      reply === undefined
        ? signedBody(this.account, c.body, c.htmlBody, c.includeSignature)
        : replyBody(this.account, reply, c.body, c.htmlBody, c.includeSignature);
    const raw = await buildMime(
      accountSpec(this.account, {
        ...recipients,
        bcc: plainAddresses(c.bcc),
        subject: c.subject === '' && reply !== undefined ? reply.subject : c.subject,
        text: body.text,
        html: body.html,
        attachments: decodeAttachments(c.attachments),
        inReplyTo: reply?.inReplyTo,
        references: reply?.references ?? [],
      }),
      { keepBcc: true },
    );
    return this.pool.use(this.account, async (client) => {
      const path = await this.#draftsPath(client);
      return withMailbox(client, path, { access: 'write', from: 'query' }, async (mailbox) => {
        await this.visibility.assertUsable(client);
        // Without UIDPLUS the APPEND reports no UID, and a draft without an id is unreachable.
        requireCapability(client, 'UIDPLUS', 'create_draft');
        return { ...(await this.#storeDraft(client, mailbox, raw)), warnings: [] };
      });
    });
  }

  async updateDraft(ref: MessageRef, patch: DraftPatch): Promise<DraftOutcome> {
    assertOwnAccount(this.account, ref.account);
    return this.pool.use(this.account, async (client) => {
      await this.#assertDraft(client, ref);
      return withMailbox(client, ref.mailbox, { access: 'write', from: 'id' }, async (mailbox) => {
        assertCurrent(ref, mailbox.uidValidity);
        await this.visibility.assertVisible(client, mailbox, ref.uid);
        // Removing the old version needs UID EXPUNGE; a plain EXPUNGE would hit other clients' mail (D17).
        requireCapability(client, 'UIDPLUS', 'update_draft');
        const stored = await readStored(client, ref);
        // Checked before the APPEND: the old version, and its files, are expunged after it.
        if (patch.attachments === undefined && stored.attachments.length > 0) {
          throw keptAttachmentsRefusal(stored.attachments.length);
        }
        // A new body replaces the old one in both forms: body without htmlBody drops the HTML.
        const bodyGiven = patch.body !== undefined || patch.htmlBody !== undefined;
        const raw = await buildMime(
          accountSpec(this.account, {
            to: patch.to === undefined ? stored.to : plainAddresses(patch.to),
            cc: patch.cc === undefined ? stored.cc : plainAddresses(patch.cc),
            bcc: patch.bcc === undefined ? stored.bcc : plainAddresses(patch.bcc),
            subject: patch.subject ?? stored.subject,
            text: bodyGiven ? patch.body : stored.text,
            html: bodyGiven ? patch.htmlBody : stored.html,
            // Replaced, never carried over (D16).
            attachments: decodeAttachments(patch.attachments ?? []),
            inReplyTo: stored.inReplyTo,
            references: stored.references,
          }),
          { keepBcc: true },
        );
        const created = await this.#storeDraft(client, mailbox, raw);
        const removed = await client
          .messageDelete(String(ref.uid), { uid: true })
          .catch(() => false);
        if (removed) this.#draftGone(draftKey(this.account, mailbox, { ...stored, uid: ref.uid }));
        return { ...created, warnings: removed ? [] : [OLD_DRAFT_KEPT_WARNING] };
      });
    });
  }

  async deleteDraft(ref: MessageRef): Promise<MoveOutcome> {
    assertOwnAccount(this.account, ref.account);
    return this.pool.use(this.account, async (client) => {
      await this.#assertDraft(client, ref);
      const trash = await this.#special(client, '\\Trash');
      const moved = await withMailbox(
        client,
        ref.mailbox,
        { access: 'write', from: 'id' },
        async (mailbox) => {
          assertCurrent(ref, mailbox.uidValidity);
          await this.visibility.assertVisible(client, mailbox, ref.uid);
          requireMove(client, 'delete_draft');
          return this.#move(client, mailbox, [ref.uid], trash);
        },
      );
      return this.#withHiddenWarning(client, moved);
    });
  }

  async send(c: Composition): Promise<SendOutcome> {
    // It reads no mail, but with a broken filter no mail tool works (D108).
    if (this.visibility.filter.kind !== 'none') {
      await this.pool.use(this.account, (client) => this.visibility.assertUsable(client));
    }
    return this.#deliver(sendSpec(this.account, c));
  }

  async sendDraft(ref: MessageRef): Promise<SendOutcome> {
    assertOwnAccount(this.account, ref.account);
    const { spec, key } = await this.pool.use(this.account, async (client) => {
      // Before the send: removing the sent draft needs UID EXPUNGE (D17).
      requireCapability(client, 'UIDPLUS', 'send with draftId');
      // The draft is expunged after the send, so an id outside the drafts mailbox must never get there.
      await this.#assertDraft(client, ref);
      return withMailbox(client, ref.mailbox, { access: 'read', from: 'id' }, async (mailbox) => {
        assertCurrent(ref, mailbox.uidValidity);
        await this.visibility.assertVisible(client, mailbox, ref.uid);
        // Rebuilt from its fields: the draft's Bcc goes to the envelope and the Sent copy, never to recipients.
        const stored = await readStored(client, ref);
        const spec = accountSpec(this.account, {
          to: stored.to,
          cc: stored.cc,
          bcc: stored.bcc,
          subject: stored.subject,
          text: stored.text,
          html: stored.html,
          attachments: stored.attachments,
          inReplyTo: stored.inReplyTo,
          references: stored.references,
        });
        return { spec, key: draftKey(this.account, mailbox, { ...stored, uid: ref.uid }) };
      });
    });
    return this.#deliver(spec, { ref, key });
  }

  async reply(ref: MessageRef, input: ReplyInput): Promise<SendOutcome> {
    const context = await this.#replyContext(ref, input.htmlBody !== undefined, input.replyAll);
    return this.#deliver(replySpec(this.account, context, input));
  }

  async forward(ref: MessageRef, input: ForwardInput): Promise<SendOutcome> {
    assertOwnAccount(this.account, ref.account);
    // The whole original, within the size limit: its full text and every attachment go along.
    const stored = await this.pool.use(this.account, (client) =>
      withMailbox(client, ref.mailbox, { access: 'read', from: 'id' }, async (mailbox) => {
        assertCurrent(ref, mailbox.uidValidity);
        await this.visibility.assertVisible(client, mailbox, ref.uid);
        return readStored(client, ref);
      }),
    );
    const original = await this.reader.getMessage(ref, 'metadata');
    const quoted = quotedOriginal(original, stored.text, stored.html);
    return this.#deliver(forwardSpec(this.account, quoted, stored.attachments, input));
  }

  updateLabels(target: WriteTarget, change: LabelChange): Promise<MoveOutcome> {
    return this.pool.use(this.account, (client) =>
      this.account.provider === 'gmail'
        ? this.#updateGmailLabels(client, target, change)
        : this.#updateFolders(client, target, change),
    );
  }

  async manageLabel(action: LabelAction): Promise<void> {
    await this.pool.use(this.account, async (client) => {
      const listed = await client.list();
      await this.visibility.assertFreeName(client, ...namesTouched(action, listed));
      const box = listed.find((b) => b.path === action.name);
      if (action.action === 'create') {
        // GreenMail answers a CREATE of an existing name with a plain NO, not ALREADYEXISTS.
        if (box === undefined) await client.mailboxCreate(action.name);
        return;
      }
      if (box === undefined) throw unknownMailbox(action.name);
      if (this.#isSystemMailbox(client, box.path, box.specialUse)) {
        throw new MailError('not_permitted', 'System mailboxes cannot be renamed or deleted.');
      }
      if (action.action === 'rename') {
        await client.mailboxRename(box.path, action.newName);
        return;
      }
      // Neither can be undone: deleting an IMAP folder deletes its messages, deleting a Gmail
      // label loses which messages carried it. So only an empty one is deleted (D23).
      const status = await client.status(box.path, { messages: true });
      if (status === false || status.messages === undefined) {
        throw new Error(`The server did not report how many messages "${box.path}" holds.`);
      }
      if (status.messages > 0) {
        throw new MailError(
          'not_permitted',
          // Hidden mail is in the count.
          this.visibility.filter.kind === 'none'
            ? `The folder still holds ${String(status.messages)} messages; move them out first.`
            : 'The folder still holds messages; move them out first.',
        );
      }
      await client.mailboxDelete(box.path);
    });
  }

  trash(target: WriteTarget): Promise<MoveOutcome> {
    return this.#relocate(target, 'trash', undefined, '\\Trash');
  }

  untrash(target: WriteTarget): Promise<MoveOutcome> {
    return this.#relocate(target, 'untrash', '\\Trash', RESTORE);
  }

  markSpam(target: WriteTarget): Promise<MoveOutcome> {
    return this.#relocate(target, 'mark_spam', undefined, '\\Junk');
  }

  unmarkSpam(target: WriteTarget): Promise<MoveOutcome> {
    return this.#relocate(target, 'unmark_spam', '\\Junk', RESTORE);
  }

  /** Gmail (D22): names go to X-GM-LABELS, UNREAD and STARRED to flags; the ids do not change. */
  #updateGmailLabels(
    client: ImapClient,
    target: WriteTarget,
    change: LabelChange,
  ): Promise<MoveOutcome> {
    const labelChange = gmailLabelChange(change);
    // Without X-GM-EXT-1 imapflow skips a label STORE and reports false.
    requireCapability(client, 'X-GM-EXT-1', 'update_labels');
    return this.#onTarget(client, target, undefined, async (mailbox, uids) => {
      await this.visibility.assertAddable(client, labelChange.add);
      await this.#store(client, uids, labelChange, true);
      await this.#store(client, uids, flagChange(change), false);
      return { messageIds: this.#ids(mailbox, uids), warnings: [] };
    });
  }

  /** Other accounts (D22): flags first, then at most one move; the answer carries the new ids. */
  #updateFolders(
    client: ImapClient,
    target: WriteTarget,
    change: LabelChange,
  ): Promise<MoveOutcome> {
    return this.#onTarget(client, target, undefined, async (mailbox, uids) => {
      const { path } = mailbox;
      const planned = folderDestination(change, path);
      const destination = planned === ARCHIVE ? await this.#special(client, '\\Archive') : planned;
      // A move into the folder the messages are already in would only renumber them (measured).
      const moves = destination !== undefined && destination !== path;
      if (moves) {
        // Both before the first flag, so a move that cannot happen changes nothing.
        requireMove(client, 'update_labels');
        await this.visibility.assertAddable(client, [destination]);
        if (!(await client.list()).some((box) => box.path === destination)) {
          throw unknownMailbox(destination);
        }
      }
      await this.#store(client, uids, flagChange(change), false);
      return moves
        ? this.#move(client, mailbox, uids, destination)
        : { messageIds: this.#ids(mailbox, uids), warnings: [] };
    });
  }

  /**
   * Moves the target to `to` (D24). `from` is the mailbox a thread is looked for in (a message id
   * names its own); RESTORE is All Mail on Gmail and INBOX elsewhere.
   */
  #relocate(
    target: WriteTarget,
    tool: string,
    from: keyof typeof RESTORE_SOURCES | undefined,
    to: SpecialUse | typeof RESTORE,
  ): Promise<MoveOutcome> {
    return this.pool.use(this.account, async (client) => {
      requireMove(client, tool);
      assertOwnAccount(this.account, target.ref.account);
      const source = from === undefined ? undefined : await this.#special(client, from);
      // A restore moves out of the trash or spam only: any other id would be moved by mistake.
      if (
        from !== undefined &&
        target.kind === 'message' &&
        openedPath(client, target.ref.mailbox) !== source
      ) {
        throw new MailError('not_found', RESTORE_SOURCES[from]);
      }
      const destination =
        to === RESTORE ? await this.#restorePath(client) : await this.#special(client, to);
      return this.#onTarget(client, target, source, (mailbox, uids) =>
        this.#move(client, mailbox, uids, destination),
      );
    });
  }

  #restorePath(client: ImapClient): Promise<string> {
    return this.account.provider === 'gmail'
      ? this.#special(client, '\\All')
      : Promise.resolve('INBOX');
  }

  /**
   * Runs `fn` under a write lock on the target's mailbox with the target's UIDs there: a message
   * id's own UID, or every message of a thread that can be seen (looked for in `from` when given).
   * No match is `not_found`. Its answer gets the warnings about hidden messages.
   */
  async #onTarget(
    client: ImapClient,
    target: WriteTarget,
    from: string | undefined,
    fn: (mailbox: OpenMailbox, uids: number[]) => Promise<MoveOutcome>,
  ): Promise<MoveOutcome> {
    return this.#withHiddenWarning(client, await this.#onVisible(client, target, from, fn));
  }

  async #onVisible(
    client: ImapClient,
    target: WriteTarget,
    from: string | undefined,
    fn: (mailbox: OpenMailbox, uids: number[]) => Promise<MoveOutcome>,
  ): Promise<MoveOutcome> {
    const { account, visibility } = this;
    assertOwnAccount(account, target.ref.account);
    if (target.kind === 'message') {
      const { ref } = target;
      return withMailbox(client, ref.mailbox, { access: 'write', from: 'id' }, async (mailbox) => {
        assertCurrent(ref, mailbox.uidValidity);
        await visibility.assertVisible(client, mailbox, ref.uid);
        const found = await client.search({ uid: String(ref.uid) }, { uid: true });
        const uids = sortedUids(found, 'asc');
        if (uids.length === 0) throw messageGone();
        return fn(mailbox, uids);
      });
    }
    const { ref } = target;
    const { path, criteria } = await threadLocation(client, account, visibility, ref, from);
    return withMailbox(client, path, { access: 'write', from: 'id' }, async (mailbox) => {
      const { visible, hidden } = await threadMessages(
        client,
        account,
        visibility,
        mailbox,
        ref,
        criteria,
      );
      if (visible.length === 0) {
        throw new MailError(
          'not_found',
          `No messages of this thread were found in "${path}"; search again.`,
        );
      }
      const outcome = await fn(mailbox, visible);
      if (hidden.length === 0) return outcome;
      return { ...outcome, warnings: [...outcome.warnings, hiddenSkippedWarning(hidden.length)] };
    });
  }

  /**
   * Adds a warning when a message is hidden where the write left it. Called after the write's lock
   * is released, because it may have to open another mailbox. The write is done, so a failed look
   * is no error.
   */
  async #withHiddenWarning(client: ImapClient, outcome: MoveOutcome): Promise<MoveOutcome> {
    const { visibility } = this;
    const refs = outcome.messageIds.map(decodeMessageId);
    const [first] = refs;
    if (first === undefined || visibility.filter.kind === 'none') return outcome;
    const uids = refs.map((ref) => ref.uid);
    try {
      // One write leaves all its messages in one mailbox.
      const { hidden } = await withMailbox(
        client,
        first.mailbox,
        { access: 'read', from: 'id' },
        async (mailbox) => {
          assertCurrent(first, mailbox.uidValidity);
          return visibility.check(client, mailbox, uids, { ownDrafts: true });
        },
      );
      if (hidden.length === 0) return outcome;
      return { ...outcome, warnings: [...outcome.warnings, NOW_HIDDEN_WARNING] };
    } catch {
      return outcome;
    }
  }

  /** Adds, then removes, flags (or Gmail labels with `useLabels`) on `uids` of the locked mailbox. */
  async #store(
    client: ImapClient,
    uids: number[],
    change: FlagChange,
    useLabels: boolean,
  ): Promise<void> {
    const range = uids.join(',');
    const options = useLabels ? { uid: true, useLabels: true } : { uid: true };
    const what = useLabels ? 'labels' : 'flags';
    // imapflow answers false, without throwing, to a NO or BAD and to flags the mailbox refuses.
    const refused = (op: string): MailError =>
      new MailError('update_failed', `The mail server refused to ${op} the ${what}.`);
    if (change.add.length > 0 && !(await client.messageFlagsAdd(range, change.add, options))) {
      throw refused('add');
    }
    if (
      change.remove.length > 0 &&
      !(await client.messageFlagsRemove(range, change.remove, options))
    ) {
      throw refused('remove');
    }
  }

  #ids({ path, uidValidity }: OpenMailbox, uids: number[]): string[] {
    return uids.map((uid) =>
      encodeMessageId({ account: this.account.key, mailbox: path, uidValidity, uid }),
    );
  }

  #special(client: ImapClient, use: SpecialUse): Promise<string> {
    return resolveMailbox(client, { kind: 'special', use }, this.account.mailboxes);
  }

  /** D23: INBOX, every special-use mailbox and every mailbox the account config names. */
  #isSystemMailbox(client: ImapClient, path: string, specialUse: string | undefined): boolean {
    return (
      path.toUpperCase() === 'INBOX' ||
      specialUse !== undefined ||
      Object.values(this.account.mailboxes).some(
        (name) => name !== undefined && openedPath(client, name) === path,
      )
    );
  }

  #draftsPath(client: ImapClient): Promise<string> {
    return this.#special(client, '\\Drafts');
  }

  /** update_draft expunges the old version, so an id outside the drafts mailbox must never get there (D17). */
  async #assertDraft(client: ImapClient, ref: MessageRef): Promise<void> {
    if (openedPath(client, ref.mailbox) !== (await this.#draftsPath(client))) {
      throw new MailError(
        'not_found',
        'This id is not a draft (it is not in the drafts mailbox); use list_drafts to find draft ids.',
      );
    }
  }

  /** APPENDs a draft to the locked mailbox, records this endpoint as its owner, returns its ids. */
  async #storeDraft(
    client: ImapClient,
    { path, uidValidity: lockedValidity }: OpenMailbox,
    raw: Buffer,
  ): Promise<Omit<DraftOutcome, 'warnings'>> {
    const appended = await client.append(path, raw, DRAFT_FLAGS);
    if (appended === false || appended.uid === undefined) {
      throw new Error('The server did not report the UID of the stored draft.');
    }
    const uid = appended.uid;
    // The append went to the locked mailbox, so its UIDVALIDITY applies when APPENDUID had none.
    const uidValidity = appended.uidValidity?.toString() ?? lockedValidity;
    const draftId = encodeMessageId({
      account: this.account.key,
      mailbox: path,
      uidValidity,
      uid,
    });
    const stored = await client.fetchOne(
      String(uid),
      { uid: true, ...threadIdFields(this.account) },
      { uid: true },
    );
    if (stored === false) throw messageGone();
    const draft = draftIdentity(this.account, { path, uidValidity }, stored);
    if (draft !== undefined) this.drafts.wrote(draft);
    return { draftId, threadId: messageThreadId(this.account, path, stored) };
  }

  #draftGone(key: string | undefined): void {
    if (key !== undefined) this.drafts.gone(key);
  }

  /**
   * Moves `uids` of the locked mailbox to `destination` and returns their new ids. A UID
   * the server's COPYUID map does not list is left out and reported in one warning. The caller has
   * run requireMove; `{ uid: true }` keeps imapflow's MOVE fallback (COPY, then UID EXPUNGE) to
   * these UIDs. A draft among them keeps its owner.
   */
  async #move(
    client: ImapClient,
    mailbox: OpenMailbox,
    uids: number[],
    destination: string,
  ): Promise<MoveOutcome> {
    const { path } = mailbox;
    const result = await client.messageMove(uids.join(','), destination, { uid: true });
    // imapflow answers false, without throwing, when the server refuses the MOVE. Without MOVE it
    // also answers false when the COPY succeeded but the removal did not: the messages are then in
    // both mailboxes.
    if (result === false) {
      throw new MailError(
        'update_failed',
        `The mail server refused to move the messages from "${path}" to "${destination}".`,
      );
    }
    // COPYUID carries both; without it no new id can be formed.
    const uidValidity = result.uidValidity?.toString();
    const uidMap = uidValidity === undefined ? undefined : result.uidMap;
    const messageIds: string[] = [];
    for (const uid of uids) {
      const moved = uidMap?.get(uid);
      if (moved === undefined || uidValidity === undefined) continue;
      this.#draftMoved(mailbox, uid, { path: destination, uidValidity }, moved);
      messageIds.push(
        encodeMessageId({
          account: this.account.key,
          mailbox: destination,
          uidValidity,
          uid: moved,
        }),
      );
    }
    const missing = uids.length - messageIds.length;
    const warnings =
      missing === 0
        ? []
        : [
            `${String(missing)} moved message(s) got no new id from the server; search "${destination}" to find them.`,
          ];
    return { messageIds, warnings };
  }

  /** On Gmail the key of a draft does not depend on its mailbox, so there is nothing to do. */
  #draftMoved(
    from: OpenMailbox,
    uid: number,
    to: { path: string; uidValidity: string },
    newUid: number,
  ): void {
    const before = draftKey(this.account, from, { uid });
    const after = draftKey(this.account, to, { uid: newUid });
    if (before !== undefined && after !== undefined) this.drafts.moved(before, after);
  }

  /** The original's quote, threading headers and recipients; shared by reply drafts and reply(). */
  async #replyContext(
    ref: MessageRef,
    withHtml: boolean,
    replyAll: boolean,
  ): Promise<ReplyContext> {
    assertOwnAccount(this.account, ref.account);
    // MessageDetail has no References, so the writer fetches them itself.
    const headers = await this.pool.use(this.account, (client) =>
      withMailbox(client, ref.mailbox, { access: 'read', from: 'id' }, async (mailbox) => {
        assertCurrent(ref, mailbox.uidValidity);
        await this.visibility.assertVisible(client, mailbox, ref.uid);
        const msg = await client.fetchOne(
          String(ref.uid),
          { uid: true, envelope: true, headers: ['references'] },
          { uid: true },
        );
        if (msg === false) throw messageGone();
        return {
          messageId: msg.envelope?.messageId,
          references: referenceIds(msg.headers),
        };
      }),
    );
    const original = await this.reader.getMessage(ref, 'plain');
    const html = withHtml
      ? ((await this.reader.getMessage(ref, 'html')).body ?? undefined)
      : undefined;
    return replyContext(this.account, original, html, headers, replyAll);
  }

  /**
   * Sends `spec` (D18): SMTP gets it without the Bcc header, the envelope names every recipient.
   * Only a successful send writes to IMAP: the Sent copy (not on Gmail, whose SMTP stores it) and
   * the removal of `sentDraft`. Either failing is a warning, never an error: the mail is sent.
   * The message is built once: the Sent copy is that build, SMTP gets it minus the Bcc field.
   */
  async #deliver(spec: MimeSpec, sentDraft?: SentDraft): Promise<SendOutcome> {
    const envelope = envelopeFor(spec);
    const storesCopy = this.account.provider !== 'gmail';
    const raw = await buildMime(spec, { keepBcc: storesCopy });
    const { rejected } = await this.smtp(
      this.account,
      storesCopy ? withoutBcc(raw, spec.bcc.length > 0) : raw,
      envelope,
    );
    // The addresses go into the tool result only: runTool never logs a result.
    const warnings = rejected.length > 0 ? [rejectedRecipientsWarning(rejected)] : [];
    let sentCopyId: string | null = null;
    if (storesCopy) {
      try {
        sentCopyId = await this.#storeSentCopy(raw);
        if (sentCopyId === null) warnings.push(SENT_COPY_WITHOUT_ID_WARNING);
      } catch {
        warnings.push(SENT_COPY_FAILED_WARNING);
      }
    }
    if (sentDraft !== undefined) warnings.push(...(await this.#removeDraft(sentDraft)));
    const addresses = (list: Address[]): string[] => list.map((a) => a.address);
    return {
      messageIdHeader: spec.messageId,
      // In the tool result only: runTool never logs a result.
      to: addresses(spec.to),
      cc: addresses(spec.cc),
      bcc: addresses(spec.bcc),
      sentCopyId,
      warnings,
    };
  }

  /** APPENDs the sent message `raw`, Bcc included, to the Sent mailbox; null when it got no id. */
  #storeSentCopy(raw: Buffer): Promise<string | null> {
    return this.pool.use(this.account, async (client) => {
      const path = await this.#special(client, '\\Sent');
      const appended = await client.append(path, raw, ['\\Seen']);
      // A NO throws; imapflow answers false when it could not issue the APPEND at all.
      if (appended === false) throw new Error(`The server refused the APPEND to "${path}".`);
      // APPENDUID carries both; without it the copy is stored but has no id.
      if (appended.uid === undefined || appended.uidValidity === undefined) return null;
      return encodeMessageId({
        account: this.account.key,
        mailbox: path,
        uidValidity: appended.uidValidity.toString(),
        uid: appended.uid,
      });
    });
  }

  /**
   * Removes a sent draft with UID EXPUNGE (D17) and returns the warnings about it. Never throws: the
   * mail is sent. A draft that got hidden since the send began stays where it is (D97).
   */
  async #removeDraft({ ref, key }: SentDraft): Promise<string[]> {
    try {
      const removed = await this.pool.use(this.account, (client) =>
        withMailbox(client, ref.mailbox, { access: 'write', from: 'id' }, async (mailbox) => {
          assertCurrent(ref, mailbox.uidValidity);
          await this.visibility.assertVisible(client, mailbox, ref.uid);
          // Checked before the send too; again here, since a plain EXPUNGE would hit other mail.
          requireCapability(client, 'UIDPLUS', 'send with draftId');
          return client.messageDelete(String(ref.uid), { uid: true });
        }),
      );
      if (!removed) return [SENT_DRAFT_KEPT_WARNING];
      this.#draftGone(key);
      return [];
    } catch (err) {
      const hidden =
        err instanceof MailError &&
        (err.code === 'hidden_by_filter' || err.code === 'filter_broken');
      return [hidden ? SENT_DRAFT_HIDDEN_WARNING : SENT_DRAFT_KEPT_WARNING];
    }
  }
}
