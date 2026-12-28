import { createHash } from 'node:crypto';
import * as z from 'zod';
import { parseJsonText } from '../boundary.js';

// The mail filter rule (D92, D93): its shape, its matching and its wording. Pure, no IMAP and no
// storage. A wrong "passes" shows the AI mail the owner hid, so every doubt hides.

export const MAX_CONDITIONS = 20;
/** Part of fixedKey: raise it when the matching changes, so that the indexes are rebuilt (D106). */
const MATCHER_VERSION = 1;
export const MAX_VALUE_LENGTH = 500;
export const MAX_DAYS = 9999;
const DAY_MS = 24 * 60 * 60 * 1000;
const STAR = '*'.charCodeAt(0);

export type TextField = 'from' | 'to' | 'subject' | 'label';
type TextRel = 'has' | 'hasnot' | 'is' | 'isnot';
interface TextCondition {
  field: TextField;
  rel: TextRel;
  value: string;
}
export type Condition =
  | TextCondition
  | { field: 'attach'; rel: 'yes' | 'no' }
  | { field: 'date'; rel: 'older' | 'newer'; days: number };
interface SubGroup {
  op: 'and' | 'or';
  items: Condition[];
}
export interface Group {
  op: 'and' | 'or';
  items: (Condition | SubGroup)[];
}
export interface FilterRule {
  show: Group;
  hide: Group;
}

export interface MessageFacts {
  /** Bare addresses only: anyone can write a display name freely (D94). */
  from: string[];
  /** To and Cc. */
  to: string[];
  subject: string;
  hasAttachment: boolean;
  receivedAt: number | null;
  /** Canonical names (D119), or the folder. */
  labels: string[];
}

/** One bit per condition that cannot change during a message's life, per half, in rule order. */
export interface FixedMasks {
  show: number;
  hide: number;
}

export const isExact = (rel: Condition['rel']): boolean => rel === 'is' || rel === 'isnot';
export const isNegated = ({ rel }: Condition): boolean =>
  rel === 'hasnot' || rel === 'isnot' || rel === 'no';
const isPeople = (field: TextField): boolean => field === 'from' || field === 'to';

/** The alternatives in a value. An exact label is one name, because a name may hold a comma. */
export function valuesOf({ field, rel, value }: TextCondition): string[] {
  const parts =
    field === 'label' && isExact(rel) ? [value] : value.split(isPeople(field) ? /[\s,;]+/ : ',');
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/** The same alternatives written evenly. An exact label stays as it is: its spaces may count. */
export function tidyValue(condition: TextCondition): string {
  if (condition.field === 'label' && isExact(condition.rel)) return condition.value;
  const tidy = valuesOf(condition).join(', ');
  // The added spaces must not make a good value too long.
  return tidy.length <= MAX_VALUE_LENGTH ? tidy : condition.value;
}

const FULL_ADDRESS = /^[^@]+@[^@]+$/;

/** Refuses a value that would match nothing, or everything, by mistake. */
function isUsable(condition: TextCondition): boolean {
  const values = valuesOf(condition);
  const exactAddress = isPeople(condition.field) && isExact(condition.rel);
  return (
    values.length > 0 &&
    values.every(
      (v) => !/^\*+$/.test(v) && (!exactAddress || v.includes('*') || FULL_ADDRESS.test(v)),
    )
  );
}

const operator = z.enum(['and', 'or']);
const conditionSchema = z.union([
  z
    .strictObject({
      field: z.enum(['from', 'to', 'subject', 'label']),
      rel: z.enum(['has', 'hasnot', 'is', 'isnot']),
      value: z.string().max(MAX_VALUE_LENGTH),
    })
    .refine(isUsable),
  z.strictObject({ field: z.literal('attach'), rel: z.enum(['yes', 'no']) }),
  z.strictObject({
    field: z.literal('date'),
    rel: z.enum(['older', 'newer']),
    days: z.int().min(1).max(MAX_DAYS),
  }),
]);
const subGroupSchema = z.strictObject({ op: operator, items: z.array(conditionSchema) });
const groupSchema = z
  .strictObject({ op: operator, items: z.array(z.union([conditionSchema, subGroupSchema])) })
  .refine((group) => conditionsOf(group).length <= MAX_CONDITIONS);

export const filterRuleSchema: z.ZodType<FilterRule> = z.strictObject({
  show: groupSchema,
  hide: groupSchema,
});

/** null: unreadable, which a caller must never take for "no filter" (D110). */
export function parseRule(json: string): FilterRule | null {
  try {
    return filterRuleSchema.safeParse(parseJsonText(json)).data ?? null;
  } catch {
    return null;
  }
}

function conditionsOf(group: Group): Condition[] {
  return group.items.flatMap((item) => ('items' in item ? item.items : [item]));
}

function allConditions(rule: FilterRule): Condition[] {
  return [...conditionsOf(rule.show), ...conditionsOf(rule.hide)];
}

export function isEmptyRule(rule: FilterRule): boolean {
  return allConditions(rule).length === 0;
}

export function needsAttachments(rule: FilterRule): boolean {
  return allConditions(rule).some((c) => c.field === 'attach');
}

export function hasDate(rule: FilterRule): boolean {
  return allConditions(rule).some((c) => c.field === 'date');
}

export function labelConditions(rule: FilterRule): Condition[] {
  return allConditions(rule).filter((c) => c.field === 'label');
}

/** How two names or texts are compared: NFC, and case is ignored (D93). */
export const fold = (text: string): string => text.normalize('NFC').toLowerCase();

/**
 * Whether the whole text fits the pattern: * is any number of characters, case is ignored. On a
 * mismatch only the last * takes one more character, so the work is at most pattern times text.
 * Not a RegExp, which would backtrack far longer on many stars.
 */
export function fits(pattern: string, text: string): boolean {
  const p = fold(pattern);
  const t = fold(text);
  let i = 0;
  let k = 0;
  let star = -1;
  let from = 0;
  while (k < t.length) {
    // NaN past the end of the pattern, which equals no character of the text.
    const wanted = p.charCodeAt(i);
    if (wanted === STAR) {
      star = i++;
      from = k;
    } else if (wanted === t.charCodeAt(k)) {
      i++;
      k++;
    } else if (star >= 0) {
      i = star + 1;
      k = ++from;
    } else {
      return false;
    }
  }
  while (p.charCodeAt(i) === STAR) i++;
  return i === p.length;
}

/** One fitting value is enough; a negated relation is true when no value fits any text. */
export function conditionFits(condition: Condition, texts: readonly string[]): boolean {
  if (condition.field === 'attach' || condition.field === 'date') return false;
  const { rel } = condition;
  const hit = valuesOf(condition).some((value) => {
    const pattern = isExact(rel) ? value : `*${value}*`;
    return texts.some((text) => fits(pattern, text));
  });
  return isNegated(condition) ? !hit : hit;
}

/** Whether a label condition is about this label, negation left out. */
export const namesLabel = (condition: Condition, label: string): boolean =>
  condition.field === 'label' && conditionFits(condition, [label]) !== isNegated(condition);

/** null: not known from what there is. */
type Truth = boolean | null;

function combine(op: 'and' | 'or', truths: Truth[]): Truth {
  const decisive = op === 'or';
  if (truths.includes(decisive)) return decisive;
  return truths.includes(null) ? null : !decisive;
}

/**
 * The truth of a half, or undefined when it has no condition and so is not set. `truth` is called
 * for every condition in rule order, none is skipped: the mask bits depend on that.
 */
function evaluate(group: Group, truth: (c: Condition) => Truth): Truth | undefined {
  const truths: Truth[] = [];
  for (const item of group.items) {
    if (!('items' in item)) truths.push(truth(item));
    else if (item.items.length > 0) truths.push(combine(item.op, item.items.map(truth)));
  }
  return truths.length === 0 ? undefined : combine(group.op, truths);
}

/** Visible: the show half is not set or true, and the hide half is not set or false (D92). */
function visible(show: Truth | undefined, hide: Truth | undefined): boolean {
  return (show === undefined || show === true) && (hide === undefined || hide === false);
}

/** An arrival time that a date condition can be computed from. */
const isKnownTime = (at: number | null): at is number => at !== null && Number.isFinite(at);

function dateFits(c: Condition & { field: 'date' }, receivedAt: number, now: number): boolean {
  const older = now - receivedAt > c.days * DAY_MS;
  return c.rel === 'older' ? older : !older;
}

type FixedCondition = Exclude<Condition, { field: 'date' }>;

/** A condition on the sender, the recipients, the subject or the attachments. */
function isFixed(c: Condition): c is FixedCondition {
  return c.field !== 'date' && c.field !== 'label';
}

function fixedFits(c: FixedCondition, facts: Omit<MessageFacts, 'labels' | 'receivedAt'>): boolean {
  switch (c.field) {
    case 'attach':
      return facts.hasAttachment === (c.rel === 'yes');
    case 'from':
      return conditionFits(c, facts.from);
    case 'to':
      return conditionFits(c, facts.to);
    case 'subject':
      return conditionFits(c, [facts.subject]);
    case 'label':
      return false;
  }
}

export function passes(rule: FilterRule, facts: MessageFacts, now: number): boolean {
  const { receivedAt } = facts;
  if (hasDate(rule) && !isKnownTime(receivedAt)) return false;
  const truth = (c: Condition): boolean => {
    if (c.field === 'date') return isKnownTime(receivedAt) && dateFits(c, receivedAt, now);
    if (c.field === 'label') return conditionFits(c, facts.labels);
    return fixedFits(c, facts);
  };
  return visible(evaluate(rule.show, truth), evaluate(rule.hide, truth));
}

export function fixedMasks(
  rule: FilterRule,
  facts: Omit<MessageFacts, 'labels' | 'receivedAt'>,
): FixedMasks {
  const mask = (group: Group): number =>
    conditionsOf(group)
      .filter(isFixed)
      .reduce((bits, c, i) => (fixedFits(c, facts) ? bits | (1 << i) : bits), 0);
  return { show: mask(rule.show), hide: mask(rule.hide) };
}

/** Evaluates a half with the fixed conditions read from their bits and the rest from `other`. */
function evaluateMasked(
  group: Group,
  mask: number,
  other: (c: Condition) => Truth,
): Truth | undefined {
  let bit = 0;
  return evaluate(group, (c) => (isFixed(c) ? (mask & (1 << bit++)) !== 0 : other(c)));
}

/** False only when no labels and no arrival time could make the message visible. */
export function canEverPass(rule: FilterRule, masks: FixedMasks): boolean {
  const unknown = (): null => null;
  const show = evaluateMasked(rule.show, masks.show, unknown);
  const hide = evaluateMasked(rule.hide, masks.hide, unknown);
  return show !== false && hide !== true;
}

/** `passes` from the stored bits. `labelHit` is the truth of a label condition, negation included. */
export function passesIndexed(
  rule: FilterRule,
  masks: FixedMasks,
  receivedAt: number | null,
  now: number,
  labelHit: (c: Condition) => boolean,
): boolean {
  if (hasDate(rule) && !isKnownTime(receivedAt)) return false;
  const other = (c: Condition): boolean => {
    if (c.field !== 'date') return labelHit(c);
    return isKnownTime(receivedAt) && dateFits(c, receivedAt, now);
  };
  return visible(
    evaluateMasked(rule.show, masks.show, other),
    evaluateMasked(rule.hide, masks.hide, other),
  );
}

/**
 * Equal when an index built for one rule serves the other: the same and/or shape and fixed
 * conditions. Of a label or date condition only its place counts. A hash, so that storing the key
 * writes no address or subject of the rule to disk.
 */
export function fixedKey(rule: FilterRule): string {
  const leaf = (c: Condition): string[] => {
    if (!isFixed(c)) return [c.field];
    return c.field === 'attach' ? [c.field, c.rel] : [c.field, c.rel, c.value];
  };
  const shape = ({ op, items }: Group): string => {
    const parts = items.flatMap((item) => {
      if (!('items' in item)) return [JSON.stringify(leaf(item))];
      return item.items.length > 0 ? [JSON.stringify([item.op, item.items.map(leaf)])] : [];
    });
    return JSON.stringify([op, parts]);
  };
  const text = JSON.stringify([MATCHER_VERSION, shape(rule.show), shape(rule.hide)]);
  return createHash('sha256').update(text).digest('hex');
}

function describeValues(c: TextCondition): string {
  const quoted = isPeople(c.field) ? valuesOf(c) : valuesOf(c).map((v) => `"${v}"`);
  if (quoted.length === 1) return quoted.join('');
  return `${isNegated(c) ? 'any' : 'one'} of ${quoted.join(', ')}`;
}

const PHRASES: Record<TextField, Record<TextRel, string>> = {
  from: {
    has: 'sender contains',
    hasnot: 'sender does not contain',
    is: 'sender is',
    isnot: 'sender is not',
  },
  to: {
    has: 'recipient contains',
    hasnot: 'no recipient contains',
    is: 'recipient is',
    isnot: 'no recipient is',
  },
  subject: {
    has: 'subject contains',
    hasnot: 'subject does not contain',
    is: 'subject is',
    isnot: 'subject is not',
  },
  label: {
    has: 'a label or folder contains',
    hasnot: 'no label or folder contains',
    is: 'label or folder is',
    isnot: 'no label or folder is',
  },
};

function describeCondition(c: Condition): string {
  if (c.field === 'attach') return `it has ${c.rel === 'yes' ? 'an' : 'no'} attachment`;
  if (c.field === 'date') {
    return `it is ${c.rel} than ${String(c.days)} ${c.days === 1 ? 'day' : 'days'}`;
  }
  return `${PHRASES[c.field][c.rel]} ${describeValues(c)}`;
}

function describeGroup({ op, items }: Group): string {
  return items
    .flatMap((item) => {
      if (!('items' in item)) return [describeCondition(item)];
      const inner = item.items.map(describeCondition).join(` ${item.op} `);
      if (item.items.length === 0) return [];
      return [item.items.length > 1 ? `(${inner})` : inner];
    })
    .join(` ${op} `);
}

/** The rule as an English sentence, which the AI reads (D111). */
export function describeRule(rule: FilterRule): string {
  const show = describeGroup(rule.show);
  const hide = describeGroup(rule.hide);
  if (show === '')
    return hide === '' ? 'All mail is visible.' : `All mail is visible except: ${hide}.`;
  const only = `Only this mail is visible: ${show}.`;
  return hide === '' ? only : `${only} Hidden even then: ${hide}.`;
}

/** The lines of an "or" list; an "or" inside it and a group of one line belong to the same list. */
function orLines(group: Group): Condition[] {
  return group.items.flatMap((item) => {
    if (!('items' in item)) return [item];
    return item.op === 'or' || item.items.length === 1 ? item.items : [];
  });
}

/** "Not A or not B" is true for nearly every mail: the editor warns about it in the hide half. */
export function hidesNearlyAll(group: Group): boolean {
  const isList = group.op === 'or' || group.items.length === 1;
  if (isList && orLines(group).filter(isNegated).length > 1) return true;
  return group.items.some((item) => 'items' in item && hidesNearlyAll(item));
}
