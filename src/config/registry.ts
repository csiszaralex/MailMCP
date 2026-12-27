import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import * as z from 'zod';
import { endpointPath, resourceUrl } from '../auth/resources.js';
import type { Clock } from '../auth/tokens.js';
import { filterRuleSchema, isEmptyRule, type FilterRule } from '../filter/rule.js';
import {
  ConfigStore,
  type AccountRow,
  type EndpointRow,
  type StoredFilter,
  type TestRecord,
} from '../store/config-store.js';
import { GrantStore, type GrantRow } from '../store/grant-store.js';
import { OwnDrafts } from '../store/own-drafts.js';
import { inTransaction } from '../store/schema.js';
import { connectionKeyOf, type SecretBox } from '../store/secret-box.js';
import { GMAIL_IMAP, GMAIL_SMTP } from './load.js';
import { foldName, newKey } from './names.js';
import { commonFields, displayNameSchema, serverAddressSchema } from './schema.js';
import { buildSnapshot, type Endpoint, type Snapshot } from './snapshot.js';
import type { AccessLevel, Account, AuthMethod, Provider, Secret, ServerAddress } from './types.js';

/**
 * Why a value is refused. 'locked' is only for a slug a client is signed in on (D61); 'required' and
 * 'password_again' (D56) are only for 'password', the field of either kind of Secret; 'stale' is
 * only for 'key': what is stored changed after the form was built.
 */
export type FieldError = 'invalid' | 'taken' | 'locked' | 'required' | 'password_again' | 'stale';

/**
 * `changed` and `errors` name form fields: those of AccountFields plus 'filter' and 'password' (either
 * kind of Secret), or 'slug', 'name', 'access' and 'filter'. An account or endpoint that is not there
 * (any more), and the built-in /mcp where a stored endpoint is needed, is 'invalid' under the name of
 * the parameter that carried its key: 'key', 'endpointKey' or 'accountKey'.
 */
export type Result<T> =
  { ok: true; value: T; changed: string[] } | { ok: false; errors: Record<string, FieldError> };

/** 'keep': what is stored stays, readable or not; null: no filter, as a rule without a condition. */
export type FilterInput = FilterRule | null | 'keep';

export interface AccountInput {
  id: string;
  name: string;
  address: string;
  /** Blank means the address. */
  username: string;
  provider: Provider;
  /** Both servers are ignored for Gmail, which has fixed ones. */
  imap: ServerAddress;
  smtp: ServerAddress;
  description: string | undefined;
  signature: string | undefined;
  limit: AccessLevel;
  askBeforeSend: boolean;
  filter: FilterInput;
}

export interface EndpointInput {
  slug: string;
  name: string;
  /** By account key; an account that is gone is left out on save. */
  access: ReadonlyMap<string, AccessLevel>;
  /** By account key, whether it has a level or not; a missing key is 'keep'. */
  filters: ReadonlyMap<string, FilterInput>;
}

/** An account's settings under the names the form, `errors` and `changed` use; not its filter. */
type AccountFields = Omit<AccountInput, 'imap' | 'smtp' | 'filter'> & {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
};

/** A change to any of these needs the password or the Google sign-in again (D56, D85). */
export const CONNECTION_FIELDS = [
  'address',
  'provider',
  'username',
  'imapHost',
  'imapPort',
  'smtpHost',
  'smtpPort',
] as const satisfies readonly (keyof AccountFields)[];

/**
 * The rules accounts.yaml has too, plus the display name, under the names of AccountFields. The
 * provider and askBeforeSend have no rule beyond their type.
 */
const accountSchema = z.object({
  id: commonFields.id,
  name: displayNameSchema,
  address: commonFields.address,
  username: commonFields.username,
  imapHost: serverAddressSchema.shape.host,
  imapPort: serverAddressSchema.shape.port,
  smtpHost: serverAddressSchema.shape.host,
  smtpPort: serverAddressSchema.shape.port,
  description: commonFields.description,
  signature: commonFields.signature,
  limit: commonFields.level,
});

const endpointSchema = z.object({ slug: commonFields.id, name: displayNameSchema });

type Errors = Record<string, FieldError>;

/** The fields a failed check names, each as 'invalid'. */
function invalidFields(error: z.ZodError | undefined): Errors {
  return Object.fromEntries(
    (error?.issues ?? []).map((issue) => [String(issue.path[0]), 'invalid' as const]),
  );
}

const fail = (errors: Errors): { ok: false; errors: Errors } => ({ ok: false, errors });

/** Undefined for an optional text that was left blank. */
function optional(text: string | undefined): string | undefined {
  return text === undefined || text.trim() === '' ? undefined : text;
}

/** The account as it is checked and saved: trimmed, with the defaults of its provider filled in. */
export function normalizeAccount(input: AccountInput): AccountInput {
  const address = input.address.trim();
  const server = ({ host, port }: ServerAddress): ServerAddress => ({ host: host.trim(), port });
  return {
    id: input.id.trim(),
    name: input.name.trim(),
    address,
    username: optional(input.username)?.trim() ?? address,
    provider: input.provider,
    imap: input.provider === 'gmail' ? GMAIL_IMAP : server(input.imap),
    smtp: input.provider === 'gmail' ? GMAIL_SMTP : server(input.smtp),
    description: optional(input.description)?.trim(),
    // A form sends CRLF, which would make a stored signature look changed.
    signature: optional(input.signature)?.replaceAll('\r\n', '\n'),
    limit: input.limit,
    askBeforeSend: input.askBeforeSend,
    filter: input.filter,
  };
}

/** Names every field, so a stored row's key and secret cannot come along. */
function fieldsOf(account: Omit<AccountInput, 'filter'>): AccountFields {
  return {
    id: account.id,
    name: account.name,
    address: account.address,
    username: account.username,
    provider: account.provider,
    imapHost: account.imap.host,
    imapPort: account.imap.port,
    smtpHost: account.smtp.host,
    smtpPort: account.smtp.port,
    description: account.description,
    signature: account.signature,
    limit: account.limit,
    askBeforeSend: account.askBeforeSend,
  };
}

const REVISION_CHARS = 16;

function revisionOf(values: readonly (string | number | boolean | null)[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, REVISION_CHARS);
}

/**
 * Names the version of an account a form was built from, so a save cannot undo a change made since.
 * It hashes what saveAccount overwrites: the values of AccountFields, the stored text of the filter,
 * and the connectionKey, which is new with every new secret and so covers `auth` too. No secret,
 * sealed or not, goes in, so a page may carry it. The test result and signInNeeded are left out: a
 * test that finishes meanwhile, or a token Google refuses meanwhile, must not refuse the save.
 */
export function accountRevision(row: AccountRow): string {
  return revisionOf([
    ...Object.values(fieldsOf(row)).map((value) => value ?? null),
    connectionKeyOf(row.sealedSecret),
    row.filter?.json ?? null,
  ]);
}

/**
 * The same for an endpoint: its slug, its name, its own levels and the stored text of its own filters,
 * these two in any order. Nothing is secret.
 */
export function endpointRevision(
  endpoint: Pick<Endpoint, 'slug' | 'name' | 'own' | 'ownFilters'>,
): string {
  // One entry per account key, so the entries never compare equal.
  const sorted = <T>(entries: ReadonlyMap<string, T>): [string, T][] =>
    [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
  return revisionOf([
    endpoint.slug,
    endpoint.name,
    // Without it an unreadable filter text could pass for a level.
    endpoint.own.size,
    ...sorted(endpoint.own).flat(),
    ...sorted(endpoint.ownFilters).flatMap(([key, { json }]) => [key, json]),
  ]);
}

/** The names of the fields that differ; for a new account, of those that have a value. */
function changedFields(old: AccountRow | undefined, next: AccountInput): string[] {
  const before = new Map(old === undefined ? [] : Object.entries(fieldsOf(old)));
  return Object.entries(fieldsOf(next))
    .filter(([name, value]) => before.get(name) !== value)
    .map(([name]) => name);
}

/** Whether it could be read back. A rule that could not would lock the account (D110). */
const isValidFilter = (input: FilterInput): boolean =>
  input === null || input === 'keep' || filterRuleSchema.safeParse(input).success;

/** What is stored after a save; `old` itself if it stays. */
function filterAfter(input: FilterInput, old: StoredFilter | null): StoredFilter | null {
  if (input === 'keep') return old;
  if (input === null || isEmptyRule(input)) return null;
  const json = JSON.stringify(input);
  return json === old?.json ? old : { json, rule: input };
}

/** Whether the row still has the connection and the secret `account` was built with (D66). */
function isSameConnection(row: AccountRow, account: Pick<Account, 'connectionKey'>): boolean {
  return connectionKeyOf(row.sealedSecret) === account.connectionKey;
}

function sameAccess(
  a: ReadonlyMap<string, AccessLevel>,
  b: ReadonlyMap<string, AccessLevel>,
): boolean {
  return a.size === b.size && [...a].every(([key, level]) => b.get(key) === level);
}

/**
 * The only way accounts and endpoints change while the server runs (D65). Every change is checked
 * on fresh rows and written in one transaction, which also builds the new snapshot: if any of it
 * throws, the database and the snapshot stay as they were.
 */
export class Registry {
  readonly #db: DatabaseSync;
  readonly #box: SecretBox;
  readonly #publicUrl: URL;
  readonly #clock: Clock;
  readonly #logError: (err: Error) => void;
  readonly #config: ConfigStore;
  readonly #grants: GrantStore;
  readonly #drafts: OwnDrafts;
  /**
   * The sealed secret each mail account object was built with. It is weak, so an old version goes
   * away with the last request that holds it.
   */
  readonly #sealed = new WeakMap<Account, Uint8Array>();
  readonly #listeners: ((change: { previous: Snapshot; current: Snapshot }) => void)[] = [];
  #current: Snapshot;

  constructor(deps: {
    db: DatabaseSync;
    box: SecretBox;
    publicUrl: URL;
    clock: Clock;
    logError: (err: Error) => void;
  }) {
    this.#db = deps.db;
    this.#box = deps.box;
    this.#publicUrl = deps.publicUrl;
    this.#clock = deps.clock;
    this.#logError = deps.logError;
    this.#config = new ConfigStore(deps.db);
    this.#grants = new GrantStore(deps.db);
    this.#drafts = new OwnDrafts(deps.db, deps.clock);
    this.#current = inTransaction(this.#db, () => this.#readSnapshot());
  }

  /** A request takes it once and works from that one to its end (D65). */
  current(): Snapshot {
    return this.#current;
  }

  /**
   * Called after a change is committed and current() is the new snapshot. A listener must not change
   * the registry: the listeners after it would then hear of the newer change first.
   */
  onChange(listener: (change: { previous: Snapshot; current: Snapshot }) => void): void {
    this.#listeners.push(listener);
  }

  /**
   * For the IMAP and SMTP layers. Opens the secret the account object itself was built with, for
   * that object's own servers, so a request on an old snapshot never gets a newer secret. Only
   * the objects of Snapshot.mailAccounts work, not copies.
   */
  readonly secretFor = (account: Account): Secret => {
    const sealed = this.#sealed.get(account);
    // Names nothing: ImapPool puts this text into an error the model reads.
    if (sealed === undefined) throw new Error('No secret is stored for this account object.');
    return { auth: account.auth, value: this.#box.openSecret(sealed, account) };
  };

  /**
   * Whether the owner has to sign in to Google again (D83). False for an object whose secret is not
   * the stored one any more: the mark belongs to the stored one.
   */
  isSignInNeeded(account: Account): boolean {
    const row = this.#current.accounts.find(({ key }) => key === account.key);
    return row !== undefined && isSameConnection(row, account) && row.signInNeeded;
  }

  /**
   * Google refused the token of this very account object. False, and nothing stored, if the account
   * is gone or has another secret by now: a late failure must not mark a new sign-in (D83).
   */
  markSignInNeeded(account: Account): boolean {
    // Marked before: nothing changes, so no listener has to hear of it.
    if (this.isSignInNeeded(account)) return true;
    return this.#change(() => {
      const row = this.#account(account.key);
      if (row === undefined || !isSameConnection(row, account)) return { ok: false };
      this.#config.updateAccount({ ...row, signInNeeded: true });
      return { ok: true };
    }).ok;
  }

  /**
   * What saveAccount would refuse now, by field; empty if nothing. Writes nothing. `newSecret` is the
   * `auth` of the secret that would be saved, undefined if the saved one stays.
   */
  checkAccount(
    key: string | null,
    input: AccountInput,
    newSecret: AuthMethod | undefined,
    basedOn: string | undefined,
  ): Record<string, FieldError> {
    return this.#reviewAccount(key, normalizeAccount(input), newSecret, basedOn).errors;
  }

  /**
   * Adds an account (key null) or replaces the settings of one. Without a secret, or with an empty
   * one, the saved one stays. `test` is the result of trying `secret` with exactly this input, null
   * if it was not tried. Without a secret it is ignored and the old result stays, so that a result
   * never describes a secret it was not made with. `basedOn` is the accountRevision the form was
   * built from: if the stored account differs by now, the save is 'stale'. Undefined skips that
   * check.
   */
  saveAccount(
    key: string | null,
    input: AccountInput,
    secret: Secret | undefined,
    test: TestRecord | null,
    basedOn: string | undefined,
  ): Result<string> {
    const next = normalizeAccount(input);
    const fresh = secret?.value === '' ? undefined : secret;
    return this.#change((): Result<string> => {
      const { old, errors } = this.#reviewAccount(key, next, fresh?.auth, basedOn);
      if (Object.keys(errors).length > 0) return fail(errors);

      const rowKey = old?.key ?? newKey();
      const auth = fresh?.auth ?? old?.auth;
      const sealedSecret =
        fresh === undefined
          ? old?.sealedSecret
          : this.#box.sealSecret(fresh.value, { ...next, key: rowKey, auth: fresh.auth });
      // Only narrows the types: the review refuses a new account without a secret.
      if (auth === undefined || sealedSecret === undefined) return fail({ password: 'required' });
      const oldFilter = old?.filter ?? null;
      const filter = filterAfter(next.filter, oldFilter);
      const row: AccountRow = {
        ...next,
        key: rowKey,
        auth,
        sealedSecret,
        signInNeeded: fresh === undefined && old?.signInNeeded === true,
        // Not on the form (D58).
        mailboxes: old?.mailboxes ?? {},
        filter,
        test: fresh === undefined ? (old?.test ?? null) : test,
      };
      if (old === undefined) {
        this.#config.insertAccount(row);
        this.#closeImport();
      } else {
        this.#config.updateAccount(row);
        if (filter !== oldFilter) this.#config.setAccountFilter(rowKey, filter?.json ?? null);
      }
      const changed = changedFields(old, next);
      if (filter !== oldFilter) changed.push('filter');
      if (fresh !== undefined) changed.push('password');
      return { ok: true, value: rowKey, changed };
    });
  }

  /** The endpoints keep their own levels, so a limit raised again gives them back (D60). */
  setLimit(key: string, level: AccessLevel): Result<string> {
    return this.#change((): Result<string> => {
      const row = this.#account(key);
      if (row === undefined) return fail({ key: 'invalid' });
      this.#config.updateAccount({ ...row, limit: level });
      return { ok: true, value: key, changed: row.limit === level ? [] : ['limit'] };
    });
  }

  /** The endpoints and their sign-ins stay. False if there is no such account. */
  deleteAccount(key: string): boolean {
    return this.#change(() => ({ ok: this.#config.deleteAccount(key) })).ok;
  }

  /**
   * Stores a test result for the connection it was made with. False, and nothing stored, if the
   * account is gone or has another connection or secret by now.
   */
  setTest(key: string, connectionKey: string, test: TestRecord): boolean {
    return this.#change(() => {
      const row = this.#account(key);
      if (row === undefined || !isSameConnection(row, { connectionKey })) return { ok: false };
      this.#config.updateAccount({ ...row, test });
      return { ok: true };
    }).ok;
  }

  /** Adds an endpoint (key null) or replaces one. `basedOn` is as in saveAccount, by endpointRevision. */
  saveEndpoint(
    key: string | null,
    input: EndpointInput,
    basedOn: string | undefined,
  ): Result<string> {
    const slug = input.slug.trim();
    const name = input.name.trim();
    return this.#change((): Result<string> => {
      const endpoints = this.#config.endpoints();
      const old = endpoints.find((endpoint) => endpoint.key === key);
      if (key !== null && old === undefined) return fail({ key: 'invalid' });
      if (
        old !== undefined &&
        basedOn !== undefined &&
        endpointRevision({ ...old, own: old.access, ownFilters: old.filters }) !== basedOn
      ) {
        return fail({ key: 'stale' });
      }

      const now = this.#clock();
      const errors = invalidFields(endpointSchema.safeParse({ slug, name }).error);
      const moved = old?.slug !== slug;
      if (
        old !== undefined &&
        moved &&
        this.#grants.liveGrants(this.#resourceOf(old.slug), now).length > 0
      ) {
        errors.slug = 'locked';
      } else if (endpoints.some((endpoint) => endpoint !== old && endpoint.slug === slug)) {
        errors.slug = 'taken';
      }
      if (![...input.filters.values()].every(isValidFilter)) errors.filter = 'invalid';
      if (Object.keys(errors).length > 0) return fail(errors);

      if (moved) {
        // The old URL can still have a sign-in whose code was not redeemed yet. The new one must
        // not inherit a grant from an earlier endpoint of that URL (D61).
        if (old !== undefined) this.#grants.revokeByResource(this.#resourceOf(old.slug), now);
        this.#grants.revokeByResource(this.#resourceOf(slug), now);
      }
      const accountKeys = new Set(this.#config.accounts().map((account) => account.key));
      const newFilters = new Map<string, string | null>();
      for (const [accountKey, filterInput] of input.filters) {
        if (!accountKeys.has(accountKey)) continue;
        const oldFilter = old?.filters.get(accountKey) ?? null;
        const filter = filterAfter(filterInput, oldFilter);
        if (filter === oldFilter) continue;
        newFilters.set(accountKey, filter?.json ?? null);
      }
      const row = {
        key: old?.key ?? newKey(),
        slug,
        name,
        access: new Map([...input.access].filter(([accountKey]) => accountKeys.has(accountKey))),
      };
      if (old === undefined) {
        this.#config.insertEndpoint({ ...row, filters: new Map() });
        this.#closeImport();
      } else {
        this.#config.updateEndpoint(row);
      }
      for (const [accountKey, json] of newFilters) {
        this.#config.setEndpointFilter(row.key, accountKey, json);
      }

      const changed: string[] = [];
      if (moved) changed.push('slug');
      if (old?.name !== name) changed.push('name');
      if (!sameAccess(old?.access ?? new Map(), row.access)) changed.push('access');
      if (newFilters.size > 0) changed.push('filter');
      return { ok: true, value: row.key, changed };
    });
  }

  /** The endpoint's own level for one account; null takes the access away, its filter stays (D95). */
  setAccess(endpointKey: string, accountKey: string, level: AccessLevel | null): Result<string> {
    return this.#change((): Result<string> => {
      const endpoint = this.#endpoint(endpointKey);
      if (endpoint === undefined) return fail({ endpointKey: 'invalid' });
      if (this.#account(accountKey) === undefined) return fail({ accountKey: 'invalid' });
      this.#config.setAccess(endpointKey, accountKey, level);
      const same = (endpoint.access.get(accountKey) ?? null) === level;
      return { ok: true, value: endpointKey, changed: same ? [] : ['access'] };
    });
  }

  /**
   * Also revokes every grant of its URL (D61) and forgets which drafts it wrote. False if there is no
   * such stored endpoint.
   */
  deleteEndpoint(key: string): boolean {
    return this.#change(() => {
      const endpoint = this.#endpoint(key);
      if (endpoint === undefined) return { ok: false };
      this.#config.deleteEndpoint(key);
      this.#drafts.removeEndpoint(key);
      this.#grants.revokeByResource(this.#resourceOf(endpoint.slug), this.#clock());
      return { ok: true };
    }).ok;
  }

  /** The clients signed in on an endpoint, the built-in one included; none for an unknown key. */
  liveGrants(endpointKey: string): GrantRow[] {
    const endpoint = this.#current.endpoints.find(({ key }) => key === endpointKey);
    return endpoint === undefined ? [] : this.#grants.liveGrants(endpoint.resource, this.#clock());
  }

  /** The one place with the rules of an account; `next` comes from normalizeAccount. */
  #reviewAccount(
    key: string | null,
    next: AccountInput,
    newSecret: AuthMethod | undefined,
    basedOn: string | undefined,
  ): { old: AccountRow | undefined; errors: Errors } {
    const accounts = this.#config.accounts();
    const old = accounts.find((account) => account.key === key);
    if (key !== null && old === undefined) return { old, errors: { key: 'invalid' } };
    if (old !== undefined && basedOn !== undefined && accountRevision(old) !== basedOn) {
      return { old, errors: { key: 'stale' } };
    }

    const fields = fieldsOf(next);
    const errors = invalidFields(
      accountSchema.safeParse({
        ...fields,
        // Left blank it is the address, and then a mistake there is one of the address only.
        username: next.username === next.address ? undefined : next.username,
      }).error,
    );
    if (!isValidFilter(next.filter)) errors.filter = 'invalid';
    const others = accounts.filter((account) => account !== old);
    if (others.some((other) => other.id === next.id)) errors.id = 'taken';
    if (others.some((other) => foldName(other.name) === foldName(next.name))) {
      errors.name = 'taken';
    }
    if (newSecret === undefined) {
      if (old === undefined) {
        errors.password = 'required';
      } else {
        const saved = fieldsOf(old);
        if (CONNECTION_FIELDS.some((field) => saved[field] !== fields[field])) {
          errors.password = 'password_again';
        }
      }
    } else if (newSecret === 'google' && next.provider !== 'gmail') {
      // Only Gmail takes a Google token (D77), so any other account needs a password.
      errors.password = 'password_again';
    }
    return { old, errors };
  }

  /**
   * From the first account or endpoint added here, accounts.yaml must not be imported any more
   * (D57): its accounts bring endpoints whose slugs could be taken by then.
   */
  #closeImport(): void {
    // Only its presence counts.
    this.#config.setSetting('import_done', Uint8Array.of(1));
  }

  #account(key: string): AccountRow | undefined {
    return this.#config.accounts().find((account) => account.key === key);
  }

  #endpoint(key: string): EndpointRow | undefined {
    return this.#config.endpoints().find((endpoint) => endpoint.key === key);
  }

  #resourceOf(slug: string): string {
    return resourceUrl(this.#publicUrl, endpointPath(slug));
  }

  /** Call it inside a transaction. */
  #readSnapshot(): Snapshot {
    const accounts = this.#config.accounts();
    const snapshot = buildSnapshot(accounts, this.#config.endpoints(), this.#publicUrl);
    for (const row of accounts) {
      const account = snapshot.mailAccounts.get(row.key);
      if (account !== undefined) this.#sealed.set(account, row.sealedSecret);
    }
    return snapshot;
  }

  /** Runs one change. `write` must refuse (ok: false) before it writes: a refusal is no rollback. */
  #change<T extends { ok: boolean }>(write: () => T): T {
    const { result, next } = inTransaction(this.#db, () => {
      const outcome = write();
      return { result: outcome, next: outcome.ok ? this.#readSnapshot() : undefined };
    });
    if (next === undefined) return result;

    const previous = this.#current;
    this.#current = next;
    for (const listener of this.#listeners) {
      try {
        listener({ previous, current: next });
      } catch (err) {
        // The change is already stored, so neither the listener nor the logger may fail it.
        try {
          this.#logError(err instanceof Error ? err : new Error('A listener threw a non-error.'));
        } catch {
          // Nowhere left to report it.
        }
      }
    }
    return result;
  }
}
