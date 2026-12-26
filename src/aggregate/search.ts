import { clientError, MailError, type ClientErrorCode } from '../errors.js';
import { decodeCursor, encodeCursor } from '../ids.js';
import type { MailProvider, MessageSummary } from '../mail/types.js';

export interface AccountError {
  /** Account.id, which the model reads. */
  account: string;
  code: ClientErrorCode;
  /** Client-safe: a MailError message, otherwise the generic internal error text. */
  message: string;
}

export interface AggregateResult {
  messages: MessageSummary[];
  nextPageToken: string | null;
  errors: AccountError[];
}

/** Compares server receive dates: the sender's Date header can be set to anything. */
function newer(a: MessageSummary, b: MessageSummary): boolean {
  return (a.receivedAt ?? '').localeCompare(b.receivedAt ?? '') > 0;
}

interface Lane {
  /** Account.key, which the page token also uses. */
  key: string;
  messages: MessageSummary[];
  taken: number;
}

/**
 * Head-to-head merge: always take the newest head among the accounts, never reorder
 * within an account. The part taken from each account is then a prefix of its page,
 * so advancing its offset by the count taken never skips or repeats a message.
 */
function mergeHeads(lanes: Lane[], pageSize: number): MessageSummary[] {
  const merged: MessageSummary[] = [];
  while (merged.length < pageSize) {
    let best: Lane | undefined;
    for (const lane of lanes) {
      const head = lane.messages[lane.taken];
      if (head === undefined) continue;
      const bestHead = best?.messages[best.taken];
      if (bestHead === undefined || newer(head, bestHead)) best = lane;
    }
    const next = best?.messages[best.taken];
    if (best === undefined || next === undefined) break;
    merged.push(next);
    best.taken += 1;
  }
  return merged;
}

export async function searchAccounts(
  providers: readonly MailProvider[],
  query: string,
  pageSize: number,
  pageToken: string | undefined,
): Promise<AggregateResult> {
  const offsets = pageToken === undefined ? {} : decodeCursor(pageToken);
  const startOf = (key: string): number => offsets[key] ?? 0;

  const settled = await Promise.allSettled(
    providers.map((p) => p.search(query, startOf(p.account.key), pageSize)),
  );

  const errors: AccountError[] = [];
  const totals = new Map<string, number>();
  const lanes: Lane[] = [];
  settled.forEach((outcome, index) => {
    const account = providers[index]?.account;
    if (account === undefined) return;
    if (outcome.status === 'fulfilled') {
      totals.set(account.key, outcome.value.total);
      lanes.push({ key: account.key, messages: outcome.value.messages, taken: 0 });
    } else {
      const reason = outcome.reason instanceof MailError ? outcome.reason : undefined;
      errors.push({ account: account.id, ...clientError(reason) });
    }
  });

  const messages = mergeHeads(lanes, pageSize);
  const next: Record<string, number> = {};
  for (const provider of providers) {
    const { key } = provider.account;
    next[key] = startOf(key) + (lanes.find((lane) => lane.key === key)?.taken ?? 0);
  }
  const more = [...totals].some(([key, total]) => (next[key] ?? 0) < total);
  return { messages, nextPageToken: more ? encodeCursor(next) : null, errors };
}
