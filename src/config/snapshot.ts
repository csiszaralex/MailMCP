import { endpointPath, MCP_PATH, resourceUrl } from '../auth/resources.js';
import { isEmptyRule, type FilterRule } from '../filter/rule.js';
import type { AccountRow, EndpointRow, StoredFilter } from '../store/config-store.js';
import { connectionKeyOf } from '../store/secret-box.js';
import { effectiveLevel } from './levels.js';
import type { AccessLevel, Account } from './types.js';

/** The key of /mcp, which is not stored. newKey in names.ts never gives this one. */
export const BUILT_IN_ENDPOINT_KEY = 'mcp';

/** What of one account may be seen: a mail has to pass every rule (D91). */
export type AccountFilter =
  | { kind: 'none' }
  /** A stored filter cannot be read, so nothing may be seen (D110). */
  | { kind: 'broken' }
  /** The account's own first. At least one, and none without a condition. */
  | { kind: 'rules'; rules: readonly FilterRule[] };

/** Every account has an entry (Endpoint.filters); one without is a bug and must not count as none. */
export const filterOf = (filters: ReadonlyMap<string, AccountFilter>, key: string): AccountFilter =>
  filters.get(key) ?? { kind: 'broken' };

export interface Endpoint {
  key: string;
  /** Null for the built-in /mcp. */
  slug: string | null;
  /** Display name; empty for the built-in /mcp. */
  name: string;
  path: string;
  /** The resource identifier its tokens are issued for (D33). */
  resource: string;
  /**
   * The accounts it reaches, at their effective level. Never the objects of
   * Snapshot.mailAccounts, not even on /mcp: ask the mail layer by account.key.
   */
  accounts: readonly Account[];
  /** The levels set on the endpoint itself, by account key, for the admin; empty for /mcp. */
  own: ReadonlyMap<string, AccessLevel>;
  /**
   * What counts here, by account key: the filters of the account and of the endpoint. It has every
   * account of the snapshot, so a missing key must never be taken for "no filter".
   */
  filters: ReadonlyMap<string, AccountFilter>;
  /** The filters stored on the endpoint itself, for the admin; empty for /mcp. */
  ownFilters: ReadonlyMap<string, StoredFilter>;
}

/** What the server works from (D65). It is never changed: a save builds a new one. */
export interface Snapshot {
  accounts: readonly AccountRow[];
  /**
   * The accounts by key, with level = limit. The mail layer may only get these objects: a secret
   * is looked up by the object itself (Registry.secretFor). Every snapshot has its own.
   */
  mailAccounts: ReadonlyMap<string, Account>;
  /**
   * By account key, the filters of the account and of every endpoint, whatever its level: a label
   * that any of them names must not be changed by the AI (D109). Broken if any of them is.
   */
  allFilters: ReadonlyMap<string, AccountFilter>;
  /** The built-in /mcp first, then the stored ones in their order. */
  endpoints: readonly Endpoint[];
  /** The objects of `endpoints` by path. */
  byPath: ReadonlyMap<string, Endpoint>;
  /** The objects of `endpoints` by resource identifier. */
  byResource: ReadonlyMap<string, Endpoint>;
}

/** Names every field, so the sealed secret cannot come along. */
function toMailAccount(row: AccountRow): Account {
  return {
    key: row.key,
    connectionKey: connectionKeyOf(row.sealedSecret),
    id: row.id,
    name: row.name,
    address: row.address,
    username: row.username,
    provider: row.provider,
    auth: row.auth,
    level: row.limit,
    askBeforeSend: row.askBeforeSend,
    signature: row.signature,
    description: row.description,
    imap: row.imap,
    smtp: row.smtp,
    mailboxes: row.mailboxes,
  };
}

function combine(filters: readonly (StoredFilter | null | undefined)[]): AccountFilter {
  const rules: FilterRule[] = [];
  for (const filter of filters) {
    if (filter === null || filter === undefined) continue;
    if (filter.rule === null) return { kind: 'broken' };
    if (!isEmptyRule(filter.rule)) rules.push(filter.rule);
  }
  return rules.length === 0 ? { kind: 'none' } : { kind: 'rules', rules };
}

export function buildSnapshot(
  accounts: readonly AccountRow[],
  endpoints: readonly EndpointRow[],
  publicUrl: URL,
): Snapshot {
  const mailAccounts = new Map(accounts.map((row) => [row.key, toMailAccount(row)]));
  /** For every account its own filter and those of `rows`. */
  const filtersWith = (rows: readonly EndpointRow[]): Map<string, AccountFilter> =>
    new Map(
      accounts.map(({ key, filter }) => [
        key,
        combine([filter, ...rows.map(({ filters }) => filters.get(key))]),
      ]),
    );

  const builtIn: Endpoint = {
    key: BUILT_IN_ENDPOINT_KEY,
    slug: null,
    name: '',
    path: MCP_PATH,
    resource: resourceUrl(publicUrl, MCP_PATH),
    accounts: [...mailAccounts.values()].map((account) => ({ ...account })),
    own: new Map(),
    filters: filtersWith([]),
    ownFilters: new Map(),
  };

  const stored = endpoints.map((row): Endpoint => {
    const path = endpointPath(row.slug);
    return {
      key: row.key,
      slug: row.slug,
      name: row.name,
      path,
      resource: resourceUrl(publicUrl, path),
      accounts: [...mailAccounts.values()].flatMap((account) => {
        const level = effectiveLevel(account.level, row.access.get(account.key) ?? null);
        return level === null ? [] : [{ ...account, level }];
      }),
      own: new Map(row.access),
      filters: filtersWith([row]),
      ownFilters: new Map(row.filters),
    };
  });

  const all = [builtIn, ...stored];
  return {
    accounts: [...accounts],
    mailAccounts,
    allFilters: filtersWith(endpoints),
    endpoints: all,
    byPath: new Map(all.map((endpoint) => [endpoint.path, endpoint])),
    byResource: new Map(all.map((endpoint) => [endpoint.resource, endpoint])),
  };
}

/** The connectionKeys whose account has to sign in to Google again since this change (D83). */
export function signedOutConnectionKeys(previous: Snapshot, current: Snapshot): string[] {
  const marked = ({ accounts }: Snapshot): string[] =>
    accounts
      .filter(({ signInNeeded }) => signInNeeded)
      .map(({ sealedSecret }) => connectionKeyOf(sealedSecret));
  const before = new Set(marked(previous));
  return marked(current).filter((key) => !before.has(key));
}

/** The connectionKeys of `previous` that no account of `current` has any more (D66). */
export function goneConnectionKeys(previous: Snapshot, current: Snapshot): string[] {
  const kept = new Set([...current.mailAccounts.values()].map((account) => account.connectionKey));
  return [...previous.mailAccounts.values()]
    .map((account) => account.connectionKey)
    .filter((key) => !kept.has(key));
}
