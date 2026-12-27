import { join } from 'node:path';
import type { FetchMessageObject } from 'imapflow';
import type { Clock } from '../auth/tokens.js';
import type { Snapshot } from '../config/snapshot.js';
import type { Account } from '../config/types.js';
import type { ImapClient } from '../imap/client.js';
import { withMailbox, type OpenMailbox } from '../imap/mailbox-lock.js';
import { resolveMailbox } from '../imap/mailboxes.js';
import type { ImapPool } from '../imap/pool.js';
import { errorClass, type FilterLogger } from '../log.js';
import { arrivalTime, fixedFacts, fixedFactsQuery } from '../mail/message-facts.js';
import { sortedUids } from '../mail/thread-locate.js';
import { fetchByUid, filterPreparing } from '../mail/visibility.js';
import {
  hashOf,
  IndexStore,
  type IndexedMessage,
  type IndexOwner,
  type StoredIndex,
} from './index-store.js';
import { labelHits } from './label-hits.js';
import {
  canEverPass,
  fixedKey,
  fixedMasks,
  hasDate,
  isEmptyRule,
  passesIndexed,
  type FilterRule,
} from './rule.js';

export type IndexState =
  { kind: 'ready' } | { kind: 'preparing'; percent: number } | { kind: 'failed' };

export const indexPath = (dataDir: string): string => join(dataDir, 'filter-index.sqlite');

/** The build lets others have the folder after this many messages; a search adds at most as many. */
const BATCH = 500;
/** After these it waits for a search or a change: a wrong password must not be tried for ever. */
const RETRY_AFTER_MS = [1, 5, 15].map((minutes) => minutes * 60_000);
/** So often one build starts the folder again because its UIDVALIDITY changed. */
const MAX_RESTARTS = 3;

/** One rule on one account: what an index is built for. */
interface Source {
  key: string;
  account: Account;
  rule: FilterRule;
  owner: IndexOwner;
}

const keyOf = ({ accountKey, server, ruleKey }: IndexOwner): string =>
  JSON.stringify([accountKey, server, ruleKey]);

function sourceOf(account: Account, rule: FilterRule): Source {
  const { host, port } = account.imap;
  const owner = {
    accountKey: account.key,
    server: hashOf(JSON.stringify([host, port, account.username])),
    ruleKey: fixedKey(rule),
  };
  return { key: keyOf(owner), account, rule, owner };
}

/** The UIDs from `from` on. The range `n:*` also finds the last message when it is before n. */
async function uidsFrom(client: ImapClient, from: number): Promise<number[]> {
  const found = await client.search({ uid: `${String(from)}:*` }, { uid: true });
  return sortedUids(found, 'asc').filter((uid) => uid >= from);
}

/** What is stored of a message; undefined for one that nothing could let through (D101). */
function indexed(rule: FilterRule, msg: FetchMessageObject): IndexedMessage | undefined {
  const facts = fixedFacts([rule], msg);
  if (facts === null) return undefined;
  const receivedAt = hasDate(rule) ? arrivalTime(msg) : null;
  if (hasDate(rule) && receivedAt === null) return undefined;
  const masks = fixedMasks(rule, facts);
  return canEverPass(rule, masks) ? { uid: msg.uid, ...masks, receivedAt } : undefined;
}

/**
 * For every filter and folder a persistent index of what cannot change about a message, so that a
 * search knows at once which messages the filter lets through (D101 to D107). It answers from a
 * complete index only.
 */
export class FilterIndex {
  readonly #pool: ImapPool;
  readonly #clock: Clock;
  readonly #log: FilterLogger;
  /** undefined when its file cannot be used: then no filtered account can be searched. */
  readonly #store: IndexStore | undefined;
  /** The filters of the last sync, by Source.key. Nothing else is built. */
  #used: ReadonlyMap<string, Source> = new Map();
  /** The builds that run or wait, by source and folder. */
  readonly #builds = new Map<string, Promise<void>>();
  /** By account key, the end of its last build: an account has one build at a time. */
  readonly #queues = new Map<string, Promise<void>>();
  readonly #failures = new Map<string, { count: number; timer?: NodeJS.Timeout }>();
  /** By source and folder, how much of it has been looked at. */
  readonly #percents = new Map<string, number>();
  /** The largest folder of a Gmail account, as the server named it. */
  readonly #allMail = new Map<string, string>();
  #closing: Promise<void> | undefined;

  constructor(deps: { path: string; pool: ImapPool; clock: Clock; log: FilterLogger }) {
    this.#pool = deps.pool;
    this.#clock = deps.clock;
    this.#log = deps.log;
    try {
      this.#store = new IndexStore(deps.path);
    } catch (err) {
      this.#logFailure(null, err instanceof Error ? err : new Error('unknown error'));
    }
  }

  /**
   * Takes over the filters of a snapshot: removes the indexes none of them uses, and builds that of
   * the largest folder of each in the background.
   */
  sync(snapshot: Snapshot): void {
    if (this.#store === undefined || this.#isClosing()) return;
    const used = new Map<string, Source>();
    for (const { key, filter } of snapshot.accounts) {
      const account = snapshot.mailAccounts.get(key);
      if (account === undefined) continue;
      // Each stored filter by itself, so that an unreadable one does not take the others along.
      const stored = [filter, ...snapshot.endpoints.map((e) => e.ownFilters.get(key))];
      for (const rule of stored.map((one) => one?.rule)) {
        if (rule === null || rule === undefined || isEmptyRule(rule)) continue;
        const source = sourceOf(account, rule);
        used.set(source.key, source);
      }
    }
    this.#used = used;
    for (const { timer } of this.#failures.values()) clearTimeout(timer);
    this.#failures.clear();
    try {
      this.#store.removeUnused((owner) => used.has(keyOf(owner)));
    } catch (err) {
      // What stays behind is never asked again, and the server has to go on.
      this.#logFailure(null, err instanceof Error ? err : new Error('unknown error'));
    }
    for (const source of used.values()) {
      if (!this.#isMainDone(source)) this.#startInBackground(source, undefined);
    }
  }

  /** Of the largest folder, whose index every endpoint needs first. */
  state(account: Account, rule: FilterRule): IndexState {
    if (this.#store === undefined) return { kind: 'failed' };
    const source = sourceOf(account, rule);
    if (this.#isMainDone(source)) return { kind: 'ready' };
    const build = buildKey(source, undefined);
    if (this.#failures.has(build) && !this.#builds.has(build)) return { kind: 'failed' };
    const path = this.#mainPath(account);
    const percent = path === undefined ? 0 : this.#percentOf([source], path);
    return { kind: 'preparing', percent };
  }

  /** Whether `ready` would return at once. It asks the mail server nothing. */
  isReady(account: Account, rules: readonly FilterRule[], path: string): boolean {
    return rules.every((rule) => this.#isDone(sourceOf(account, rule), path));
  }

  /**
   * Waits until the folder can be searched, and starts what is missing. Never call it with a mailbox
   * lock: the build needs that lock. filter_preparing when it takes longer than `waitMs`; the error
   * of the build when that fails.
   */
  async ready(
    account: Account,
    rules: readonly FilterRule[],
    path: string,
    waitMs: number,
  ): Promise<void> {
    this.#usableStore();
    const missing = rules
      .map((rule) => sourceOf(account, rule))
      .filter((source) => !this.#isDone(source, path));
    if (missing.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    });
    try {
      // The snapshot of this request may be an old one, whose filter nobody uses any more.
      const builds = missing.every(({ key }) => this.#used.has(key))
        ? missing.map((source) => this.#start(source, path))
        : [];
      await Promise.race([Promise.all(builds), timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (!this.isReady(account, rules, path)) {
      throw filterPreparing(this.#percentOf(missing, path));
    }
  }

  /**
   * The messages of the opened folder that every rule lets through. For the lock the caller holds,
   * after Visibility.assertMailbox: it takes up the new messages first, so the answer is complete;
   * otherwise it is filter_preparing.
   */
  async allowed(
    client: ImapClient,
    account: Account,
    rules: readonly FilterRule[],
    mailbox: OpenMailbox,
  ): Promise<ReadonlySet<number>> {
    const store = this.#usableStore();
    if (rules.length === 0) throw new Error('A search without a rule needs no index.');
    if (mailbox.specialUse === '\\All') this.#allMail.set(allMailKey(account), mailbox.path);
    const sources = rules.map((rule) => sourceOf(account, rule));
    const indexes = sources.map((source) => {
      const index = this.#find(source, mailbox.path);
      if (index?.done !== true) throw this.#notReady(sources, mailbox.path);
      if (index.uidValidity !== mailbox.uidValidity) {
        store.remove(index.id);
        throw this.#notReady(sources, mailbox.path);
      }
      return { source, index };
    });
    await this.#takeUpNew(client, store, indexes, mailbox.path);
    // Read at once and not after the next question to the server: by then another request may have
    // removed an index, and one that is gone must not count as one without messages.
    const messages = indexes.map(({ source, index }) => {
      const found = !this.#isClosing() ? store.messages(index.id) : undefined;
      if (found === undefined) throw this.#notReady(sources, mailbox.path);
      return { rule: source.rule, byUid: new Map(found.map((one) => [one.uid, one])) };
    });
    const uids = [...(messages[0]?.byUid.keys() ?? [])].filter((uid) =>
      messages.every(({ byUid }) => byUid.has(uid)),
    );
    const labels = await labelHits(client, account.provider === 'gmail', mailbox, rules, uids);
    const now = this.#clock();
    const passes = (uid: number): boolean =>
      labels.isKnown(uid) &&
      messages.every(({ rule, byUid }) => {
        const one = byUid.get(uid);
        return (
          one !== undefined &&
          passesIndexed(rule, one, one.receivedAt, now, (condition) => labels.hit(condition, uid))
        );
      });
    return new Set(uids.filter(passes));
  }

  /** Waits for the running batch. What was built until then is kept. */
  close(): Promise<void> {
    this.#closing ??= this.#stop();
    return this.#closing;
  }

  async #stop(): Promise<void> {
    for (const { timer } of this.#failures.values()) clearTimeout(timer);
    await Promise.allSettled(this.#builds.values());
    this.#store?.close();
  }

  /** A method, because it can change during every await. */
  #isClosing(): boolean {
    return this.#closing !== undefined;
  }

  #usableStore(): IndexStore {
    if (this.#store === undefined) {
      throw new Error('The index of the mail filters cannot be used.');
    }
    if (this.#isClosing()) throw filterPreparing(0);
    return this.#store;
  }

  #find({ owner }: Source, path: string): StoredIndex | undefined {
    return !this.#isClosing() ? this.#store?.find(owner, path) : undefined;
  }

  #isDone(source: Source, path: string): boolean {
    return this.#find(source, path)?.done === true;
  }

  #mainPath(account: Account): string | undefined {
    return account.provider === 'gmail' ? this.#allMail.get(allMailKey(account)) : 'INBOX';
  }

  #isMainDone(source: Source): boolean {
    const path = this.#mainPath(source.account);
    return path !== undefined && this.#isDone(source, path);
  }

  #percentOf(sources: readonly Source[], path: string): number {
    const missing = sources.filter((source) => !this.#isDone(source, path));
    return Math.min(99, ...missing.map((one) => this.#percents.get(buildKey(one, path)) ?? 0));
  }

  /** The next search has to wait for a build, which starts now. */
  #notReady(sources: readonly Source[], path: string): Error {
    for (const source of sources) {
      if (this.#used.has(source.key) && !this.#isDone(source, path)) {
        this.#startInBackground(source, path);
      }
    }
    return filterPreparing(this.#percentOf(sources, path));
  }

  async #takeUpNew(
    client: ImapClient,
    store: IndexStore,
    indexes: readonly { source: Source; index: StoredIndex }[],
    path: string,
  ): Promise<void> {
    const sources = indexes.map(({ source }) => source);
    const fresh = await uidsFrom(client, Math.min(...indexes.map((i) => i.index.lastUid)) + 1);
    const last = fresh.at(-1);
    if (last === undefined) return;
    if (this.#isClosing()) throw filterPreparing(0);
    if (fresh.length > BATCH) {
      for (const { index } of indexes) if (index.lastUid < last) store.setDone(index.id, false);
      throw this.#notReady(sources, path);
    }
    const query = fixedFactsQuery(sources.map(({ rule }) => rule));
    const fetched = [...(await fetchByUid(client, fresh, query)).values()];
    for (const { source, index } of indexes) {
      const rows = fetched.flatMap((msg) => indexed(source.rule, msg) ?? []);
      if (this.#isClosing() || !store.append(index.id, rows, last)) {
        throw this.#notReady(sources, path);
      }
    }
  }

  #startInBackground(source: Source, path: string | undefined): void {
    // The failure is logged and tried again by the build itself.
    this.#start(source, path).catch(() => undefined);
  }

  /** The build of a folder, or of the largest one; the running one if there is one. */
  #start(source: Source, folder: string | undefined): Promise<void> {
    // The largest folder has one build, whether a search named it or not.
    const path = folder === this.#mainPath(source.account) ? undefined : folder;
    const key = buildKey(source, path);
    const running = this.#builds.get(key);
    if (running !== undefined) return running;
    const failure = this.#failures.get(key);
    clearTimeout(failure?.timer);
    const { accountKey } = source.owner;
    const before = this.#queues.get(accountKey) ?? Promise.resolve();
    const build = before.then(async () => {
      try {
        await this.#build(source, path);
        this.#failures.delete(key);
      } catch (err) {
        this.#failed(source, path, err instanceof Error ? err : new Error('unknown error'));
        throw err;
      } finally {
        this.#builds.delete(key);
      }
    });
    this.#builds.set(key, build);
    this.#queues.set(
      accountKey,
      build.catch(() => undefined),
    );
    return build;
  }

  #failed(source: Source, path: string | undefined, err: Error): void {
    this.#logFailure(source.owner.accountKey, err);
    if (this.#isClosing() || !this.#used.has(source.key)) return;
    const key = buildKey(source, path);
    const count = (this.#failures.get(key)?.count ?? 0) + 1;
    const delay = RETRY_AFTER_MS[count - 1];
    if (delay === undefined) {
      this.#failures.set(key, { count });
      return;
    }
    const timer = setTimeout(() => {
      this.#startInBackground(source, path);
    }, delay);
    timer.unref();
    this.#failures.set(key, { count, timer });
  }

  #logFailure(account: string | null, err: Error): void {
    this.#log({ event: 'filter_index_failed', account, error: errorClass(err) });
  }

  /** Looks through a folder a batch at a time, each under a lock of its own. */
  async #build(source: Source, asked: string | undefined): Promise<void> {
    const started = this.#clock();
    const progress: Progress = {
      id: undefined,
      left: [],
      total: 0,
      messages: 0,
      restarts: -1,
      wasNew: false,
    };
    let more = true;
    while (more) {
      // The account object of the last sync: only that one has a password (Registry.secretFor).
      const used = this.#used.get(source.key);
      if (used === undefined || this.#isClosing()) return;
      more = await this.#pool.use(used.account, async (client) => {
        const path = asked ?? (await this.#findMain(client, used.account));
        return withMailbox(client, path, { access: 'read', from: 'query' }, (mailbox) =>
          this.#batch(client, used, mailbox, progress),
        );
      });
    }
    if (progress.messages > 0 || progress.wasNew) {
      this.#log({
        event: 'filter_index_ready',
        account: source.owner.accountKey,
        messages: progress.messages,
        durationMs: this.#clock() - started,
      });
    }
  }

  async #findMain(client: ImapClient, account: Account): Promise<string> {
    const known = this.#mainPath(account);
    if (known !== undefined) return known;
    const all = { kind: 'special', use: '\\All' } as const;
    const path = await resolveMailbox(client, all, account.mailboxes);
    this.#allMail.set(allMailKey(account), path);
    return path;
  }

  /** False when there is nothing left to do. */
  async #batch(
    client: ImapClient,
    source: Source,
    mailbox: OpenMailbox,
    progress: Progress,
  ): Promise<boolean> {
    const store = this.#storeFor(source);
    if (store === undefined) return false;
    const index = store.open(source.owner, mailbox.path, mailbox.uidValidity);
    if (index.id !== progress.id) {
      // The first batch, or the index was removed since the last one.
      progress.restarts += 1;
      if (progress.restarts > MAX_RESTARTS) throw new Error('UIDVALIDITY changes all the time.');
      progress.id = index.id;
      progress.wasNew = !index.done;
      const all = await uidsFrom(client, 1);
      progress.total = all.length;
      progress.left = all.filter((uid) => uid > index.lastUid);
    }
    if (progress.left.length === 0) progress.left = await uidsFrom(client, index.lastUid + 1);
    const batch = progress.left.splice(0, BATCH);
    const last = batch.at(-1);
    // After every answer of the server the filter may be gone, and with it the index.
    if (last === undefined) {
      this.#storeFor(source)?.setDone(index.id, true);
      return false;
    }
    const fetched = await fetchByUid(client, batch, fixedFactsQuery([source.rule]));
    const rows = [...fetched.values()].flatMap((msg) => indexed(source.rule, msg) ?? []);
    this.#storeFor(source)?.append(index.id, rows, last);
    progress.messages += batch.length;
    const seen = progress.total - progress.left.length;
    this.#percents.set(
      buildKey(source, mailbox.path),
      Math.floor((100 * seen) / Math.max(1, progress.total)),
    );
    return true;
  }

  /**
   * The store while the filter of the build is still used. The batch that runs during a close may
   * write: the file is closed after it.
   */
  #storeFor(source: Source): IndexStore | undefined {
    return this.#used.has(source.key) ? this.#store : undefined;
  }
}

/** The owner can name another folder without a change of the connection. */
const allMailKey = ({ connectionKey, mailboxes }: Account): string =>
  JSON.stringify([connectionKey, mailboxes.all ?? null]);

/** What a build remembers from one batch to the next. */
interface Progress {
  id: number | undefined;
  /** The UIDs not looked at yet, oldest first. */
  left: number[];
  total: number;
  messages: number;
  restarts: number;
  /** The index was not complete when the build began. */
  wasNew: boolean;
}

/** Without a folder: the largest one, which only the server can name on Gmail. */
const buildKey = (source: Source, path: string | undefined): string =>
  JSON.stringify([source.key, path ?? null]);

/** What a search needs of it. */
export type SearchIndex = Pick<FilterIndex, 'isReady' | 'ready' | 'allowed'>;
