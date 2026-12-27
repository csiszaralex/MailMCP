import { describe, expect, it } from 'vitest';
import {
  MAX_CONDITIONS,
  canEverPass,
  conditionFits,
  describeRule,
  filterRuleSchema,
  fits,
  fixedKey,
  fixedMasks,
  hasDate,
  hidesNearlyAll,
  isEmptyRule,
  labelConditions,
  needsAttachments,
  parseRule,
  passes,
  passesIndexed,
} from '../../src/filter/rule.js';
import type {
  Condition,
  FilterRule,
  Group,
  MessageFacts,
  TextField,
} from '../../src/filter/rule.js';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

type TextRel = 'has' | 'hasnot' | 'is' | 'isnot';
const c = (rel: TextRel, value: string, field: TextField = 'from'): Condition => ({
  field,
  rel,
  value,
});
const older = (days: number): Condition => ({ field: 'date', rel: 'older', days });
const newer = (days: number): Condition => ({ field: 'date', rel: 'newer', days });
const attach: Condition = { field: 'attach', rel: 'yes' };
const and = <T>(...items: T[]) => ({ op: 'and' as const, items });
const or = <T>(...items: T[]) => ({ op: 'or' as const, items });
const rule = (show: Group = and(), hide: Group = or()): FilterRule => ({ show, hide });
const facts = (over: Partial<MessageFacts> = {}): MessageFacts => ({
  from: ['sender@example.com'],
  to: ['valaki@example.com'],
  subject: 'Hello',
  hasAttachment: false,
  receivedAt: NOW - DAY,
  labels: ['INBOX'],
  ...over,
});
const saves = (value: object): boolean => filterRuleSchema.safeParse(value).success;

describe('fits', () => {
  it.each<[string, string, boolean]>([
    ['*@bank.example', 'info@BANK.example', true],
    ['*@bank.example', 'info@bank.example.evil.example', false],
    ['*@bank.example', 'info@bankxexample', false],
    ['a*sd+*', 'abcsd+tag@x.example', true],
    ['a*sd+*', 'abcsd@x.example', false],
    ['(a.b)[c]\\d^$|?', '(a.b)[c]\\d^$|?', true],
    ['(a.b)', '(axb)', false],
    ['*', '', true],
    ['', '', true],
    ['', 'a', false],
    ['a', '', false],
    ['a**b', 'ab', true],
    ['*a*b', 'xaxbxb', true],
    ['ÁRVÍZ*', 'árvíztűrő', true],
    ['a*b', 'a*b', true],
    ['é', 'e\u0301', true],
    ['valaki+*@example.com', 'VALAKI+teszt@example.com', true],
    ['valaki+*@example.com', 'valaki@example.com', false],
    ['valaki+*@example.com', 'valaki+x@example.com.example.org', false],
  ])('%s on %s is %s', (pattern, text, want) => {
    expect(fits(pattern, text)).toBe(want);
  });

  it.each<[string, string]>([
    ['*a'.repeat(250), `${'a'.repeat(100_000)}b`],
    ['*'.repeat(500), 'x'.repeat(100_000)],
    [`*${'a'.repeat(498)}b`, 'a'.repeat(100_000)],
  ])('stays fast on a hostile pattern (case %#)', (pattern, text) => {
    const start = performance.now();
    fits(pattern, text);
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

describe('conditionFits', () => {
  it.each<[Condition, string[], boolean]>([
    [c('is', 'x@a.example, *@b.example'), ['me@b.example'], true],
    [c('is', 'b.example'), ['me@b.example'], false],
    [c('has', 'b.example'), ['me@b.example'], true],
    [c('isnot', '*@a.example, *@b.example', 'to'), ['x@c.example', 'x@b.example'], false],
    [c('hasnot', 'z', 'to'), ['x@c.example'], true],
    [c('has', '50*kedvezmény', 'subject'), ['Most 50% kedvezmény!'], true],
    [c('has', '50*kedvezmény', 'subject'), ['Most 5% kedvezmény!'], false],
    [c('is', 'Munka, magán', 'label'), ['INBOX', 'munka, magán'], true],
    [c('isnot', 'Bank', 'label'), [], true],
    [c('is', 'a@x.example; b@x.example c@x.example'), ['c@x.example'], true],
  ])('case %#', (condition, texts, want) => {
    expect(conditionFits(condition, texts)).toBe(want);
  });
});

describe('hidesNearlyAll', () => {
  const no = c('isnot', 'a@b.example');
  const yes = c('is', 'a@b.example');
  it.each<[Group, boolean]>([
    [or(no, no), true],
    [or(no, yes), false],
    [and(no, no), false],
    [or<Group['items'][number]>(yes, and(no, no)), false],
    [and<Group['items'][number]>(yes, or(no, no)), true],
    [or<Group['items'][number]>(no, or(no, yes)), true],
    [or<Group['items'][number]>(no, and(no)), true],
    [or(), false],
  ])('case %#', (group, want) => {
    expect(hidesNearlyAll(group)).toBe(want);
  });
});

describe('filterRuleSchema and parseRule', () => {
  const ok = c('is', 'a@example.com');
  const many = (n: number): Condition[] => Array.from({ length: n }, () => ok);

  it('accepts one level of groups, empty groups and every field', () => {
    const value: FilterRule = rule(
      and<Group['items'][number]>(ok, or<Condition>(attach, older(1)), and()),
      or(c('has', 'x', 'subject'), c('isnot', 'Bank', 'label'), newer(9999)),
    );
    expect(parseRule(JSON.stringify(value))).toEqual(value);
  });

  it('accepts 20 conditions in each half and refuses 21, groups included', () => {
    expect(saves(rule(and(...many(MAX_CONDITIONS)), or(...many(MAX_CONDITIONS))))).toBe(true);
    expect(saves(rule(and(...many(21))))).toBe(false);
    expect(saves(rule(and(), or(...many(21))))).toBe(false);
    expect(saves(rule(and<Group['items'][number]>(...many(20), or(ok))))).toBe(false);
  });

  it.each<[string, object]>([
    ['a group in a group', rule(and<Group['items'][number]>(or(and(ok) as never)))],
    ['an unknown top key', { ...rule(), extra: 1 }],
    ['a missing half', { show: and() }],
    ['an unknown group key', rule({ ...and(), not: true } as Group)],
    ['an unknown operator', rule({ op: 'xor', items: [] } as never)],
    ['an unknown condition key', rule(and({ ...ok, extra: 1 }))],
    ['an unknown field', rule(and({ field: 'body', rel: 'has', value: 'x' } as never))],
    ['an unknown relation', rule(and({ field: 'from', rel: 'like', value: 'x' } as never))],
    ['a relation of another field', rule(and({ field: 'attach', rel: 'has' } as never))],
    ['an empty value', rule(and(c('has', '', 'subject')))],
    ['only separators', rule(and(c('has', ' , ,', 'subject')))],
    ['a value of only stars', rule(and(c('has', '**', 'subject')))],
    ['one star among values', rule(and(c('is', 'a@example.com, *')))],
    ['a star as a label', rule(and(c('is', '*', 'label')))],
    ['an exact address without @ and *', rule(and(c('is', 'example.com')))],
    ['an exact address without a name', rule(and(c('is', '@bank.example')))],
    ['an exact address without a domain', rule(and(c('isnot', 'info@')))],
    ['a negated exact one', rule(and(c('isnot', 'a@example.com, bob', 'to')))],
    ['a too long value', rule(and(c('has', 'a'.repeat(501), 'subject')))],
    ['zero days', rule(and(older(0)))],
    ['10000 days', rule(and(older(10_000)))],
    ['half a day', rule(and(older(1.5)))],
    ['days as text', rule(and({ field: 'date', rel: 'older', days: '7' } as never))],
  ])('refuses %s', (_name, value) => {
    expect(parseRule(JSON.stringify(value))).toBeNull();
  });

  it.each(['', '{', 'null', '[]', '"x"'])('reads %j as unreadable', (json) => {
    expect(parseRule(json)).toBeNull();
  });

  it('calls a rule without conditions empty', () => {
    expect(isEmptyRule(rule(and<Group['items'][number]>(or()), or()))).toBe(true);
    expect(isEmptyRule(rule(and(), or(ok)))).toBe(false);
  });
});

describe('passes', () => {
  const fit = c('is', 'sender@example.com');
  const miss = c('is', 'other@example.com');
  const halves = { empty: [], fitting: [fit], failing: [miss] };

  it.each<[keyof typeof halves, keyof typeof halves, boolean]>([
    ['empty', 'empty', true],
    ['empty', 'fitting', false],
    ['empty', 'failing', true],
    ['fitting', 'empty', true],
    ['fitting', 'fitting', false],
    ['fitting', 'failing', true],
    ['failing', 'empty', false],
    ['failing', 'fitting', false],
    ['failing', 'failing', false],
  ])('show %s, hide %s', (show, hide, want) => {
    expect(passes(rule(and(...halves[show]), or(...halves[hide])), facts(), NOW)).toBe(want);
  });

  it('does not count an empty group', () => {
    const show = or<Group['items'][number]>(and(), miss);
    expect(passes(rule(show), facts(), NOW)).toBe(false);
    expect(passes(rule(and<Group['items'][number]>(or(), fit)), facts(), NOW)).toBe(true);
    expect(passes(rule(and(), and<Group['items'][number]>(or())), facts(), NOW)).toBe(true);
  });

  it('counts exactly N x 24 hours as newer and one millisecond more as older', () => {
    const at = (age: number) => facts({ receivedAt: NOW - age });
    expect(passes(rule(and(newer(7))), at(7 * DAY), NOW)).toBe(true);
    expect(passes(rule(and(older(7))), at(7 * DAY), NOW)).toBe(false);
    expect(passes(rule(and(newer(7))), at(7 * DAY + 1), NOW)).toBe(false);
    expect(passes(rule(and(older(7))), at(7 * DAY + 1), NOW)).toBe(true);
  });

  it.each([null, Number.NaN])('hides an unknown arrival time (%s) from a date rule', (at) => {
    const unknown = facts({ receivedAt: at });
    for (const r of [
      rule(and(older(1))),
      rule(and(), or(older(1))),
      rule(or(fit, newer(1))),
      rule(and(), and(miss, newer(1))),
    ]) {
      expect(passes(r, unknown, NOW)).toBe(false);
      expect(passesIndexed(r, fixedMasks(r, unknown), at, NOW, () => true)).toBe(false);
    }
    expect(passes(rule(and(fit)), unknown, NOW)).toBe(true);
  });
});

describe('index view of a rule', () => {
  function random(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
  }

  it('agrees with passes on 2000 random rules and messages', () => {
    const next = random(20261227);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
    const some = <T>(max: number, make: () => T): T[] =>
      Array.from({ length: Math.floor(next() * (max + 1)) }, make);
    const address = (): string => pick(['a@example.com', 'b@example.org']);
    const condition = (): Condition => {
      const kind = pick(['from', 'to', 'subject', 'label', 'attach', 'date'] as const);
      if (kind === 'attach') return { field: kind, rel: pick(['yes', 'no'] as const) };
      if (kind === 'date') return pick([older, newer])(pick([1, 7]));
      const rel = pick(['has', 'hasnot', 'is', 'isnot'] as const);
      if (kind === 'from' || kind === 'to') return c(rel, address(), kind);
      return c(rel, pick(kind === 'label' ? ['INBOX', 'Bank'] : ['Hello', 'bill']), kind);
    };
    const group = (): Group => ({
      op: pick(['and', 'or'] as const),
      items: some<Group['items'][number]>(3, () =>
        next() < 0.25
          ? { op: pick(['and', 'or'] as const), items: some(3, condition) }
          : condition(),
      ),
    });
    const seen = { visible: 0, hidden: 0, never: 0 };
    for (let i = 0; i < 2000; i++) {
      const r = rule(group(), group());
      const f = facts({
        from: some(2, address),
        to: some(2, address),
        subject: pick(['Hello', 'Your bill', '']),
        hasAttachment: next() < 0.5,
        receivedAt: pick([null, NOW - DAY, NOW - 3 * DAY, NOW - 30 * DAY]),
        labels: some(2, () => pick(['INBOX', 'Bank'])),
      });
      const masks = fixedMasks(r, f);
      const want = passes(r, f, NOW);
      expect(passesIndexed(r, masks, f.receivedAt, NOW, (x) => conditionFits(x, f.labels))).toBe(
        want,
      );
      if (!canEverPass(r, masks)) {
        expect(want).toBe(false);
        seen.never++;
      }
      seen[want ? 'visible' : 'hidden']++;
    }
    expect(Math.min(seen.visible, seen.hidden, seen.never)).toBeGreaterThan(100);
  });

  it('takes label and date conditions as unknown in canEverPass', () => {
    const miss = c('is', 'other@example.com');
    const label = c('is', 'Bank', 'label');
    const ever = (r: FilterRule) => canEverPass(r, fixedMasks(r, facts()));
    expect(ever(rule(and(label, older(1)), or(label)))).toBe(true);
    expect(ever(rule(and(label, miss)))).toBe(false);
    expect(ever(rule(or(label, miss)))).toBe(true);
    expect(ever(rule(and(), or(label, c('is', 'sender@example.com'))))).toBe(false);
    expect(ever(rule(and(), and(label, c('is', 'sender@example.com'))))).toBe(true);
  });

  it('keeps the fixed key while only labels or day counts change', () => {
    const base = (label: string, days: number, from: string) =>
      rule(and(c('is', from), c('is', label, 'label'), older(days)));
    const key = fixedKey(base('Bank', 7, 'a@example.com'));
    expect(fixedKey(base('Work', 30, 'a@example.com'))).toBe(key);
    expect(fixedKey(base('Bank', 7, 'b@example.com'))).not.toBe(key);
    expect(fixedKey(rule(and(c('is', 'a@example.com'))))).not.toBe(
      fixedKey(rule(and(c('is', 'a@example.com'), older(7)))),
    );
    const has = c('has', 'x', 'subject');
    expect(fixedKey(rule(and(attach, has)))).not.toBe(fixedKey(rule(or(attach, has))));
    expect(key).not.toContain('example');
  });

  it('tells what a rule needs', () => {
    const label = c('is', 'Bank', 'label');
    const r = rule(and<Group['items'][number]>(or(attach)), or(label, older(1)));
    expect(needsAttachments(r)).toBe(true);
    expect(hasDate(r)).toBe(true);
    expect(labelConditions(r)).toEqual([label]);
    expect(needsAttachments(rule())).toBe(false);
    expect(hasDate(rule())).toBe(false);
  });
});

describe('describeRule', () => {
  it('says a single condition', () => {
    expect(describeRule(rule(and(c('is', 'valaki+*@example.com', 'to'))))).toBe(
      'Only this mail is visible: recipient is valaki+*@example.com.',
    );
  });

  it('says both halves with a group', () => {
    const show = or<Group['items'][number]>(
      and(c('is', '*@billing.example, tax@office.example'), attach),
      c('is', 'Invoices', 'label'),
    );
    const hide = or(c('has', 'payslip', 'subject'), c('isnot', 'a@example.com', 'to'), older(30));
    expect(describeRule(rule(show, hide))).toBe(
      'Only this mail is visible: (sender is one of *@billing.example, tax@office.example and it has an attachment) or label or folder is "Invoices". ' +
        'Hidden even then: subject contains "payslip" or no recipient is a@example.com or it is older than 30 days.',
    );
  });

  it('says a hide half alone and an empty rule', () => {
    expect(describeRule(rule(and(), or(c('hasnot', 'x, y', 'label'), newer(1))))).toBe(
      'All mail is visible except: no label or folder contains any of "x", "y" or it is newer than 1 day.',
    );
    expect(describeRule(rule())).toBe('All mail is visible.');
  });
});
