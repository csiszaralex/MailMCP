import type { AccountFilter } from '../../src/config/snapshot.js';
import type { Account } from '../../src/config/types.js';
import type { ToolScope } from '../../src/tools/scope.js';

/** A complete account named "a"; pass only the fields a test is about. */
export function testAccount(overrides: Partial<Account> = {}): Account {
  return {
    key: 'a',
    connectionKey: 'a',
    id: 'a',
    name: 'a',
    address: 'a@example.org',
    username: 'a@example.org',
    provider: 'imap',
    auth: 'password',
    level: 'read',
    askBeforeSend: true,
    signature: undefined,
    description: undefined,
    imap: { host: 'mail.example.org', port: 993 },
    smtp: { host: 'mail.example.org', port: 465 },
    mailboxes: {},
    ...overrides,
  };
}

/** An account whose key, id and name are all `id`, as loadConfig builds them from the YAML. */
export function accountNamed(id: string, overrides: Partial<Account> = {}): Account {
  const address = `${id}@example.org`;
  return testAccount({
    key: id,
    connectionKey: id,
    id,
    name: id,
    address,
    username: address,
    ...overrides,
  });
}

/**
 * The scope of the endpoint called `name`; without a name, of the built-in /mcp. Without `filters`
 * no account has one.
 */
export function scopeOf(
  accounts: readonly Account[],
  name?: string,
  filters: ReadonlyMap<string, AccountFilter> = new Map(
    accounts.map((a) => [a.key, { kind: 'none' }]),
  ),
): ToolScope {
  return { accounts, builtIn: name === undefined, name: name ?? '', filters };
}
