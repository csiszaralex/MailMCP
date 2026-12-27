import { parseRule, type FilterRule } from '../../src/filter/rule.js';
import type { AccountRow, EndpointRow, StoredFilter } from '../../src/store/config-store.js';

/** A stored account whose key, id and name are all `key`; pass only the fields a test is about. */
export function accountRow(key: string, overrides: Partial<AccountRow> = {}): AccountRow {
  return {
    key,
    id: key,
    name: key,
    address: `${key}@example.org`,
    username: `${key}@example.org`,
    provider: 'imap',
    auth: 'password',
    limit: 'read',
    askBeforeSend: true,
    signature: undefined,
    description: undefined,
    imap: { host: 'imap.example.org', port: 993 },
    smtp: { host: 'smtp.example.org', port: 465 },
    mailboxes: {},
    sealedSecret: Uint8Array.from({ length: 40 }, (_, i) => i),
    signInNeeded: false,
    filter: null,
    test: null,
    ...overrides,
  };
}

/** A stored endpoint whose slug and name are both `slug`, with the key `key-<slug>`. */
export function endpointRow(
  slug: string,
  access: Record<string, 'read' | 'draft' | 'send'> = {},
  filters: Record<string, StoredFilter> = {},
): EndpointRow {
  return {
    key: `key-${slug}`,
    slug,
    name: slug,
    access: new Map(Object.entries(access)),
    filters: new Map(Object.entries(filters)),
  };
}

/** A rule that shows only the mail of one invented sender. */
export const ruleFrom = (sender: string): FilterRule => ({
  show: { op: 'and', items: [{ field: 'from', rel: 'is', value: `${sender}@example.com` }] },
  hide: { op: 'or', items: [] },
});

export const EMPTY_RULE: FilterRule = {
  show: { op: 'and', items: [{ op: 'or', items: [] }] },
  hide: { op: 'or', items: [] },
};

/** A filter as the store reads this text; an unreadable one has no rule. */
export const storedFilter = (json: string): StoredFilter => ({ json, rule: parseRule(json) });
export const storedRule = (rule: FilterRule): StoredFilter => storedFilter(JSON.stringify(rule));

/** An unknown field, unusual spacing and an odd value: saving it again would change the text. */
export const BROKEN_JSON =
  '{ "show" : {"op":"and","items":[]},"hide":{"op":"or","items":[]}, "x":1.0 }';
