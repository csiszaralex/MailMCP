import type { AccountInput, FieldError } from '../config/registry.js';
import type { Account, AuthMethod } from '../config/types.js';
import type { Fields } from '../http/form-body.js';
import type { TestOutcome } from '../mail/connection-test.js';
import type { AccountRow, TestRecord } from '../store/config-store.js';
import { filterInput, KEEP } from './filter-form.js';
import { parseLevel } from './level-changes.js';
import type { Texts } from './texts/index.js';

/** Between the account form and Registry. The password is not here: it never goes back to a page. */

/** What the fields show, under the names site.js and site.css know. */
export interface AccountValues {
  name: string;
  id: string;
  purpose: string;
  signature: string;
  kind: 'gmail' | 'server';
  /** Only counts for kind 'gmail', see signsInWithGoogle. */
  auth: AuthMethod;
  address: string;
  /** Blank if it is the address. */
  user: string;
  imapHost: string;
  imapPort: string;
  smtpHost: string;
  smtpPort: string;
  /** Empty if none was sent. */
  limit: '' | AccountInput['limit'];
  ask: boolean;
  /** As readFilter in filter-form.ts reads it: KEEP if it stays. */
  filter: string;
}

/** The form fields whose names Registry does not use. */
const FORM_NAMES: Readonly<Record<string, string>> = {
  provider: 'kind',
  username: 'user',
  description: 'purpose',
  askBeforeSend: 'ask',
};

/** Keyed by form field instead of by the names of Registry. */
export function byFormField(errors: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(errors).map(([field, text]) => [FORM_NAMES[field] ?? field, text]),
  );
}

const DEFAULT_PORTS = { imapPort: '993', smtpPort: '465' };

/** A new account may only read, and asks before sending once it may send (D59). */
export const NEW_ACCOUNT: AccountValues = {
  name: '',
  id: '',
  purpose: '',
  signature: '',
  kind: 'gmail',
  auth: 'password',
  address: '',
  user: '',
  imapHost: '',
  smtpHost: '',
  ...DEFAULT_PORTS,
  limit: 'read',
  ask: true,
  filter: KEEP,
};

const ownUsername = ({ username, address }: AccountRow): string =>
  username === address ? '' : username;

/**
 * An imported Gmail account can have a user name of its own. The form shows the field then, so that
 * a save neither changes it unseen nor makes it impossible to change.
 */
export function gmailWithUser(saved: AccountRow | undefined): boolean {
  return saved?.provider === 'gmail' && ownUsername(saved) !== '';
}

export function valuesOf(row: AccountRow): AccountValues {
  const servers =
    row.provider === 'gmail'
      ? { imapHost: '', smtpHost: '', ...DEFAULT_PORTS }
      : {
          imapHost: row.imap.host,
          imapPort: String(row.imap.port),
          smtpHost: row.smtp.host,
          smtpPort: String(row.smtp.port),
        };
  return {
    name: row.name,
    id: row.id,
    purpose: row.description ?? '',
    signature: row.signature ?? '',
    kind: row.provider === 'gmail' ? 'gmail' : 'server',
    auth: row.auth,
    address: row.address,
    user: ownUsername(row),
    ...servers,
    limit: row.limit,
    ask: row.askBeforeSend,
    filter: KEEP,
  };
}

export function sameValues(a: AccountValues, b: AccountValues): boolean {
  return Object.entries(a).every(([field, value]) => b[field as keyof AccountValues] === value);
}

export function readValues(form: Fields): AccountValues {
  const text = (name: string): string => form[name] ?? '';
  return {
    name: text('name'),
    id: text('id'),
    purpose: text('purpose'),
    // A form sends CRLF; the page compares this with the stored text.
    signature: text('signature').replaceAll('\r\n', '\n'),
    kind: form.kind === 'server' ? 'server' : 'gmail',
    auth: form.auth === 'google' ? 'google' : 'password',
    address: text('address'),
    user: text('user'),
    imapHost: text('imapHost'),
    imapPort: text('imapPort'),
    smtpHost: text('smtpHost'),
    smtpPort: text('smtpPort'),
    limit: parseLevel(form.limit) ?? '',
    // A browser leaves an empty checkbox out.
    ask: form.ask !== undefined,
    // An older page has no such field, and must not remove the filter.
    filter: form.filter ?? KEEP,
  };
}

/** The method is hidden for another server, where only a password counts (D77). */
export function signsInWithGoogle({ kind, auth }: AccountValues): boolean {
  return kind === 'gmail' && auth === 'google';
}

/** Digits only: Number() would take '', '0x3e1' and '1e3' too. NaN is refused by Registry. */
function portOf(text: string): number {
  return /^\s*\d{1,5}\s*$/.test(text) ? Number(text) : Number.NaN;
}

/** What Registry checks, and what only the form can tell to be wrong. */
export function inputOf(
  values: AccountValues,
  saved: AccountRow | undefined,
): { input: AccountInput; errors: Record<string, FieldError> } {
  const { kind, limit } = values;
  const filter = filterInput(values.filter);
  return {
    input: {
      name: values.name,
      id: values.id,
      description: values.purpose,
      signature: values.signature,
      provider: kind === 'gmail' ? 'gmail' : 'imap',
      address: values.address,
      // A user name typed for another server and then hidden must not count for Gmail.
      username: kind === 'server' || gmailWithUser(saved) ? values.user : '',
      imap: { host: values.imapHost, port: portOf(values.imapPort) },
      smtp: { host: values.smtpHost, port: portOf(values.smtpPort) },
      limit: limit === '' ? 'read' : limit,
      askBeforeSend: values.ask,
      // Never saved so: the error refuses it.
      filter: filter === undefined ? KEEP : filter,
    },
    errors: {
      ...(limit === '' && { limit: 'invalid' }),
      ...(filter === undefined && { filter: 'invalid' }),
    },
  };
}

/** Everything a password is sent to or with: the CONNECTION_FIELDS of a normalized account. */
export function connectionOf(account: AccountInput): string {
  const { provider, address, username, imap, smtp } = account;
  return JSON.stringify([provider, address, username, imap.host, imap.port, smtp.host, smtp.port]);
}

/** A normalized account as the connection test takes it. Only its servers and user name count. */
export function accountToTest(account: AccountInput, auth: AuthMethod): Account {
  const { limit, ...rest } = account;
  return { ...rest, key: '', connectionKey: '', auth, level: limit, mailboxes: {} };
}

/** 'limited' is stored as 'rejected': refused logins are what filled the limit. */
export function testRecord(outcome: TestOutcome, at: number): TestRecord {
  return { result: outcome.result === 'limited' ? 'rejected' : outcome.result, at };
}

/** Why a test did not succeed; undefined if it did. */
export function whyNot(
  t: Texts,
  outcome: TestOutcome,
  account: Pick<Account, 'imap' | 'smtp' | 'auth'>,
): string | undefined {
  switch (outcome.result) {
    case 'ok':
      return undefined;
    case 'unreachable':
      if (outcome.server !== 'google') return t.why.unreachable(account[outcome.server].host);
      return outcome.clientRefused ? t.googleClient : t.googleFailed;
    case 'rejected':
      // The other text blames the app password, which a Google account does not have.
      return account.auth === 'google' ? t.googleFailed : t.why.rejected;
    case 'limited':
      return t.why.limited;
  }
}
