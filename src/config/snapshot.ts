import { endpointPath, MCP_PATH, resourceUrl } from '../auth/resources.js';
import type { AccountRow, EndpointRow } from '../store/config-store.js';
import { connectionKeyOf } from '../store/secret-box.js';
import { effectiveLevel } from './levels.js';
import type { AccessLevel, Account } from './types.js';

/** The key of /mcp, which is not stored. newKey in names.ts never gives this one. */
export const BUILT_IN_ENDPOINT_KEY = 'mcp';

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
}

/** What the server works from (D65). It is never changed: a save builds a new one. */
export interface Snapshot {
  accounts: readonly AccountRow[];
  /**
   * The accounts by key, with level = limit. The mail layer may only get these objects: a secret
   * is looked up by the object itself (Registry.secretFor). Every snapshot has its own.
   */
  mailAccounts: ReadonlyMap<string, Account>;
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

export function buildSnapshot(
  accounts: readonly AccountRow[],
  endpoints: readonly EndpointRow[],
  publicUrl: URL,
): Snapshot {
  const mailAccounts = new Map(accounts.map((row) => [row.key, toMailAccount(row)]));

  const builtIn: Endpoint = {
    key: BUILT_IN_ENDPOINT_KEY,
    slug: null,
    name: '',
    path: MCP_PATH,
    resource: resourceUrl(publicUrl, MCP_PATH),
    accounts: [...mailAccounts.values()].map((account) => ({ ...account })),
    own: new Map(),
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
    };
  });

  const all = [builtIn, ...stored];
  return {
    accounts: [...accounts],
    mailAccounts,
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
