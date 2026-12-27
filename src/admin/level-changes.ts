import type { Registry } from '../config/registry.js';
import { effectiveLevel, levelAllows } from '../config/levels.js';
import { BUILT_IN_ENDPOINT_KEY, type Endpoint, type Snapshot } from '../config/snapshot.js';
import type { AccessLevel } from '../config/types.js';
import { clientName } from './client-names.js';
import type { Flash } from './pages/layout.js';
import type { Texts } from './texts/index.js';

/**
 * The two levels the overview changes in place: an endpoint's own level for an account, and, with
 * endpointKey null, the account's limit.
 */
export interface LevelTarget {
  accountKey: string;
  endpointKey: string | null;
}

/** The last change, as it is taken back. A level of null is no access. */
export interface Undo extends LevelTarget {
  token: string;
  from: AccessLevel | null;
  to: AccessLevel | null;
}

/** By rank, as the dictionaries list the levels; null is 'none'. */
export const LEVELS = [null, 'read', 'draft', 'send'] as const;

export const rankOf = (level: AccessLevel | null): number => LEVELS.indexOf(level);

/** A level as a form sends it; undefined for anything else. */
export function parseLevel(text: string | undefined): AccessLevel | null | undefined {
  if (text === 'none') return null;
  return LEVELS.find((level) => level !== null && level === text) ?? undefined;
}

/** The stored endpoint of a key: /mcp has no levels of its own. */
function storedEndpoint(snapshot: Snapshot, key: string): Endpoint | undefined {
  if (key === BUILT_IN_ENDPOINT_KEY) return undefined;
  return snapshot.endpoints.find((endpoint) => endpoint.key === key);
}

/** The level now; undefined if the account or the endpoint is not there. */
export function levelOf(
  snapshot: Snapshot,
  { accountKey, endpointKey }: LevelTarget,
): AccessLevel | null | undefined {
  const account = snapshot.accounts.find(({ key }) => key === accountKey);
  if (account === undefined) return undefined;
  if (endpointKey === null) return account.limit;
  const endpoint = storedEndpoint(snapshot, endpointKey);
  if (endpoint === undefined) return undefined;
  return endpoint.own.get(accountKey) ?? null;
}

/** False if nothing could be written. */
export function writeLevel(
  registry: Registry,
  { accountKey, endpointKey }: LevelTarget,
  level: AccessLevel | null,
): boolean {
  if (endpointKey !== null) return registry.setAccess(endpointKey, accountKey, level).ok;
  return level !== null && registry.setLimit(accountKey, level).ok;
}

/** The names of the clients signed in on an endpoint, each once. */
export const signedIn = (grants: readonly { clientId: string }[]): string[] => [
  ...new Set(grants.map(({ clientId }) => clientName(clientId))),
];

/** The stored endpoints where a move of the account's limit changes the effective level. */
export function movedByLimit(
  snapshot: Snapshot,
  accountKey: string,
  from: AccessLevel,
  to: AccessLevel,
): Endpoint[] {
  return snapshot.endpoints.filter((endpoint) => {
    const own = endpoint.own.get(accountKey) ?? null;
    return effectiveLevel(from, own) !== effectiveLevel(to, own);
  });
}

/**
 * The message about a change that was just written, and the cells to mark. `before` is the level the
 * change replaced.
 */
export function describeChange(
  t: Texts,
  registry: Registry,
  target: LevelTarget,
  before: AccessLevel | null,
): Pick<Flash, 'text' | 'changed'> {
  const snapshot = registry.current();
  const { accountKey, endpointKey } = target;
  const account = snapshot.accounts.find(({ key }) => key === accountKey);
  if (account === undefined) throw new Error('The changed account is not there.');
  const word = (level: AccessLevel | null): string => t.levels[rankOf(level)] ?? '';

  if (endpointKey === null) {
    const from = before ?? account.limit;
    const moved = movedByLimit(snapshot, accountKey, from, account.limit);
    return {
      // And /mcp, which always follows the limit.
      text: t.tLimit(account.name, word(account.limit), moved.length + 1),
      changed: [`:${accountKey}`, ...moved.map(({ key }) => `${key}:${accountKey}`)],
    };
  }

  const endpoint = storedEndpoint(snapshot, endpointKey);
  if (endpoint === undefined) throw new Error('The changed endpoint is not there.');
  const own = endpoint.own.get(accountKey) ?? null;
  const about = ((): string => {
    if (own === null) {
      return endpoint.accounts.length > 0
        ? t.tNone(endpoint.name, account.name)
        : t.tNothing(endpoint.name);
    }
    return levelAllows(account.limit, own)
      ? t.tAccess(endpoint.name, account.name, word(own))
      : t.tHeld(endpoint.name, account.name, word(own), word(account.limit));
  })();
  const names = signedIn(registry.liveGrants(endpointKey));
  return {
    text: names.length > 0 ? `${about} ${t.tApplies(names)}` : about,
    changed: [`${endpointKey}:${accountKey}`],
  };
}
