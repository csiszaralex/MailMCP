import type { Account } from '../config/types.js';
import { MailError } from '../errors.js';
import type { MessageRef } from '../ids.js';

/**
 * The id must belong to `account`: `accountKey` is the key the id carries. The tools pick the
 * provider or writer by that key (after scopeHelpers().byKey in tools/scope.ts), so in the mail
 * layer this is a second line of defense. The tools also use it where a call names an account and
 * an id that may belong to another: scopeHelpers().accountOfId, and create_draft with
 * replyToMessageId. Such arguments conflict, hence invalid_argument; an account the endpoint lacks
 * stays unknown_account (byKey). The error leaves out the key, which is never shown (D54).
 */
export function assertOwnAccount(account: Account, accountKey: string): void {
  if (accountKey !== account.key) {
    throw new MailError('invalid_argument', `This id does not belong to account "${account.id}".`);
  }
}

/** A message id names a UID under one UIDVALIDITY; after the server rebuilt the mailbox it is void. */
export function assertCurrent(ref: MessageRef, uidValidity: string): void {
  if (uidValidity !== ref.uidValidity) {
    throw new MailError(
      'stale_id',
      'This message id is outdated (the mailbox was rebuilt); search again.',
    );
  }
}

export function messageGone(): MailError {
  return new MailError('not_found', 'Message not found; it may have been moved or deleted.');
}
