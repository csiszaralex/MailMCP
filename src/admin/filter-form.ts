import * as z from 'zod';
import { parseJsonText } from '../boundary.js';
import type { FilterInput } from '../config/registry.js';
import { missingNames } from '../filter/labels.js';
import {
  filterRuleSchema,
  hidesNearlyAll,
  isEmptyRule,
  MAX_CONDITIONS,
  MAX_VALUE_LENGTH,
  namesLabel,
  valuesOf,
  type Condition,
  type FilterRule,
  type Group,
} from '../filter/rule.js';
import type { Texts } from './texts/index.js';

/**
 * Between the filter editor and Registry. A form sends a filter as one text: the JSON of the rule,
 * '' for no filter, or KEEP. A missing field is KEEP too, so no form can lose a filter unseen.
 */
export const KEEP = 'keep';

/** Digits as a number, as the rule has them. Any other text stays, so that the page can show it. */
const daysSchema = z.union([
  z.number(),
  z.string().transform((text) => (/^\s*\d{1,4}\s*$/.test(text) ? Number(text) : text)),
]);
/** The shape the editor can send. Whether a value is good is for filterRuleSchema to say. */
const conditionSchema = z.union([
  z.strictObject({
    field: z.enum(['from', 'to', 'subject', 'label']),
    rel: z.enum(['has', 'hasnot', 'is', 'isnot']),
    value: z.string(),
  }),
  z.strictObject({ field: z.literal('attach'), rel: z.enum(['yes', 'no']) }),
  // A new line whose field is still to be chosen; it cannot be saved.
  z.strictObject({ field: z.literal('none') }),
  z.strictObject({
    field: z.literal('date'),
    rel: z.enum(['older', 'newer']),
    days: daysSchema,
  }),
]);
const operator = z.enum(['and', 'or']);
const subGroupSchema = z.strictObject({ op: operator, items: z.array(conditionSchema) });
const halfSchema = z.strictObject({
  op: operator,
  items: z.array(z.union([conditionSchema, subGroupSchema])),
});
const draftSchema = z.strictObject({ show: halfSchema, hide: halfSchema });

/** A filter as it was typed, right or wrong. Every FilterRule is one too. */
export type FilterDraft = z.infer<typeof draftSchema>;
type DraftHalf = FilterDraft['show'];
type DraftCondition = z.infer<typeof conditionSchema>;

export const NO_FILTER: FilterDraft = {
  show: { op: 'and', items: [] },
  hide: { op: 'or', items: [] },
};
const HALVES = ['show', 'hide'] as const;

export type TypedFilter =
  | { kind: 'keep' }
  | { kind: 'typed'; draft: FilterDraft }
  /** Nothing the editor sends. Never to be taken for "no filter" or KEEP without telling. */
  | { kind: 'damaged' };

export function readFilter(text: string | undefined): TypedFilter {
  if (text === undefined || text === KEEP) return { kind: 'keep' };
  if (text === '') return { kind: 'typed', draft: NO_FILTER };
  try {
    const { data } = draftSchema.safeParse(parseJsonText(text));
    return data === undefined ? { kind: 'damaged' } : { kind: 'typed', draft: data };
  } catch {
    return { kind: 'damaged' };
  }
}

/** For Registry; undefined if it cannot be saved. */
export function filterInput(text: string | undefined): FilterInput | undefined {
  const read = readFilter(text);
  if (read.kind === 'keep') return 'keep';
  if (read.kind === 'damaged') return undefined;
  const rule = filterRuleSchema.safeParse(read.draft).data;
  return rule !== undefined && isEmptyRule(rule) ? null : rule;
}

interface Line {
  /** Its place: the half, then the index in it, then the one in the group, such as 'hide-2-0'. */
  at: string;
  condition: DraftCondition;
}

function linesOf(name: (typeof HALVES)[number], half: DraftHalf): Line[] {
  return half.items.flatMap((item, i) => {
    const at = `${name}-${String(i)}`;
    if (!('items' in item)) return [{ at, condition: item }];
    return item.items.map((condition, k) => ({ at: `${at}-${String(k)}`, condition }));
  });
}

export const isEmptyDraft = (draft: FilterDraft): boolean =>
  HALVES.every((name) => linesOf(name, draft[name]).length === 0);

/** The rule with this condition alone, which is how the rules of a whole one apply to it. */
const ruleOf = (condition: DraftCondition): object => ({
  ...NO_FILTER,
  show: { op: 'and', items: [condition] },
});
const isGood = (condition: DraftCondition): boolean =>
  filterRuleSchema.safeParse(ruleOf(condition)).success;

const DOMAIN = /^@?([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i;

/** Why filterRuleSchema refuses a condition; undefined if it does not. */
function faultOf(t: Texts, condition: DraftCondition): string | undefined {
  if (condition.field === 'none') return t.eNoField;
  if (isGood(condition)) return undefined;
  if (condition.field === 'date') return t.eDays;
  if (condition.field === 'attach') return t.errors.invalid.filter;
  if (condition.value.length > MAX_VALUE_LENGTH) return t.eLong;
  const isPeople = condition.field === 'from' || condition.field === 'to';
  const values = valuesOf(condition);
  if (values.length === 0) return isPeople ? t.eAddrList : t.eTextList;
  const odd = values.find((value) => !isGood({ ...condition, value })) ?? '';
  if (/^\*+$/.test(odd)) return t.eOnlyStar;
  const domain = DOMAIN.exec(odd)?.[1];
  return domain === undefined ? t.eAddrOdd(odd) : t.eAddrDomain(domain);
}

function faultsOf(t: Texts, draft: FilterDraft): Record<string, string> {
  const faults: [string, string][] = [];
  for (const name of HALVES) {
    const lines = linesOf(name, draft[name]);
    if (lines.length > MAX_CONDITIONS) faults.push([name, t.eMany(MAX_CONDITIONS)]);
    for (const { at, condition } of lines) {
      const fault = faultOf(t, condition);
      if (fault !== undefined) faults.push([at, fault]);
    }
  }
  return Object.fromEntries(faults);
}

/** The first reason why filterInput gives nothing for this text. */
export function filterProblem(t: Texts, text: string | undefined): string {
  const read = readFilter(text);
  if (read.kind === 'damaged') return t.eBroken;
  const faults = read.kind === 'typed' ? Object.values(faultsOf(t, read.draft)) : [];
  return faults[0] ?? t.errors.invalid.filter;
}

/** About one label condition, by the names a rule is matched with (knownNames). */
function labelWarning(
  t: Texts,
  gmail: boolean,
  condition: DraftCondition,
  known: readonly string[],
): string | undefined {
  if (condition.field !== 'label') return undefined;
  const rule = filterRuleSchema.safeParse(ruleOf(condition)).data;
  if (rule === undefined) return undefined;
  const noun = t.words.noun[gmail ? 'gmail' : 'server'];
  // The very check that closes the account's mail (D108).
  if (missingNames(rule, known).length > 0) return t.gone(noun);
  return known.some((name) => namesLabel(condition, name)) ? undefined : t.noMatch(noun);
}

/** Only the shape and the negations count for hidesNearlyAll, so any days and any field will do. */
function shapeOf(half: DraftHalf): Group {
  const plain = (c: DraftCondition): Condition => {
    if (c.field === 'none') return { field: 'attach', rel: 'yes' };
    return c.field === 'date' ? { ...c, days: 1 } : c;
  };
  return {
    op: half.op,
    items: half.items.map((item) =>
      'items' in item ? { op: item.op, items: item.items.map(plain) } : plain(item),
    ),
  };
}

/** What the page says about a filter. The keys are the places of the lines, or a half. */
export interface FilterNotes {
  sentence: string;
  errors: Record<string, string>;
  warnings: Record<string, string>;
}

/** `known`: the names the account has, or null while they are not known. */
export function filterNotes(
  t: Texts,
  gmail: boolean,
  draft: FilterDraft,
  known: readonly string[] | null,
): FilterNotes {
  const warnings: [string, string][] = [];
  for (const { at, condition } of HALVES.flatMap((name) => linesOf(name, draft[name]))) {
    const warning = known === null ? undefined : labelWarning(t, gmail, condition, known);
    if (warning !== undefined) warnings.push([at, warning]);
  }
  if (hidesNearlyAll(shapeOf(draft.hide))) warnings.push(['hide', t.nearlyAll]);
  return {
    sentence: sentenceOf(t, gmail, draft),
    errors: faultsOf(t, draft),
    warnings: Object.fromEntries(warnings),
  };
}

function conditionText(t: Texts, gmail: boolean, c: DraftCondition): string {
  const { words } = t;
  if (c.field === 'none') return words.missing;
  if (c.field === 'attach') return words.attach[c.rel];
  if (c.field === 'date') return words.date[c.rel](String(c.days).trim() || words.missing);
  const isPeople = c.field === 'from' || c.field === 'to';
  const values = valuesOf(c).map((value) => (isPeople ? value : words.quote(value)));
  const text = values.join(' / ') || words.missing;
  if (c.field === 'label') return words.labels[gmail ? 'gmail' : 'server'][c.rel](text);
  return words[c.field][c.rel](text);
}

function halfText(t: Texts, gmail: boolean, { op, items }: DraftHalf): string {
  const join = (texts: readonly string[], by: 'and' | 'or'): string =>
    texts.join(` ${t.words[by]} `);
  const parts = items.flatMap((item) => {
    if (!('items' in item)) return [conditionText(t, gmail, item)];
    if (item.items.length === 0) return [];
    const inner = join(
      item.items.map((c) => conditionText(t, gmail, c)),
      item.op,
    );
    return [item.items.length > 1 ? `(${inner})` : inner];
  });
  return join(parts, op);
}

/** The filter in the owner's language; describeRule in rule.ts has the text for the AI. */
export function sentenceOf(t: Texts, gmail: boolean, filter: FilterDraft | FilterRule): string {
  const show = halfText(t, gmail, filter.show);
  const hide = halfText(t, gmail, filter.hide);
  if (show === '') return hide === '' ? t.words.neither : t.words.hideOnly(hide);
  return hide === '' ? t.words.showOnly(show) : t.words.both(show, hide);
}
