import type { FetchMessageObject } from 'imapflow';
import type { Account } from '../config/types.js';
import type { DraftIdentity, OwnDrafts } from '../store/own-drafts.js';

/**
 * Which drafts of one account one endpoint wrote last (D100). `wrote`, `moved` and `gone` never
 * throw: the mail server has done the write by then, and a lost record only hides the draft.
 */
export interface DraftOwners {
  owns(draft: DraftIdentity): boolean;
  /** This endpoint wrote the draft, so no other endpoint owns it any more. */
  wrote(draft: DraftIdentity): void;
  /** Whoever owns it keeps it under its new key; nothing happens to a message nobody owns. */
  moved(from: string, to: string): void;
  gone(key: string): void;
}

function attempt(record: () => void): void {
  try {
    record();
  } catch {
    // See DraftOwners.
  }
}

export function draftOwners(
  store: OwnDrafts,
  accountKey: string,
  endpointKey: string,
): DraftOwners {
  return {
    owns: (draft) => store.ownerOf(accountKey, draft) === endpointKey,
    wrote: (draft) => {
      attempt(() => {
        store.setOwner(accountKey, draft, endpointKey);
      });
    },
    moved: (from, to) => {
      attempt(() => {
        store.move(accountKey, from, to);
      });
    },
    gone: (key) => {
      attempt(() => {
        store.remove(accountKey, key);
      });
    },
  };
}

/**
 * Where a draft is remembered. Gmail shows one draft under several UIDs, so there it is
 * X-GM-MSGID, which imapflow fetches as emailId with every message and a move does not change.
 * Undefined when the server did not send it: then nobody owns the draft.
 */
export function draftKey(
  account: Account,
  mailbox: { path: string; uidValidity: string },
  message: { uid: number; emailId?: string | undefined },
): string | undefined {
  if (account.provider === 'gmail') return message.emailId;
  return JSON.stringify([mailbox.path, mailbox.uidValidity, message.uid]);
}

/**
 * The draft a freshly fetched message would be. Elsewhere than on Gmail a renamed folder can bring
 * another message to the same key, so the Message-ID has to be the same too, as the server parses
 * it. A message without one is nobody's draft.
 */
export function draftIdentity(
  account: Account,
  mailbox: { path: string; uidValidity: string },
  message: FetchMessageObject,
): DraftIdentity | undefined {
  const key = draftKey(account, mailbox, message);
  if (key === undefined) return undefined;
  if (account.provider === 'gmail') return { key, messageId: null };
  const messageId = message.envelope?.messageId ?? '';
  return messageId === '' ? undefined : { key, messageId };
}
