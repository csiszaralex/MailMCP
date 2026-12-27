import * as z from 'zod';
import { assertLevel, levelAllows } from '../config/levels.js';
import { filterOf, type AccountFilter } from '../config/snapshot.js';
import type { AccessLevel, Account } from '../config/types.js';
import { MailError } from '../errors.js';
import { describeRule } from '../filter/rule.js';
import { decodeMessageId, decodeThreadId } from '../ids.js';
import type { LogTarget } from '../log.js';
import { assertOwnAccount } from '../mail/ref-checks.js';
import type { MailWriter } from '../mail/write-types.js';
import type { ToolDeps } from './read-tools.js';

export interface ToolScope {
  /**
   * The accounts the endpoint serves, with their effective level. Ask the mail layer by
   * account.key and never hand it one of these objects: a credential is looked up by the mail
   * layer's own account object (CredentialLookup).
   */
  accounts: readonly Account[];
  /** The built-in /mcp: always takes the account parameter and has no title (D63). */
  builtIn: boolean;
  /** Display name of the endpoint, for the server title; unused when builtIn. */
  name: string;
  /** Endpoint.filters: what of each account may be seen here, by account key. */
  filters: ReadonlyMap<string, AccountFilter>;
}

/** The account of an endpoint that names it in its texts instead of taking a parameter (D53). */
export function singleAccount(scope: ToolScope): Account | undefined {
  return !scope.builtIn && scope.accounts.length === 1 ? scope.accounts[0] : undefined;
}

/**
 * An account as the model reads it (D52): id, the name if it says more than the id, address,
 * provider, level and the owner's description, for the server instructions.
 */
export function accountSummary(account: Account): string {
  const kind = account.provider === 'gmail' ? 'Gmail' : 'IMAP';
  const what = account.description === undefined ? '' : `: ${account.description}`;
  const name = account.name === account.id ? '' : `${account.name}, `;
  return `${account.id} = ${name}${account.address} (${kind}, ${account.level})${what}`;
}

/**
 * The owner's filter of an account as the model reads it (D111), or null without one. With two
 * rules it says that a message has to pass both (D91): the sentences alone would read as either.
 */
export function filterText(scope: ToolScope, account: Account): string | null {
  const filter = filterOf(scope.filters, account.key);
  switch (filter.kind) {
    case 'none':
      return null;
    case 'broken':
      return "The owner's filter is broken, so no mail of this account can be read.";
    case 'rules':
      return [
        ...(filter.rules.length > 1 ? ['Two filters apply, and a message has to pass both.'] : []),
        ...filter.rules.map(describeRule),
      ].join(' ');
  }
}

/**
 * The ids of those accounts that have a filter (D113). Whether it hid anything from a call is never
 * told: repeated queries would read the hidden mail out through that.
 */
export function filteredAccounts(scope: ToolScope, asked: readonly Account[]): string[] {
  return asked.filter((a) => filterOf(scope.filters, a.key).kind !== 'none').map((a) => a.id);
}

/**
 * The same whatever the accounts' settings are (D75): claude.ai ties "Always allow" to the tool
 * and top-level parameter descriptions. The enum lists the ids.
 */
export const ACCOUNT_PARAM_DESCRIPTION = 'Account id, as list_accounts lists them.';

export function accountIdSchema(accounts: readonly Account[]) {
  const [first, ...rest] = accounts.map((a) => a.id);
  if (first === undefined) throw new Error('at least one account is required');
  return z.enum([first, ...rest]).describe(ACCOUNT_PARAM_DESCRIPTION);
}

/**
 * The schema of a tool that accepts an account without listing it, so the texts stay as they are:
 * an account-taking tool on a single-account endpoint, and on every endpoint a tool that works
 * from an id. A client may send one anyway, from an older tool list or because sibling tools take
 * it. It must reach the handler to be checked, not be dropped (D63).
 */
export function withUnlistedAccount<T extends z.ZodRawShape>(fields: T) {
  const listed = z.object(fields);
  const accepted = z.object({ ...fields, account: z.string().optional() });
  return { '~standard': { ...accepted['~standard'], jsonSchema: listed['~standard'].jsonSchema } };
}

/**
 * On a single-account endpoint, puts the account into a tool's title and description (D53): a
 * client that has one connector per account lists the same tools for each, and asks for permission
 * by tool. Elsewhere the account is a parameter, so the titles and descriptions stay.
 */
export function accountNamer(
  scope: ToolScope,
): <T extends { title: string; description: string }>(config: T) => T {
  const account = singleAccount(scope);
  if (account === undefined) return (config) => config;
  return (config) => ({
    ...config,
    title: `${config.title} (${account.id})`,
    description: `Mail account: ${account.id} (${account.address}). ${config.description}`,
  });
}

/** The accounts of the scope whose level allows `need` (D15). */
export function accountsAllowing(scope: ToolScope, need: AccessLevel): Account[] {
  return scope.accounts.filter((a) => levelAllows(a.level, need));
}

/**
 * What send, reply and forward carry when the owner wants to be asked before a send from any of
 * the `sending` accounts (D64). It asks the client to confirm each call; the server enforces only
 * the level. The mark is per tool, so one such account is enough.
 */
export function askMeta(sending: readonly Account[]): { _meta?: Record<string, boolean> } {
  return sending.some((a) => a.askBeforeSend)
    ? { _meta: { 'anthropic/requiresUserInteraction': true } }
    : {};
}

export const NO_TARGET: LogTarget = { account: null, id: null };

/** Log label of a message id: its account key and the opaque id; nothing for an invalid id. */
export function messageTarget(messageId: string): LogTarget {
  try {
    return { account: decodeMessageId(messageId).account, id: messageId };
  } catch {
    return NO_TARGET;
  }
}

/** Log label of a thread id; a references thread id embeds a Message-ID header, so only its account key. */
export function threadTarget(threadId: string): LogTarget {
  try {
    const ref = decodeThreadId(threadId);
    return { account: ref.account, id: ref.kind === 'gmail' ? threadId : null };
  } catch {
    return NO_TARGET;
  }
}

export interface ScopeHelpers {
  /**
   * The scope's account with this key, which a message or thread id carries; unknown_account if the
   * endpoint does not offer it. The error leaves out the key, which is never shown (D54).
   */
  readonly byKey: (key: string) => Account;
  /** The scope's account with this AI id, as the account parameter gives it; else unknown_account. */
  readonly byId: (id: string) => Account;
  /**
   * Log label of a call that takes one account: the key of the account onlyAccount returns, or null
   * where that throws; never throws itself.
   */
  readonly requestedKey: (requested: string | undefined) => string | null;
  /**
   * The account a call works with. A given id is always looked up, even where the account is
   * implied (D63); without one it is the endpoint's single account, or invalid_argument.
   */
  readonly onlyAccount: (requested: string | undefined) => Account;
  /**
   * The account a message or thread id belongs to: `accountKey` is the key the id carries. An
   * account given next to the id must be that one, else invalid_argument; one that the endpoint
   * does not offer, given or carried by the id, is unknown_account.
   */
  readonly accountOfId: (accountKey: string, requested: string | undefined) => Account;
}

export function scopeHelpers(scope: ToolScope): ScopeHelpers {
  const single = singleAccount(scope);
  const byId = (id: string): Account => {
    const found = scope.accounts.find((a) => a.id === id);
    if (found === undefined) {
      throw new MailError('unknown_account', `Account "${id}" is not available on this endpoint.`);
    }
    return found;
  };
  const byKey = (key: string): Account => {
    const found = scope.accounts.find((a) => a.key === key);
    if (found === undefined) {
      throw new MailError(
        'unknown_account',
        'This id belongs to an account that is not available on this endpoint.',
      );
    }
    return found;
  };
  return {
    byKey,
    byId,
    requestedKey: (requested) => {
      const account =
        requested === undefined ? single : scope.accounts.find((a) => a.id === requested);
      return account?.key ?? null;
    },
    onlyAccount: (requested) => {
      if (requested !== undefined) return byId(requested);
      if (single === undefined) {
        throw new MailError('invalid_argument', 'The account parameter is required.');
      }
      return single;
    },
    accountOfId: (accountKey, requested) => {
      const chosen = requested === undefined ? undefined : byId(requested);
      const owner = byKey(accountKey);
      if (chosen !== undefined) assertOwnAccount(chosen, owner.key);
      return owner;
    },
  };
}

/**
 * The writer of an account, by its key, for a tool that needs `need`: the endpoint scope first
 * (unknown_account), then the level (not_permitted), then the writer.
 */
export function levelWriter(
  scope: ToolScope,
  deps: ToolDeps,
  need: AccessLevel,
): (accountKey: string) => MailWriter {
  const { byKey } = scopeHelpers(scope);
  return (accountKey) => {
    const account = byKey(accountKey);
    assertLevel(account, need);
    return deps.writerFor(account.key);
  };
}
