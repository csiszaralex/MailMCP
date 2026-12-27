import { Readable } from 'node:stream';
import { simpleParser } from 'mailparser';
import type {
  FetchMessageObject,
  FetchQueryObject,
  ListResponse,
  MailboxObject,
  MessageEnvelopeObject,
  MessageRange,
  SearchObject,
  StoreOptions,
} from 'imapflow';
import type { ImapClient } from '../../src/imap/client.js';

/** A mail of the fake server. The same object may be in several Gmail folders. */
export interface FakeMail {
  emailId: string;
  threadId: string;
  from: string;
  to: string[];
  subject: string;
  body: string;
  messageId: string;
  references: string[];
  /** X-GM-LABELS as All Mail shows them. */
  labels: Set<string>;
  receivedAt: Date | undefined;
  hasFile: boolean;
}

let lastId = 0;

export function fakeMail(fields: Partial<FakeMail> = {}): FakeMail {
  lastId += 1;
  const n = String(lastId);
  return {
    emailId: `17900000000${n.padStart(4, '0')}`,
    threadId: `18900000000${n.padStart(4, '0')}`,
    from: 'friend@example.com',
    to: ['a@example.org'],
    subject: `Subject ${n}`,
    body: `Body ${n}`,
    messageId: `<mail-${n}@example.com>`,
    references: [],
    labels: new Set(),
    receivedAt: new Date('2026-12-01T10:00:00Z'),
    hasFile: false,
    ...fields,
  };
}

interface Folder {
  specialUse: string | undefined;
  flags: Set<string>;
  mails: Map<number, FakeMail>;
}

/** A call that hands out content of a mail or changes something. */
export interface Touch {
  op: string;
  mailbox: string;
  uids: number[];
}

export const UID_VALIDITY = '7';

/**
 * An IMAP server in memory, as far as the mail layer needs one. As on Gmail, a mail read in a
 * label's folder does not show that label.
 */
export class FakeMailbox {
  readonly folders = new Map<string, Folder>();
  readonly touches: Touch[] = [];
  lists = 0;
  fetches = 0;
  searches = 0;
  /** Runs once, before the next lock is given. */
  beforeLock: (() => void) | undefined;
  #opened = '';
  #locked = false;
  #lastUid = 100;
  readonly client: ImapClient;

  constructor(
    private readonly gmail: boolean,
    private readonly prefix = '',
    private readonly delimiter = '/',
  ) {
    this.client = this.#client();
  }

  folder(path: string, specialUse?: string, flags: string[] = []): this {
    this.folders.set(path, {
      specialUse,
      flags: new Set([...flags, ...(specialUse === undefined ? [] : [specialUse])]),
      mails: new Map(),
    });
    return this;
  }

  put(path: string, uid: number, mail: FakeMail): FakeMail {
    this.#folder(path).mails.set(uid, mail);
    return mail;
  }

  /** The UIDs in a folder. */
  uids(path: string): number[] {
    return [...this.#folder(path).mails.keys()];
  }

  mail(path: string, uid: number): FakeMail | undefined {
    return this.#folder(path).mails.get(uid);
  }

  #folder(path: string): Folder {
    const folder = this.folders.get(path);
    if (folder === undefined) throw new Error(`the fake has no folder ${path}`);
    return folder;
  }

  #touch(op: string, uids: number[]): void {
    this.touches.push({ op, mailbox: this.#opened, uids });
  }

  #normal(path: string): string {
    if (path.toUpperCase() === 'INBOX') return 'INBOX';
    return path.startsWith(this.prefix) ? path : this.prefix + path;
  }

  #found(query: SearchObject): number[] {
    const has = (mail: FakeMail, header: SearchObject['header']): boolean => {
      const id = header?.['message-id'];
      const reference = header?.references;
      return (
        (typeof id === 'string' && mail.messageId.includes(id)) ||
        (typeof reference === 'string' && mail.references.join(' ').includes(reference))
      );
    };
    return [...this.#folder(this.#opened).mails].flatMap(([uid, mail]) => {
      const hit =
        query.all === true ||
        query.uid === String(uid) ||
        (query.threadId !== undefined && query.threadId === mail.threadId) ||
        (query.emailId !== undefined && query.emailId === mail.emailId) ||
        (query.or ?? []).some((part) => has(mail, part.header));
      return hit ? [uid] : [];
    });
  }

  #message(uid: number, mail: FakeMail, query: FetchQueryObject): FetchMessageObject {
    const address = (value: string) => ({ name: 'Somebody', address: value });
    const envelope: MessageEnvelopeObject = {
      from: [address(mail.from)],
      to: mail.to.map(address),
      subject: mail.subject,
      messageId: mail.messageId,
    };
    const opened = this.#folder(this.#opened);
    const own = opened.specialUse === '\\Drafts' ? '\\Draft' : opened.specialUse;
    const text = { part: '1', type: 'text/plain', size: mail.body.length };
    const file = {
      part: '2',
      type: 'application/pdf',
      disposition: 'attachment',
      dispositionParameters: { filename: 'file.pdf' },
      encoding: 'base64',
      size: 40,
    };
    const source = Buffer.from(
      [
        `From: ${mail.from}`,
        `To: ${mail.to.join(', ')}`,
        `Subject: ${mail.subject}`,
        `Message-ID: ${mail.messageId}`,
        ...(mail.references.length > 0 ? [`References: ${mail.references.join(' ')}`] : []),
        'Content-Type: text/plain; charset=utf-8',
        '',
        mail.body,
        '',
      ].join('\r\n'),
    );
    if (query.source !== undefined) this.#touch('source', [uid]);
    return {
      seq: uid,
      uid,
      size: source.length,
      ...(this.gmail ? { emailId: mail.emailId } : {}),
      ...(query.threadId === true && this.gmail ? { threadId: mail.threadId } : {}),
      ...(query.envelope === true ? { envelope } : {}),
      ...(query.internalDate === true && mail.receivedAt !== undefined
        ? { internalDate: mail.receivedAt }
        : {}),
      ...(query.bodyStructure === true
        ? {
            bodyStructure: mail.hasFile
              ? { type: 'multipart/mixed', childNodes: [text, file] }
              : text,
          }
        : {}),
      ...(query.labels === true && this.gmail
        ? {
            labels: new Set(
              [...mail.labels].filter((label) => label !== own && label !== this.#opened),
            ),
          }
        : {}),
      ...(query.headers === undefined
        ? {}
        : { headers: Buffer.from(`References: ${mail.references.join(' ')}\r\n\r\n`) }),
      ...(query.source === undefined ? {} : { source }),
    };
  }

  #client(): ImapClient {
    const text = (range: MessageRange): string => {
      if (typeof range !== 'string') throw new Error('the mail layer gives UIDs as text');
      return range;
    };
    const mailsOf = (range: string): [number, FakeMail][] =>
      range.split(',').flatMap((part) => {
        const mail = this.#folder(this.#opened).mails.get(Number(part));
        return mail === undefined ? [] : [[Number(part), mail]];
      });
    const uidsIn = (range: string): number[] => mailsOf(range).map(([uid]) => uid);
    const store =
      (add: boolean) =>
      (range: string, names: string[], options: StoreOptions): Promise<boolean> => {
        this.#touch('store', uidsIn(range));
        for (const [, mail] of mailsOf(range)) {
          if (options.useLabels !== true) continue;
          for (const name of names) {
            if (add) mail.labels.add(name);
            else mail.labels.delete(name);
          }
        }
        return Promise.resolve(true);
      };
    const opened = (): MailboxObject => {
      const { specialUse } = this.#folder(this.#opened);
      const mailbox: Partial<MailboxObject> = {
        path: this.#opened,
        uidValidity: BigInt(UID_VALIDITY),
        ...(specialUse === undefined ? {} : { specialUse }),
      };
      return mailbox as MailboxObject;
    };
    const client: Partial<ImapClient> = {
      usable: true,
      capabilities: new Map(['MOVE', 'UIDPLUS', 'X-GM-EXT-1'].map((name) => [name, true])),
      ...(this.prefix === '' ? {} : { namespace: { prefix: this.prefix } }),
      list: () => {
        this.lists += 1;
        const boxes = [...this.folders].map(([path, { specialUse, flags }]) => ({
          path,
          flags,
          delimiter: this.delimiter,
          ...(specialUse === undefined ? {} : { specialUse }),
        }));
        return Promise.resolve(boxes as Partial<ListResponse>[] as ListResponse[]);
      },
      getMailboxLock: (path) => {
        // The real one would wait for ever: a lock inside a lock is a deadlock.
        if (this.#locked) return Promise.reject(new Error('the mailbox lock is already held'));
        const before = this.beforeLock;
        this.beforeLock = undefined;
        before?.();
        const normal = this.#normal(path);
        if (!this.folders.has(normal)) {
          return Promise.reject(Object.assign(new Error('missing'), { mailboxMissing: true }));
        }
        this.#opened = normal;
        this.#locked = true;
        return Promise.resolve({
          path,
          release: () => {
            this.#locked = false;
          },
        });
      },
      search: (query) => {
        this.searches += 1;
        return Promise.resolve(this.#found(query));
      },
      fetchAll: (range, query) => {
        this.fetches += 1;
        return Promise.resolve(
          mailsOf(range).map(([uid, mail]) => this.#message(uid, mail, query)),
        );
      },
      fetchOne: (uid, query) => {
        this.fetches += 1;
        const [found] = mailsOf(uid);
        return Promise.resolve(found === undefined ? false : this.#message(...found, query));
      },
      download: (uid, part) => {
        this.#touch('download', uidsIn(uid));
        const [found] = mailsOf(uid);
        const text = part === '1' ? (found?.[1].body ?? '') : 'pdf bytes';
        return Promise.resolve({
          meta: { contentType: 'text/plain', charset: 'utf-8' },
          content: Readable.from([Buffer.from(text)]),
        } as Awaited<ReturnType<ImapClient['download']>>);
      },
      append: async (path, content) => {
        const parsed = await simpleParser(Buffer.from(content));
        const to = parsed.to === undefined || Array.isArray(parsed.to) ? [] : parsed.to.value;
        const references = parsed.references ?? [];
        this.#lastUid += 1;
        const uid = this.#lastUid;
        const mail = fakeMail({
          from: parsed.from?.value[0]?.address ?? '',
          to: to.map((entry) => entry.address ?? ''),
          subject: parsed.subject ?? '',
          body: parsed.text ?? '',
          messageId: parsed.messageId ?? '',
          references: Array.isArray(references) ? references : [references],
        });
        const normal = this.#normal(path);
        this.#folder(normal).mails.set(uid, mail);
        this.touches.push({ op: 'append', mailbox: normal, uids: [uid] });
        return { destination: normal, uid, uidValidity: BigInt(UID_VALIDITY) };
      },
      messageMove: (range, destination) => {
        const from = this.#folder(this.#opened);
        const moving = mailsOf(text(range));
        const uidMap = new Map<number, number>();
        this.#touch('move', uidsIn(text(range)));
        for (const [uid, mail] of moving) {
          this.#lastUid += 1;
          from.mails.delete(uid);
          this.#folder(this.#normal(destination)).mails.set(this.#lastUid, mail);
          uidMap.set(uid, this.#lastUid);
        }
        const uidValidity = BigInt(UID_VALIDITY);
        return Promise.resolve({ path: this.#opened, destination, uidValidity, uidMap });
      },
      messageFlagsAdd: (range, names, options) => store(true)(text(range), names, options),
      messageFlagsRemove: (range, names, options) => store(false)(text(range), names, options),
      messageDelete: (range) => {
        const uids = uidsIn(text(range));
        this.#touch('delete', uids);
        for (const uid of uids) this.#folder(this.#opened).mails.delete(uid);
        return Promise.resolve(true);
      },
      mailboxCreate: (path) => {
        this.touches.push({ op: 'create', mailbox: path, uids: [] });
        this.folder(this.#normal(path));
        return Promise.resolve({ path, created: true });
      },
      mailboxRename: (path, newPath) => {
        this.touches.push({ op: 'rename', mailbox: path, uids: [] });
        const from = this.#normal(path);
        // As on GreenMail, the mails keep their UIDs and the folder its UIDVALIDITY.
        this.folders.set(this.#normal(newPath), this.#folder(from));
        this.folders.delete(from);
        return Promise.resolve({ path, newPath });
      },
      mailboxDelete: (path) => {
        this.touches.push({ op: 'drop', mailbox: path, uids: [] });
        return Promise.resolve({ path });
      },
      status: (path) =>
        Promise.resolve({ path, messages: this.#folder(this.#normal(path)).mails.size }),
      on: () => undefined,
      logout: () => Promise.resolve(),
    };
    // Methods and not a spread: `mailbox` changes with every lock.
    Object.defineProperty(client, 'mailbox', { get: opened });
    return client as ImapClient;
  }
}
