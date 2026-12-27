import { conditionFits, fits, fold, labelConditions, valuesOf } from './rule.js';
import type { Condition, FilterRule } from './rule.js';

// The one set of label names a filter is written and matched in (D119).

/** Gmail's system labels as X-GM-LABELS spells them, to the names used everywhere. */
export const GMAIL_SYSTEM: ReadonlyMap<string, string> = new Map([
  ['\\Inbox', 'INBOX'],
  ['\\Sent', 'SENT'],
  ['\\Draft', 'DRAFT'],
  ['\\Starred', 'STARRED'],
  ['\\Important', 'IMPORTANT'],
  ['\\Muted', 'MUTED'],
  ['\\Trash', 'TRASH'],
  ['\\Spam', 'SPAM'],
]);

/** The label a system mailbox stands for, by the special use it is listed with. */
const SPECIAL_USE_LABELS = new Map([
  ['\\Inbox', 'INBOX'],
  ['\\Sent', 'SENT'],
  ['\\Drafts', 'DRAFT'],
  ['\\Flagged', 'STARRED'],
  ['\\Important', 'IMPORTANT'],
  ['\\Trash', 'TRASH'],
  ['\\Junk', 'SPAM'],
]);

const SYSTEM_PATH = /^\[(Gmail|Google Mail)\]\//;
export const isGmailSystemPath = (path: string): boolean => SYSTEM_PATH.test(path);

/** The labels of the opened mailbox itself, which Gmail leaves out of X-GM-LABELS. */
function mailboxLabels({ path, specialUse }: { path: string; specialUse?: string }): string[] {
  if (path.toUpperCase() === 'INBOX') return ['INBOX'];
  // imapflow may guess a special use from the name of a user's own label, which stays just that.
  if (!SYSTEM_PATH.test(path)) return [path];
  if (specialUse === '\\All') return [];
  return [SPECIAL_USE_LABELS.get(specialUse ?? '') ?? path];
}

export function gmailLabels(
  raw: Iterable<string>,
  openedMailbox: { path: string; specialUse?: string },
): string[] {
  const names = Array.from(raw, (label) => GMAIL_SYSTEM.get(label) ?? label);
  return [...new Set([...names, ...mailboxLabels(openedMailbox)])];
}

const isExact = (rel: Condition['rel']): boolean => rel === 'is' || rel === 'isnot';

/**
 * The names a filter may use for these existing labels or folders, for `missingNames`. Gmail's
 * system mailboxes go by their system name only: no message carries their path as a label.
 */
export function knownNames(paths: readonly string[], gmail: boolean): string[] {
  if (!gmail) return [...paths];
  return [...GMAIL_SYSTEM.values(), ...paths.filter((path) => !SYSTEM_PATH.test(path))];
}

/**
 * The exact names (no *) that no label carries any more; such a filter is broken (D108). For a
 * Gmail account `known` has to hold the values of GMAIL_SYSTEM too: elsewhere a name like TRASH may
 * be missing, and a filter that hides it would hide nothing.
 */
export function missingNames(rule: FilterRule, known: readonly string[]): string[] {
  const names = labelConditions(rule).flatMap((c) =>
    c.field === 'label' && isExact(c.rel) ? valuesOf(c) : [],
  );
  return [...new Set(names)].filter(
    (name) => !name.includes('*') && !known.some((label) => fits(name, label)),
  );
}

/** Whether a label condition of any rule, negated or not, names this label (D109). */
export function matchesAnyRule(rules: readonly FilterRule[], name: string): boolean {
  const named = (c: Condition): boolean => {
    if (c.field !== 'label') return false;
    const hit = conditionFits(c, [name]);
    return c.rel === 'hasnot' || c.rel === 'isnot' ? !hit : hit;
  };
  return rules.some((rule) => labelConditions(rule).some(named));
}

/** The part before the first * of every exact name in the rules. */
function exactNames(rules: readonly FilterRule[]): string[] {
  return rules
    .flatMap((rule) => labelConditions(rule))
    .flatMap((c) => (c.field === 'label' && isExact(c.rel) ? valuesOf(c) : []))
    .map((name) => name.split('*', 1).join(''));
}

/** As a server may store the name: without empty levels, needless spaces and invisible characters. */
function tidied(name: string, delimiter: string): string {
  return name
    .split(delimiter)
    .map((level) => level.replace(/\p{C}/gu, '').replace(/\s+/g, ' ').trim())
    .filter((level) => level !== '')
    .join(delimiter);
}

/**
 * Whether making, renaming or deleting `name` could change what a rule finds (D109): a rule names
 * it, a label below it, or a missing label above it, which a server may create along with it.
 * `existing` are the labels that can hold mail.
 */
export function touchesRules(
  rules: readonly FilterRule[],
  name: string,
  existing: readonly string[],
  delimiter: string,
): boolean {
  const known = new Set(existing.map(fold));
  return [name, tidied(name, delimiter)].some((form) => {
    const below = fold(form + delimiter);
    const levels = form.split(delimiter);
    const missingAbove = levels
      .slice(1)
      .map((_, i) => levels.slice(0, i + 1).join(delimiter))
      .filter((above) => !known.has(fold(above)));
    const children = existing.filter((label) => fold(label).startsWith(below));
    return (
      [form, ...missingAbove, ...children].some((n) => matchesAnyRule(rules, n)) ||
      exactNames(rules).some((n) => fold(n).startsWith(below))
    );
  });
}
