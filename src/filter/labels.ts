import { conditionFits, fits, labelConditions, valuesOf } from './rule.js';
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

/** The labels of the opened mailbox itself, which Gmail leaves out of X-GM-LABELS. */
function mailboxLabels({ path, specialUse }: { path: string; specialUse?: string }): string[] {
  if (path.toUpperCase() === 'INBOX') return ['INBOX'];
  if (specialUse === '\\All') return [];
  const system = SPECIAL_USE_LABELS.get(specialUse ?? '');
  if (system === undefined) return [path];
  // imapflow may guess a special use from a name alone, so a user's own label keeps its name too.
  return SYSTEM_PATH.test(path) ? [system] : [system, path];
}

export function gmailLabels(
  raw: Iterable<string>,
  openedMailbox: { path: string; specialUse?: string },
): string[] {
  const names = Array.from(raw, (label) => GMAIL_SYSTEM.get(label) ?? label);
  return [...new Set([...names, ...mailboxLabels(openedMailbox)])];
}

/**
 * The exact names (no *) that no label carries any more; such a filter is broken (D108). For a
 * Gmail account `known` has to hold the values of GMAIL_SYSTEM too: elsewhere a name like TRASH may
 * be missing, and a filter that hides it would hide nothing.
 */
export function missingNames(rule: FilterRule, known: readonly string[]): string[] {
  const names = labelConditions(rule).flatMap((c) =>
    c.field === 'label' && (c.rel === 'is' || c.rel === 'isnot') ? valuesOf(c) : [],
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
