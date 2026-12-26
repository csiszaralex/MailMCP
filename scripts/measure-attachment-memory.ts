import { type ChildProcess, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ImapFlow } from 'imapflow';
import { z } from 'zod';
import { MCP_PATH } from '../src/auth/resources.js';
import type { Account } from '../src/config/types.js';
import { encodeMessageId, encodeThreadId } from '../src/ids.js';
import { BODY_TEXT_LIMIT_BYTES, RAW_LIMIT_BYTES } from '../src/mail/body.js';
import { OUTGOING_ATTACHMENTS_LIMIT_BYTES } from '../src/mail/compose.js';
import { ATTACHMENT_LIMIT_BYTES, THREAD_MESSAGE_LIMIT } from '../src/mail/imap-provider.js';
import { GREENMAIL_PASSWORD, WRITE_MAILBOXES } from '../tests/integration/greenmail-client.js';
import { type GreenMail, startGreenMail } from '../tests/integration/greenmail.js';
import {
  type Command,
  type Ready,
  readySchema,
  type Report,
  reportSchema,
  SAMPLE_INTERVAL_MS,
  type ServerArgs,
} from './attachment-memory-protocol.js';

/**
 * How much memory an attachment costs the server, end to end: download_attachment (IMAP fetch,
 * base64, the JSON-RPC answer and the HTTP response), and send or forward with an attachment (the
 * MIME build, SMTP to GreenMail and the Sent copy). It also measures two text read paths: get_thread
 * and get_message in raw format. GreenMail holds the mails; every scenario
 * starts a fresh server process (attachment-memory-server.ts) with the production heap limit, so
 * its process.resourceUsage().maxRSS is that scenario's peak, and neither this process (the MCP
 * client and its copies of the answer) nor GreenMail counts.
 *
 *   pnpm exec tsx scripts/measure-attachment-memory.ts [--ok-mib 11.5] [--large-mib 14] [--n 3]
 *     [--forward-mib 9.9] [--heap-mib 170] [--scenarios one,sequential,parallel,too-large,
 *     two-accounts,send,send-two-accounts,forward,forward-two-accounts,update-draft,
 *     update-draft-queued,thread,thread-two-accounts,raw]
 *
 * two-accounts downloads the ok attachment of alice and of bob at once: two accounts have two
 * ImapPool entries, so two IMAP connections; only the shared slot of memory-heavy calls
 * (runHeavy) keeps the downloads apart. send sends one mail from alice with a
 * SEND_ATTACHMENT_BYTES attachment; alice is not a Gmail account, so the writer also stores a Sent
 * copy. forward forwards alice's mail with a --forward-mib attachment. The -two-accounts variants
 * run the same call on alice and on bob at once. update-draft replaces the --forward-mib
 * attachment of a draft seeded in alice's Drafts with a new SEND_ATTACHMENT_BYTES one.
 * update-draft-queued does that while bob sends a SEND_ATTACHMENT_BYTES attachment, which waits
 * for the slot with its arguments in memory: the most the slot and its one waiter allow. thread
 * calls get_thread (plain) on a thread of THREAD_MESSAGE_LIMIT messages of THREAD_MESSAGE_BYTES of
 * plain text each, linked by References as a non-Gmail server finds a thread; thread-two-accounts
 * does it on alice and bob at once. raw calls get_message in raw format on a RAW_MESSAGE_BYTES
 * message. The thread mails are seeded only when a thread scenario is selected: they are about
 * 100 MiB per account, and the thread scenarios take about 1.5 minutes together with the seeding.
 * They stay in the default list, as get_thread is the heaviest read; pass --scenarios to skip them.
 */

const MIB = 1024 * 1024;
const SERVER_SCRIPT = fileURLToPath(new URL('./attachment-memory-server.ts', import.meta.url));
/** A real mailer's base64 line: 76 characters and CRLF (RFC 2045). */
const BASE64_LINE = 76;
const SCENARIOS = [
  'one',
  'sequential',
  'parallel',
  'too-large',
  'two-accounts',
  'send',
  'send-two-accounts',
  'forward',
  'forward-two-accounts',
  'update-draft',
  'update-draft-queued',
  'thread',
  'thread-two-accounts',
  'raw',
] as const;
type Scenario = (typeof SCENARIOS)[number];
/** 1 KiB under the outgoing limit, so the send is accepted. */
const SEND_ATTACHMENT_BYTES = OUTGOING_ATTACHMENTS_LIMIT_BYTES - 1024;
/** A little over BODY_TEXT_LIMIT_BYTES, so every thread message is cut: the most a body costs. */
const THREAD_MESSAGE_BYTES = Math.round(BODY_TEXT_LIMIT_BYTES * 1.05);
/** 0.2 MiB under RAW_LIMIT_BYTES, so get_message accepts it. */
const RAW_MESSAGE_BYTES = RAW_LIMIT_BYTES - Math.round(0.2 * MIB);
/** Every thread message but the first names the first one's Message-ID (after a prefix). */
const THREAD_ROOT_ID = 'root@example.com';
/** Where the measured sends and forwards go: a GreenMail user, so SMTP accepts it. */
const RECIPIENT = 'bob@example.com';

const { values: options } = parseArgs({
  options: {
    'ok-mib': { type: 'string', default: '11.5' },
    'large-mib': { type: 'string', default: '14' },
    n: { type: 'string', default: '3' },
    'forward-mib': { type: 'string', default: '9.9' },
    'heap-mib': { type: 'string', default: '170' },
    scenarios: { type: 'string', default: SCENARIOS.join(',') },
  },
});
const okBytes = Math.round(Number(options['ok-mib']) * MIB);
const largeBytes = Math.round(Number(options['large-mib']) * MIB);
const forwardBytes = Math.round(Number(options['forward-mib']) * MIB);
const n = Number(options.n);
const heapMib = Number(options['heap-mib']);
const scenarios = options.scenarios.split(',').map((s) => z.enum(SCENARIOS).parse(s));
if (okBytes > ATTACHMENT_LIMIT_BYTES) throw new Error('--ok-mib is above ATTACHMENT_LIMIT_BYTES');
if (largeBytes <= ATTACHMENT_LIMIT_BYTES) throw new Error('--large-mib is not above the limit');
if (forwardBytes > OUTGOING_ATTACHMENTS_LIMIT_BYTES) {
  throw new Error('--forward-mib is above OUTGOING_ATTACHMENTS_LIMIT_BYTES');
}

function mailWithAttachment(to: string, subject: string, filename: string, data: Buffer): Buffer {
  const base64 = data.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += BASE64_LINE) lines.push(base64.slice(i, i + BASE64_LINE));
  return Buffer.from(
    [
      'From: Bob <bob@example.com>',
      `To: ${to}`,
      `Subject: ${subject}`,
      'Date: Sat, 28 Nov 2026 08:00:00 +0000',
      `Message-ID: <${filename}@example.com>`,
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="mix"',
      '',
      '--mix',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'See the attachment.',
      '--mix',
      `Content-Type: application/octet-stream; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      ...lines,
      '--mix--',
      '',
    ].join('\r\n'),
  );
}

/** A plain-text mail of about `bytes` bytes (random base64 lines); `headers` are extra lines. */
function textMail(to: string, subject: string, bytes: number, headers: string[] = []): Buffer {
  const lineCount = Math.floor(bytes / (BASE64_LINE + 2));
  const text = randomBytes(Math.ceil((lineCount * BASE64_LINE * 3) / 4)).toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i++) {
    lines.push(text.slice(i * BASE64_LINE, (i + 1) * BASE64_LINE));
  }
  return Buffer.from(
    [
      'From: Bob <bob@example.com>',
      `To: ${to}`,
      `Subject: ${subject}`,
      'Date: Sat, 28 Nov 2026 08:00:00 +0000',
      ...headers,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      ...lines,
      '',
    ].join('\r\n'),
  );
}

/** The Message-ID of the root of the thread named `prefix`, without the angle brackets. */
const rootIdOf = (prefix: string): string => `${prefix}-${THREAD_ROOT_ID}`;

/**
 * The mails of one thread, oldest first: the first is the root, every later one names it in
 * References and In-Reply-To (what thread-locate.ts searches for on a non-Gmail account). The
 * subject is `prefix`, which also keeps the Message-IDs of two threads apart.
 */
function threadMails(to: string, prefix: string, count: number, bytes: number): Buffer[] {
  return Array.from({ length: count }, (_, i) =>
    textMail(
      to,
      prefix,
      bytes,
      i === 0
        ? [`Message-ID: <${rootIdOf(prefix)}>`]
        : [
            `Message-ID: <${prefix}-${String(i)}@example.com>`,
            `References: <${rootIdOf(prefix)}>`,
            `In-Reply-To: <${rootIdOf(prefix)}>`,
          ],
    ),
  );
}

/** The id of a thread seeded by threadMails in the INBOX, as the server derives it. */
function threadIdOf(account: Account, prefix: string): string {
  return encodeThreadId({
    kind: 'references',
    account: account.key,
    mailbox: 'INBOX',
    rootMessageId: rootIdOf(prefix),
  });
}

interface Mails {
  warmup: string;
  ok: string;
  large: string;
  forward: string;
  /** A RAW_MESSAGE_BYTES text mail. */
  raw: string;
  /**
   * In the Drafts mailbox: a 1 KiB draft for the warm-up and a --forward-mib one, and the same pair
   * for update-draft-queued, as an update replaces its draft and update-draft runs first.
   */
  warmupDraft: string;
  draft: string;
  queuedWarmupDraft: string;
  queuedDraft: string;
  /** Thread ids, set only when seeded for a thread scenario: a 2-message 1 KiB thread, and one of THREAD_MESSAGE_LIMIT messages. */
  warmupThread?: string;
  thread?: string;
}

/** The message ids of every message in `path`, by subject. */
async function idsBySubject(
  client: ImapFlow,
  account: Account,
  path: string,
): Promise<Map<string, string>> {
  const mailbox = await client.mailboxOpen(path);
  const ids = new Map<string, string>();
  for await (const msg of client.fetch('1:*', { uid: true, envelope: true })) {
    const ref = {
      account: account.key,
      mailbox: path,
      uidValidity: String(mailbox.uidValidity),
      uid: msg.uid,
    };
    ids.set(msg.envelope?.subject ?? '', encodeMessageId(ref));
  }
  return ids;
}

/**
 * Creates the WRITE_MAILBOXES folders the server's writer uses (the Sent copy goes there),
 * appends the five test mails to the account's INBOX and the four drafts to its Drafts, and
 * returns their message ids. With `withThreads` it also appends the two threads to the INBOX.
 */
async function seedMails(account: Account, withThreads: boolean): Promise<Mails> {
  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: false,
    doSTARTTLS: false,
    auth: { user: account.username, pass: GREENMAIL_PASSWORD },
    logger: false,
  });
  await client.connect();
  for (const path of Object.values(WRITE_MAILBOXES)) await client.mailboxCreate(path);
  const to = account.address;
  const mails = {
    warmup: mailWithAttachment(to, 'warmup', 'warmup.bin', randomBytes(1024)),
    ok: mailWithAttachment(to, 'ok', 'ok.bin', randomBytes(okBytes)),
    large: mailWithAttachment(to, 'large', 'large.bin', randomBytes(largeBytes)),
    forward: mailWithAttachment(to, 'forward', 'forward.bin', randomBytes(forwardBytes)),
    raw: textMail(to, 'raw', RAW_MESSAGE_BYTES),
  };
  for (const raw of Object.values(mails)) await client.append('INBOX', raw);
  if (withThreads) {
    for (const raw of threadMails(to, 'warmupThread', 2, 1024)) await client.append('INBOX', raw);
    for (const raw of threadMails(to, 'thread', THREAD_MESSAGE_LIMIT, THREAD_MESSAGE_BYTES)) {
      await client.append('INBOX', raw);
    }
  }
  const drafts = {
    warmupDraft: mailWithAttachment(to, 'warmupDraft', 'warmup-draft.bin', randomBytes(1024)),
    draft: mailWithAttachment(to, 'draft', 'draft.bin', randomBytes(forwardBytes)),
    queuedWarmupDraft: mailWithAttachment(
      to,
      'queuedWarmupDraft',
      'warmup-draft.bin',
      randomBytes(1024),
    ),
    queuedDraft: mailWithAttachment(to, 'queuedDraft', 'draft.bin', randomBytes(forwardBytes)),
  };
  for (const raw of Object.values(drafts)) {
    await client.append(WRITE_MAILBOXES.drafts, raw, ['\\Draft', '\\Seen']);
  }
  const ids = new Map([
    ...(await idsBySubject(client, account, 'INBOX')),
    ...(await idsBySubject(client, account, WRITE_MAILBOXES.drafts)),
  ]);
  await client.logout();
  const id = (subject: keyof Mails): string => {
    const found = ids.get(subject);
    if (found === undefined) throw new Error(`mail "${subject}" not found after append`);
    return found;
  };
  return {
    warmup: id('warmup'),
    ok: id('ok'),
    large: id('large'),
    forward: id('forward'),
    raw: id('raw'),
    warmupDraft: id('warmupDraft'),
    draft: id('draft'),
    queuedWarmupDraft: id('queuedWarmupDraft'),
    queuedDraft: id('queuedDraft'),
    ...(withThreads && {
      warmupThread: threadIdOf(account, 'warmupThread'),
      thread: threadIdOf(account, 'thread'),
    }),
  };
}

/** The measured server process and its IPC replies. */
class ServerProcess {
  private readonly stderr: string[] = [];
  private readonly exited: Promise<number | null>;

  private constructor(private readonly child: ChildProcess) {
    child.stderr?.on('data', (chunk: Buffer) => this.stderr.push(chunk.toString('utf8')));
    this.exited = once(child, 'exit').then((args) => z.number().nullable().parse(args[0]));
  }

  static async start(gm: GreenMail): Promise<{ server: ServerProcess; ready: Ready }> {
    const args: ServerArgs = [
      gm.account.imap.host,
      String(gm.account.imap.port),
      String(gm.account.smtp.port),
    ];
    const child = fork(SERVER_SCRIPT, args, {
      execArgv: ['--import', 'tsx', `--max-old-space-size=${String(heapMib)}`, '--expose-gc'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const server = new ServerProcess(child);
    const ready = await server.reply(readySchema);
    return { server, ready };
  }

  /** The next IPC message, or an error with the child's stderr if the child dies first. */
  private async reply<T>(schema: z.ZodType<T>): Promise<T> {
    const message = once(this.child, 'message').then((args) => schema.parse(args[0]));
    const died = this.exited.then((code) => {
      throw new Error(`server exited (${String(code)}): ${this.stderr.join('').slice(-2000)}`);
    });
    return Promise.race([message, died]);
  }

  async ask(command: Exclude<Command, 'exit'>): Promise<Report> {
    this.child.send(command);
    return this.reply(reportSchema);
  }

  /** Racing a scenario against this keeps a crashed server (OOM) from hanging the run. */
  get died(): Promise<never> {
    return this.exited.then((code) => {
      throw new Error(`server exited (${String(code)}) during the scenario`);
    });
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.send('exit' satisfies Command);
    await this.exited;
  }
}

async function connect(ready: Ready): Promise<Client> {
  const url = new URL(MCP_PATH, `http://127.0.0.1:${String(ready.port)}`);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer ${ready.token}` } },
  });
  const client = new Client({ name: 'measure-attachment-memory', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

const toolResultSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(
    z.union([
      z.object({ type: z.literal('text'), text: z.string() }),
      z.object({ type: z.literal('resource'), resource: z.object({ blob: z.string() }) }),
    ]),
  ),
});
const attachmentsSchema = z.object({
  attachments: z.tuple([z.object({ attachmentId: z.string() })]),
});

async function attachmentIdOf(client: Client, messageId: string): Promise<string> {
  const result = toolResultSchema.parse(
    await client.callTool({ name: 'get_message', arguments: { messageId, format: 'metadata' } }),
  );
  const text = result.content.find((c) => c.type === 'text');
  if (text?.type !== 'text') throw new Error('get_message answered without text');
  return attachmentsSchema.parse(JSON.parse(text.text)).attachments[0].attachmentId;
}

/** One download_attachment call; returns 'ok' (checked length), the error text, or a mismatch. */
async function download(
  client: Client,
  messageId: string,
  attachmentId: string,
  expectedBytes: number,
): Promise<string> {
  const result = toolResultSchema.parse(
    await client.callTool(
      { name: 'download_attachment', arguments: { messageId, attachmentId } },
      { timeout: 120_000 },
    ),
  );
  const first = result.content[0];
  if (result.isError === true)
    return first?.type === 'text' ? (first.text.split(':')[0] ?? '') : '?';
  if (first?.type !== 'resource') return 'no resource';
  const decoded = Buffer.byteLength(first.resource.blob, 'base64');
  return decoded === expectedBytes ? 'ok' : `${String(decoded)} bytes`;
}

const threadSchema = z.object({ messages: z.array(z.unknown()) });

/** One get_thread (plain) call: 'ok' (checked message count), the error code, or a mismatch. */
async function getThread(client: Client, threadId: string): Promise<string> {
  const result = toolResultSchema.parse(
    await client.callTool(
      { name: 'get_thread', arguments: { threadId, format: 'plain' } },
      { timeout: 300_000 },
    ),
  );
  const first = result.content[0];
  if (first?.type !== 'text') return 'no text';
  if (result.isError === true) return first.text.split(':')[0] ?? '';
  const count = threadSchema.parse(JSON.parse(first.text)).messages.length;
  return count === THREAD_MESSAGE_LIMIT ? 'ok' : `${String(count)} messages`;
}

/** One get_message call in raw format: 'ok' or the error code. */
async function getRaw(client: Client, messageId: string): Promise<string> {
  const result = toolResultSchema.parse(
    await client.callTool(
      { name: 'get_message', arguments: { messageId, format: 'raw' } },
      { timeout: 300_000 },
    ),
  );
  const first = result.content[0];
  if (first?.type !== 'text') return 'no text';
  return result.isError === true ? (first.text.split(':')[0] ?? '') : 'ok';
}

const sentSchema = z.object({ warnings: z.array(z.string()) });

/** One send or forward call; returns 'ok', 'warning' (sent, with warnings) or the error code. */
async function outgoing(client: Client, name: string, args: object): Promise<string> {
  const result = toolResultSchema.parse(
    await client.callTool({ name, arguments: { ...args } }, { timeout: 120_000 }),
  );
  const first = result.content[0];
  if (first?.type !== 'text') return 'no text';
  if (result.isError === true) return first.text.split(':')[0] ?? '';
  return sentSchema.parse(JSON.parse(first.text)).warnings.length === 0 ? 'ok' : 'warning';
}

/** A send from `account` with one attachment, `content` in base64. */
function sendFrom(client: Client, account: Account, content: string): Promise<string> {
  return outgoing(client, 'send', {
    account: account.id,
    to: [RECIPIENT],
    subject: 'measured send',
    body: 'See the attachment.',
    attachments: [{ content, filename: 'send.bin' }],
  });
}

function forward(client: Client, messageId: string): Promise<string> {
  return outgoing(client, 'forward', { messageId, to: [RECIPIENT], forwardText: 'FYI' });
}

/** An update_draft that replaces the draft's attachments with one, `content` in base64. */
function updateDraft(client: Client, draftId: string, content: string): Promise<string> {
  return outgoing(client, 'update_draft', {
    draftId,
    subject: 'measured update',
    attachments: [{ content, filename: 'update.bin' }],
  });
}

/** The send scenarios' attachment in base64, built once (about 13.3 MiB of text). */
const sendContent = randomBytes(SEND_ATTACHMENT_BYTES).toString('base64');
const warmupContent = randomBytes(1024).toString('base64');

interface Row {
  scenario: string;
  outcome: string;
  ms: number;
  baseline: Report;
  peak: Report;
}

interface AccountMails {
  alice: Mails;
  bob: Mails;
}

async function measure(gm: GreenMail, all: AccountMails, scenario: Scenario): Promise<Row> {
  const { server, ready } = await ServerProcess.start(gm);
  const client = await connect(ready);
  try {
    // Warm-up: every code path of a download once, with a 1 KiB attachment. bob's IMAP connection
    // opens here only when the scenario uses it, so the other scenarios measure one connection.
    const warmUp = async (mails: Mails): Promise<() => Promise<string>> => {
      const warmupId = await attachmentIdOf(client, mails.warmup);
      await download(client, mails.warmup, warmupId, 1024);
      const okId = await attachmentIdOf(client, mails.ok);
      return () => download(client, mails.ok, okId, okBytes);
    };
    const mails = all.alice;
    const ok = await warmUp(mails);
    const largeId = await attachmentIdOf(client, mails.large);
    const bobOk = scenario === 'two-accounts' ? await warmUp(all.bob) : ok;
    // Warm-up of the write paths with a 1 KiB attachment, on each account the scenario uses.
    const both = scenario.endsWith('-two-accounts');
    const senders = both ? [gm.account, gm.bob] : [gm.account];
    // The accounts whose mails the scenario uses (forwards, threads).
    const forwarded = both ? [all.alice, all.bob] : [all.alice];
    if (scenario.startsWith('send')) {
      for (const sender of senders) await sendFrom(client, sender, warmupContent);
    }
    if (scenario.startsWith('forward')) {
      for (const own of forwarded) await forward(client, own.warmup);
    }
    if (scenario === 'update-draft') await updateDraft(client, mails.warmupDraft, warmupContent);
    if (scenario === 'update-draft-queued') {
      await updateDraft(client, mails.queuedWarmupDraft, warmupContent);
      await sendFrom(client, gm.bob, warmupContent);
    }
    // Warm-up of the read paths: a 2-message thread (the outcome is not checked), a 1 KiB raw.
    const seeded = (threadId: string | undefined): string => {
      if (threadId === undefined) throw new Error('thread scenarios need seeded threads');
      return threadId;
    };
    if (scenario.startsWith('thread')) {
      for (const own of forwarded) await getThread(client, seeded(own.warmupThread));
    }
    if (scenario === 'raw') await getRaw(client, mails.warmup);

    const baseline = await server.ask('baseline');
    const started = performance.now();
    const run = async (): Promise<string[]> => {
      switch (scenario) {
        case 'one':
          return [await ok()];
        case 'sequential': {
          const outcomes: string[] = [];
          for (let i = 0; i < n; i++) outcomes.push(await ok());
          return outcomes;
        }
        case 'parallel':
          return Promise.all(Array.from({ length: n }, ok));
        case 'too-large':
          return [await download(client, mails.large, largeId, largeBytes)];
        case 'two-accounts':
          return Promise.all([ok(), bobOk()]);
        case 'send':
        case 'send-two-accounts':
          return Promise.all(senders.map((sender) => sendFrom(client, sender, sendContent)));
        case 'forward':
        case 'forward-two-accounts':
          return Promise.all(forwarded.map((own) => forward(client, own.forward)));
        case 'update-draft':
          return [await updateDraft(client, mails.draft, sendContent)];
        case 'update-draft-queued':
          // Whichever reaches the slot first runs while the other waits with its arguments.
          return Promise.all([
            updateDraft(client, mails.queuedDraft, sendContent),
            sendFrom(client, gm.bob, sendContent),
          ]);
        case 'thread':
        case 'thread-two-accounts':
          return Promise.all(forwarded.map((own) => getThread(client, seeded(own.thread))));
        case 'raw':
          return [await getRaw(client, mails.raw)];
      }
    };
    const outcomes = await Promise.race([run(), server.died]);
    const ms = Math.round(performance.now() - started);
    // Two sampler ticks, so the maxima include the state right after the last answer.
    await new Promise((resolve) => setTimeout(resolve, 2 * SAMPLE_INTERVAL_MS));
    const peak = await server.ask('report');
    const outcome = [...new Set(outcomes)].join('/');
    return { scenario: `${scenario} x${String(outcomes.length)}`, outcome, ms, baseline, peak };
  } finally {
    await client.close();
    await server.stop();
  }
}

const mib = (bytes: number): string => (bytes / MIB).toFixed(1);

function printTable(rows: Row[]): void {
  const header = [
    'scenario',
    'outcome',
    'ms',
    'base rss',
    'base maxRSS',
    'peak maxRSS',
    'peak-base',
    'max rss*',
    'd heapUsed*',
    'd external*',
    'd arrayBuf*',
  ];
  const body = rows.map(({ scenario, outcome, ms, baseline, peak }) => {
    const base = baseline.current;
    const max = peak.sampledMax;
    return [
      scenario,
      outcome,
      String(ms),
      mib(base.rss),
      mib(baseline.maxRssKiB * 1024),
      mib(peak.maxRssKiB * 1024),
      mib(peak.maxRssKiB * 1024 - base.rss),
      mib(max.rss),
      mib(max.heapUsed - base.heapUsed),
      mib(max.external - base.external),
      mib(max.arrayBuffers - base.arrayBuffers),
    ];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]?.length ?? 0)));
  const line = (cells: string[]): string =>
    cells.map((c, i) => (i < 2 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join('  ');
  const out = [line(header), ...body.map(line)];
  process.stdout.write(`${out.join('\n')}\n`);
}

process.stdout.write(
  `ok attachment ${mib(okBytes)} MiB, too-large one ${mib(largeBytes)} MiB, n=${String(n)}, ` +
    `sent one ${mib(SEND_ATTACHMENT_BYTES)} MiB, forwarded and draft one ${mib(forwardBytes)} MiB, ` +
    `thread ${String(THREAD_MESSAGE_LIMIT)} x ${mib(THREAD_MESSAGE_BYTES)} MiB, raw ${mib(RAW_MESSAGE_BYTES)} MiB, ` +
    `server --max-old-space-size=${String(heapMib)}, ${process.platform} node ${process.version}\n`,
);
const gm = await startGreenMail();
try {
  const withThreads = scenarios.some((s) => s.startsWith('thread'));
  const mails = {
    alice: await seedMails(gm.account, withThreads),
    bob: await seedMails(gm.bob, withThreads),
  };
  const rows: Row[] = [];
  for (const scenario of scenarios) {
    try {
      rows.push(await measure(gm, mails, scenario));
    } catch (err) {
      process.stdout.write(`${scenario}: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  printTable(rows);
  process.stdout.write(
    'MiB. base = after warm-up and a full GC; maxRSS = process.resourceUsage().maxRSS (whole ' +
      'process life); peak-base = peak maxRSS - base rss.\n' +
      `* sampled every ${String(SAMPLE_INTERVAL_MS)} ms, so it misses peaks inside one synchronous ` +
      'step; d = sampled max - base. arrayBuffers is part of external.\n',
  );
} finally {
  await gm.container.stop();
}
