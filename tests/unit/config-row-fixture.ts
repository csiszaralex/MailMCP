import type { AccountRow, EndpointRow } from '../../src/store/config-store.js';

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
    test: null,
    ...overrides,
  };
}

/** A stored endpoint whose slug and name are both `slug`, with the key `key-<slug>`. */
export function endpointRow(
  slug: string,
  access: Record<string, 'read' | 'draft' | 'send'> = {},
): EndpointRow {
  return { key: `key-${slug}`, slug, name: slug, access: new Map(Object.entries(access)) };
}
