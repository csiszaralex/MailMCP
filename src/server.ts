import { readFileSync } from 'node:fs';
import * as z from 'zod';
import { McpServer } from '@modelcontextprotocol/server';
import { parseJsonText } from './boundary.js';
import { filterOf } from './config/snapshot.js';
import { registerReadTools, type ToolDeps } from './tools/read-tools.js';
import { accountSummary, filteredAccounts, filterText, type ToolScope } from './tools/scope.js';
import { registerSendTools } from './tools/send-tools.js';
import { registerWriteTools } from './tools/write-tools.js';

export type { ToolDeps, ToolScope };

const packageSchema = z.object({ name: z.string().min(1), version: z.string().min(1) });

/** Name and version come from package.json (one level above both src/ and dist/). */
export const SERVER_INFO = packageSchema.parse(
  parseJsonText(readFileSync(new URL('../package.json', import.meta.url), 'utf8')),
);

/** The most characters of a filter in the instructions (D111); list_accounts has all of it. */
const FILTER_TEXT_LIMIT = 500;

/** A filter's text for the instructions: on one line, whatever the owner typed, and cut to fit. */
function shortFilterText(text: string): string {
  const line = text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
  if (line.length <= FILTER_TEXT_LIMIT) return line;
  // A character outside the BMP is two code units, and the cut must not fall between them.
  const splits = (line.codePointAt(FILTER_TEXT_LIMIT - 1) ?? 0) > 0xffff;
  const end = splits ? FILTER_TEXT_LIMIT - 1 : FILTER_TEXT_LIMIT;
  return `${line.slice(0, end)} (full text in list_accounts)`;
}

/**
 * What the client hands the model at the start (D52): the accounts of this endpoint, what the
 * owner's filter leaves of them (D111), and with more than one account, which to use when the user
 * names none. Without an account it says so (D63).
 */
export function serverInstructions(scope: ToolScope): string {
  if (scope.accounts.length === 0) {
    return 'No mail account is available on this endpoint. The owner can give it access in the MailMCP admin interface.';
  }
  const lines = scope.accounts.flatMap((a) => {
    const account = `- ${accountSummary(a)}`;
    const filter = filterText(scope, a);
    if (filter === null) return [account];
    const isBroken = filterOf(scope.filters, a.key).kind === 'broken';
    const intro = isBroken ? '' : 'Only part of this mailbox is visible here. ';
    return [account, `  ${intro}${shortFilterText(filter)}`];
  });
  const closing =
    filteredAccounts(scope, scope.accounts).length > 0
      ? [
          'Mail hidden by a filter exists but cannot be read here: say so instead of claiming that it does not exist.',
        ]
      : [];
  if (scope.accounts.length === 1) {
    return ['This endpoint serves one mail account:', ...lines, ...closing].join('\n');
  }
  return [
    'Mail accounts on this endpoint:',
    ...lines,
    'Message, thread and draft ids carry their account, and reply and forward send from the account of the original message.',
    'When the user names no account and the conversation does not make clear which one they mean, ask before searching one account, drafting or sending.',
    ...closing,
  ].join('\n');
}

/** Builds a fresh server for one request (createMcpHandler calls this per request). */
export function buildMcpServer(scope: ToolScope, deps: ToolDeps): McpServer {
  // Tells the endpoints apart in clients that show the title (D63).
  const info = scope.builtIn ? SERVER_INFO : { ...SERVER_INFO, title: `MailMCP ${scope.name}` };
  const server = new McpServer(info, { instructions: serverInstructions(scope) });
  registerReadTools(server, scope, deps);
  registerWriteTools(server, scope, deps);
  registerSendTools(server, scope, deps);
  return server;
}
