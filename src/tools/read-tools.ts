import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { searchAccounts } from '../aggregate/search.js';
import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';
import { decodeCursor, decodeMessageId, decodeThreadId, encodeCursor } from '../ids.js';
import type { Logger, LogTarget } from '../log.js';
import { ATTACHMENT_LIMIT_BYTES, THREAD_MESSAGE_LIMIT } from '../mail/imap-provider.js';
import { parseGmailWebRef } from '../gmail-web.js';
import type { MailProvider, MessageDetail, MessageSummary, ThreadPage } from '../mail/types.js';
import { gmailMessage, gmailThread } from './gmail-lookup.js';
import type { MailWriter } from '../mail/write-types.js';
import { runHeavy, runHeavyIf } from './heavy.js';
import { jsonResult, toolRunner, ToolFailure, UNTRUSTED_NOTE } from './result.js';
import {
  accountIdSchema,
  accountNamer,
  filteredAccounts,
  filterText,
  messageTarget,
  NO_TARGET,
  scopeHelpers,
  singleAccount,
  threadTarget,
  type ToolScope,
  withUnlistedAccount,
} from './scope.js';

export interface ToolDeps {
  providerFor(accountKey: string): MailProvider;
  writerFor(accountKey: string): MailWriter;
  log: Logger;
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

/**
 * get_message, get_thread and get_draft list attachments with the server's size
 * (AttachmentInfo.size), which a model would otherwise read as the file size.
 */
export const ATTACHMENT_SIZE_NOTE =
  "An attachment's size is its encoded size on the server: a base64 file is about 3/4 of it.";
/** get_message and get_thread also take what the Gmail web interface shows (D51). */
export const GMAIL_LINK_NOTE =
  'A Gmail web link (https://mail.google.com/mail/u/0/#inbox/...) or its last segment also works; every Gmail account on this endpoint is searched for it.';
/** Most messages per page of search and list_drafts (spec: at most 50 per page). */
export const PAGE_SIZE_LIMIT = 50;
const pageSizeSchema = z.int().min(1).max(PAGE_SIZE_LIMIT).default(20);
const viewSchema = z.enum(['ids', 'metadata', 'minimal']).default('minimal');
const formatSchema = z.enum(['metadata', 'plain', 'html', 'raw']).default('plain');
type View = z.infer<typeof viewSchema>;

function shape(message: MessageSummary, view: View): object {
  if (view === 'ids')
    return { id: message.id, threadId: message.threadId, account: message.account };
  if (view === 'metadata') {
    return Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'subject'));
  }
  return message;
}

export function registerReadTools(server: McpServer, scope: ToolScope, deps: ToolDeps): void {
  const single = singleAccount(scope) !== undefined;
  const named = accountNamer(scope);
  const { byId, requestedKey, onlyAccount, accountOfId } = scopeHelpers(scope);
  /** The provider of the account a message or thread id names; a given account must be the same. */
  const providerOf = (accountKey: string, requested: string | undefined): MailProvider =>
    deps.providerFor(accountOfId(accountKey, requested).key);
  const run = toolRunner(deps.log);
  /**
   * Where a Gmail link is looked up (D51): the endpoint's Gmail accounts, in config order, or only
   * the given account. The link fits no other kind of account, so giving one is a conflict.
   */
  const gmailAccounts = (requested: string | undefined): Account[] => {
    if (requested === undefined) return scope.accounts.filter((a) => a.provider === 'gmail');
    const account = byId(requested);
    if (account.provider !== 'gmail') {
      throw new MailError(
        'invalid_argument',
        `Account "${account.id}" is not a Gmail account, so a Gmail link cannot be looked up in it.`,
      );
    }
    return [account];
  };
  const providersOf = (accounts: readonly Account[]): MailProvider[] =>
    accounts.map((a) => deps.providerFor(a.key));
  const accountTarget = (requested: string | undefined): LogTarget => ({
    account: requestedKey(requested),
    id: null,
  });

  server.registerTool(
    'list_accounts',
    named({
      title: 'List mail accounts',
      description: `Lists the mail accounts available on this endpoint with their access level and, when the owner gave one, what each is for. ${UNTRUSTED_NOTE}`,
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    }),
    () =>
      run('list_accounts', NO_TARGET, () =>
        Promise.resolve(
          jsonResult(
            scope.accounts.map((a) => ({
              id: a.id,
              name: a.name,
              address: a.address,
              provider: a.provider,
              level: a.level,
              description: a.description ?? null,
              filter: filterText(scope, a),
            })),
          ),
        ),
      ),
  );

  // Without an account no other tool has anything to work on (D63).
  if (scope.accounts.length === 0) return;

  // search
  const searchFields = {
    query: z
      .string()
      .default('')
      .describe(
        'Gmail search syntax. Gmail accounts support all operators. Other accounts support from:, to:, cc:, subject:, after:YYYY/MM/DD, before:YYYY/MM/DD, is:unread|read|starred|unstarred, has:attachment (approximate: matches multipart/mixed mail), in:<mailbox> (inbox, sent, drafts, trash, spam, all or a folder path) and free words (searched as one phrase), each operator once.',
      ),
    pageSize: pageSizeSchema,
    pageToken: z.string().optional().describe('nextPageToken from the previous call.'),
    view: viewSchema.describe('ids: only ids; metadata: no subject; minimal: everything.'),
  };
  const searchMeta = named({
    title: 'Search mail',
    description: `Searches messages, newest first, across all accounts on this endpoint unless an account is given. Each result has a threadId for get_thread. ${UNTRUSTED_NOTE}`,
    annotations: READ_ONLY,
  });
  const handleSearch = (args: {
    query: string;
    pageSize: number;
    pageToken?: string | undefined;
    view: View;
    account?: string | undefined;
  }) =>
    run('search', accountTarget(args.account), async () => {
      const accounts = args.account === undefined ? scope.accounts : [byId(args.account)];
      const result = await searchAccounts(
        accounts.map((a) => deps.providerFor(a.key)),
        args.query,
        args.pageSize,
        args.pageToken,
      );
      const payload = jsonResult({
        messages: result.messages.map((m) => shape(m, args.view)),
        nextPageToken: result.nextPageToken,
        errors: result.errors,
        filteredAccounts: filteredAccounts(scope, accounts),
      });
      if (result.errors.length === accounts.length) {
        // Every account failed: an error for the client, logged with the distinct codes.
        const codes = [...new Set(result.errors.map((e) => e.code))];
        throw new ToolFailure(codes.join(','), payload);
      }
      return payload;
    });
  if (single) {
    server.registerTool(
      'search',
      { ...searchMeta, inputSchema: withUnlistedAccount(searchFields) },
      handleSearch,
    );
  } else {
    server.registerTool(
      'search',
      {
        ...searchMeta,
        inputSchema: z.object({
          ...searchFields,
          account: accountIdSchema(scope.accounts).optional(),
        }),
      },
      handleSearch,
    );
  }

  server.registerTool(
    'get_message',
    named({
      title: 'Get a message',
      description: `Returns one message with its attachment list. format: plain (default), html, metadata or raw. ${ATTACHMENT_SIZE_NOTE} ${UNTRUSTED_NOTE}`,
      inputSchema: withUnlistedAccount({
        messageId: z.string().describe(`A message id. ${GMAIL_LINK_NOTE}`),
        format: formatSchema,
      }),
      annotations: READ_ONLY,
    }),
    (args, ctx) =>
      run('get_message', messageTarget(args.messageId), async () => {
        // An invalid or foreign id or account fails here, before the call waits for the heavy slot.
        const web = parseGmailWebRef(args.messageId);
        let load: () => Promise<MessageDetail>;
        if (web === null) {
          const ref = decodeMessageId(args.messageId);
          const provider = providerOf(ref.account, args.account);
          load = () => provider.getMessage(ref, args.format);
        } else {
          const accounts = gmailAccounts(args.account);
          const chosen = args.account !== undefined;
          load = () => gmailMessage(providersOf(accounts), web, args.format, chosen);
        }
        return runHeavyIf(args.format === 'raw', ctx.mcpReq.signal, async () =>
          jsonResult(await load()),
        );
      }),
  );

  server.registerTool(
    'get_thread',
    named({
      title: 'Get a conversation',
      description: `Returns the messages of a conversation in chronological order: the newest ${String(THREAD_MESSAGE_LIMIT)} at most, with olderOmitted counting the older ones left out. format: plain (default), html or metadata; raw only through get_message. ${ATTACHMENT_SIZE_NOTE} ${UNTRUSTED_NOTE}`,
      inputSchema: withUnlistedAccount({
        threadId: z.string().describe(`A thread id. ${GMAIL_LINK_NOTE}`),
        format: formatSchema,
      }),
      annotations: READ_ONLY,
    }),
    (args, ctx) =>
      run('get_thread', threadTarget(args.threadId), async () => {
        const web = parseGmailWebRef(args.threadId);
        let load: () => Promise<ThreadPage>;
        if (web === null) {
          const ref = decodeThreadId(args.threadId);
          const provider = providerOf(ref.account, args.account);
          load = () => provider.getThread(ref, args.format);
        } else {
          const accounts = gmailAccounts(args.account);
          const chosen = args.account !== undefined;
          load = () => gmailThread(providersOf(accounts), web, args.format, chosen);
        }
        // Up to THREAD_MESSAGE_LIMIT bodies of BODY_TEXT_LIMIT_BYTES each. metadata fetches no body,
        // and getThread refuses raw before any download.
        const bodies = args.format === 'plain' || args.format === 'html';
        return runHeavyIf(bodies, ctx.mcpReq.signal, async () => jsonResult(await load()));
      }),
  );

  server.registerTool(
    'download_attachment',
    named({
      title: 'Download an attachment',
      description: `Returns an attachment file (max ${String(ATTACHMENT_LIMIT_BYTES / (1024 * 1024))} MB, the decoded file). Take attachmentId from get_message. ${UNTRUSTED_NOTE}`,
      inputSchema: withUnlistedAccount({ messageId: z.string(), attachmentId: z.string() }),
      annotations: READ_ONLY,
    }),
    (args, ctx) =>
      run('download_attachment', messageTarget(args.messageId), async () => {
        const ref = decodeMessageId(args.messageId);
        const provider = providerOf(ref.account, args.account);
        // The slot covers the download and the base64 copy below.
        return runHeavy(ctx.mcpReq.signal, async () => {
          const file = await provider.downloadAttachment(ref, args.attachmentId);
          return {
            content: [
              {
                type: 'resource',
                resource: {
                  uri: `mailmcp://attachment/${encodeURIComponent(args.messageId)}/${encodeURIComponent(args.attachmentId)}`,
                  mimeType: file.mimeType,
                  blob: file.data.toString('base64'),
                },
              },
              { type: 'text', text: `File name: ${file.filename}` },
            ],
          };
        });
      }),
  );

  // list_labels and list_drafts need one account
  const labelsMeta = named({
    title: 'List labels and folders',
    description: `Lists Gmail labels or IMAP folders, with special-use flags such as \\Sent or \\Trash. ${UNTRUSTED_NOTE}`,
    annotations: READ_ONLY,
  });
  const handleLabels = (args: { account?: string | undefined }) =>
    run('list_labels', accountTarget(args.account), async () =>
      jsonResult(await deps.providerFor(onlyAccount(args.account).key).listLabels()),
    );

  const draftsFields = {
    pageSize: pageSizeSchema,
    pageToken: z.string().optional(),
  };
  const draftsMeta = named({
    title: 'List drafts',
    description: `Lists draft messages, newest first. Read one with get_draft. ${UNTRUSTED_NOTE}`,
    annotations: READ_ONLY,
  });
  const handleDrafts = (args: {
    pageSize: number;
    pageToken?: string | undefined;
    account?: string | undefined;
  }) =>
    run('list_drafts', accountTarget(args.account), async () => {
      const account = onlyAccount(args.account);
      const { key } = account;
      const offset = args.pageToken === undefined ? 0 : (decodeCursor(args.pageToken)[key] ?? 0);
      const page = await deps.providerFor(key).listDrafts(offset, args.pageSize);
      const nextOffset = offset + page.messages.length;
      return jsonResult({
        drafts: page.messages,
        nextPageToken: nextOffset < page.total ? encodeCursor({ [key]: nextOffset }) : null,
        filteredAccounts: filteredAccounts(scope, [account]),
      });
    });

  if (single) {
    server.registerTool(
      'list_labels',
      { ...labelsMeta, inputSchema: withUnlistedAccount({}) },
      handleLabels,
    );
    server.registerTool(
      'list_drafts',
      { ...draftsMeta, inputSchema: withUnlistedAccount(draftsFields) },
      handleDrafts,
    );
  } else {
    const account = accountIdSchema(scope.accounts);
    server.registerTool(
      'list_labels',
      { ...labelsMeta, inputSchema: z.object({ account }) },
      handleLabels,
    );
    server.registerTool(
      'list_drafts',
      { ...draftsMeta, inputSchema: z.object({ ...draftsFields, account }) },
      handleDrafts,
    );
  }

  server.registerTool(
    'get_draft',
    named({
      title: 'Get a draft',
      description: `Returns one draft (an id from list_drafts). ${ATTACHMENT_SIZE_NOTE} ${UNTRUSTED_NOTE}`,
      inputSchema: withUnlistedAccount({ draftId: z.string(), format: formatSchema }),
      annotations: READ_ONLY,
    }),
    (args, ctx) =>
      run('get_draft', messageTarget(args.draftId), async () => {
        const ref = decodeMessageId(args.draftId);
        const provider = providerOf(ref.account, args.account);
        // The same getMessage as get_message, so raw takes the slot here too.
        return runHeavyIf(args.format === 'raw', ctx.mcpReq.signal, async () =>
          jsonResult(await provider.getMessage(ref, args.format)),
        );
      }),
  );
}
