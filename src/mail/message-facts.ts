import type { FetchMessageObject, FetchQueryObject, ListResponse } from 'imapflow';
import { gmailLabels, isGmailSystemPath } from '../filter/labels.js';
import {
  hasDate,
  labelConditions,
  needsAttachments,
  type FilterRule,
  type MessageFacts,
} from '../filter/rule.js';
import type { OpenMailbox } from '../imap/mailbox-lock.js';
import { collectAttachments, toAddresses } from './message-parts.js';

// What a fetched message says about itself, for the decision on fresh data (Visibility) and for the
// index of a search (FilterIndex). Both have to read a message the same way, so only this file does.

/** The facts that cannot change while the message keeps its UID. */
export type FixedFacts = Omit<MessageFacts, 'labels' | 'receivedAt'>;

export const namesLabels = (rules: readonly FilterRule[]): boolean =>
  rules.some((rule) => labelConditions(rule).length > 0);

/** The fetch fields that fixedFacts and arrivalTime need. */
export function fixedFactsQuery(rules: readonly FilterRule[]): FetchQueryObject {
  return {
    uid: true,
    envelope: true,
    ...(rules.some(hasDate) ? { internalDate: true } : {}),
    ...(rules.some(needsAttachments) ? { bodyStructure: true } : {}),
  };
}

/** null when the server left out something the rules need, which hides the message. */
export function fixedFacts(
  rules: readonly FilterRule[],
  { envelope, bodyStructure }: FetchMessageObject,
): FixedFacts | null {
  if (envelope === undefined) return null;
  if (bodyStructure === undefined && rules.some(needsAttachments)) return null;
  return {
    from: toAddresses(envelope.from).map((a) => a.address),
    to: [...toAddresses(envelope.to), ...toAddresses(envelope.cc)].map((a) => a.address),
    subject: envelope.subject ?? '',
    hasAttachment: collectAttachments(bodyStructure).length > 0,
  };
}

/** null when the server gave no time, or none that can be read. */
export function arrivalTime({ internalDate }: FetchMessageObject): number | null {
  const at = internalDate === undefined ? NaN : new Date(internalDate).getTime();
  return Number.isFinite(at) ? at : null;
}

/**
 * The labels of a message read in `folder`, by the names of a rule (D119); on another server the
 * folder is the only one. null when they cannot be known, which hides the message from a rule about
 * labels. Gmail needs the fetch field `labels`.
 */
export function messageLabels(
  gmail: boolean,
  folder: OpenMailbox | ListResponse,
  { labels }: FetchMessageObject,
): string[] | null {
  const { path, specialUse } = folder;
  if (!gmail) return [path];
  if (labels === undefined) return null;
  // Its label is known by its special use only, and Gmail leaves it out of the labels.
  if (specialUse === undefined && isGmailSystemPath(path)) return null;
  return gmailLabels(labels, { path, ...(specialUse === undefined ? {} : { specialUse }) });
}
