import { describe, expect, it } from 'vitest';
import {
  GMAIL_SYSTEM,
  gmailLabels,
  knownNames,
  matchesAnyRule,
  missingNames,
  touchesRules,
} from '../../src/filter/labels.js';
import type { Condition, FilterRule } from '../../src/filter/rule.js';

const label = (rel: 'has' | 'hasnot' | 'is' | 'isnot', value: string): Condition => ({
  field: 'label',
  rel,
  value,
});
const rule = (show: Condition[], hide: Condition[] = []): FilterRule => ({
  show: { op: 'and', items: show },
  hide: { op: 'or', items: hide },
});
const INBOX = { path: 'INBOX', specialUse: '\\Inbox' };
const sorted = (names: string[]): string[] => names.toSorted();

describe('gmailLabels', () => {
  it('names the system labels as D119 lists them', () => {
    expect([...GMAIL_SYSTEM.values()]).toEqual([
      'INBOX',
      'SENT',
      'DRAFT',
      'STARRED',
      'IMPORTANT',
      'MUTED',
      'TRASH',
      'SPAM',
    ]);
    expect(gmailLabels([...GMAIL_SYSTEM.keys(), 'Work/Clients'], { path: 'INBOX' })).toEqual([
      ...GMAIL_SYSTEM.values(),
      'Work/Clients',
    ]);
  });

  it.each<[string[], { path: string; specialUse?: string }, string[]]>([
    [['\\Important'], INBOX, ['IMPORTANT', 'INBOX']],
    [['\\Inbox'], INBOX, ['INBOX']],
    [[], { path: 'inbox' }, ['INBOX']],
    [['\\Inbox'], { path: 'Bank' }, ['Bank', 'INBOX']],
    [['Bank'], { path: '[Gmail]/All Mail', specialUse: '\\All' }, ['Bank']],
    [[], { path: '[Gmail]/Trash', specialUse: '\\Trash' }, ['TRASH']],
    [[], { path: '[Google Mail]/Spam', specialUse: '\\Junk' }, ['SPAM']],
    [[], { path: '[Gmail]/Sent Mail', specialUse: '\\Sent' }, ['SENT']],
    [[], { path: '[Gmail]/Drafts', specialUse: '\\Drafts' }, ['DRAFT']],
    [[], { path: '[Gmail]/Starred', specialUse: '\\Flagged' }, ['STARRED']],
    [[], { path: '[Gmail]/Important', specialUse: '\\Important' }, ['IMPORTANT']],
    // imapflow guesses a special use from the name: the label itself must not get lost.
    [[], { path: 'Archive', specialUse: '\\Archive' }, ['Archive']],
    [[], { path: 'Label', specialUse: '\\Sent' }, ['Label']],
    [[], { path: 'All', specialUse: '\\All' }, ['All']],
  ])('case %#', (raw, opened, want) => {
    expect(sorted(gmailLabels(new Set(raw), opened))).toEqual(sorted(want));
  });
});

describe('missingNames', () => {
  it('lists the exact names without a star that no label carries', () => {
    const r = rule(
      [label('is', 'Gone'), label('is', 'BANK'), label('isnot', 'Also, gone')],
      [
        label('is', 'Gone*'),
        label('has', 'nothing'),
        label('hasnot', 'none'),
        label('is', 'trash'),
      ],
    );
    expect(missingNames(r, [...GMAIL_SYSTEM.values(), 'Bank'])).toEqual(['Gone', 'Also, gone']);
    expect(missingNames(r, ['Bank'])).toEqual(['Gone', 'Also, gone', 'trash']);
    expect(missingNames(rule([label('is', 'é')]), ['e\u0301'])).toEqual([]);
  });
});

describe('matchesAnyRule', () => {
  const rules = [
    rule([label('is', 'Bank'), label('hasnot', 'priv, secret')]),
    rule([], [label('isnot', 'Work/*')]),
  ];

  it.each<[string, boolean]>([
    ['bank', true],
    ['Bank/2025', false],
    ['My Private things', true],
    ['Secrets', true],
    ['work/clients', true],
    ['Work', false],
  ])('%s: %s', (name, want) => {
    expect(matchesAnyRule(rules, name)).toBe(want);
  });

  it('ignores the other fields', () => {
    const other = rule([{ field: 'subject', rel: 'has', value: 'Bank' }]);
    expect(matchesAnyRule([other], 'Bank')).toBe(false);
  });
});

describe('knownNames', () => {
  it('knows the system labels of Gmail by their own name, not by their folder', () => {
    const paths = ['INBOX', '[Gmail]/Kuka', 'Work'];
    expect(knownNames(paths, true)).toEqual([...GMAIL_SYSTEM.values(), 'INBOX', 'Work']);
    expect(knownNames(paths, false)).toEqual(paths);
  });
});

describe('touchesRules', () => {
  const rules = [rule([], [label('is', 'Clients/Bank'), label('has', 'secret')])];
  const EXISTING = ['Work', 'Notes', 'Notes/My secrets'];
  it.each<[string, boolean]>([
    ['Clients/Bank', true],
    ['Clients', true],
    ['clients/bank/', true],
    ['Clients/Bank/2025', true],
    ['Clients/\u200bBank', true],
    // A label below it matches.
    ['Notes', true],
    ['A secret', true],
    ['Clients/Banks', false],
    ['Client', false],
    ['Work', false],
    ['Work/New', false],
  ])('%j: %s', (name, want) => {
    expect(touchesRules(rules, name, EXISTING, '/')).toBe(want);
  });

  it('allows a label below one that exists, and refuses the place a pattern starts from', () => {
    expect(touchesRules([rule([label('is', 'Work')])], 'Work/New', EXISTING, '/')).toBe(false);
    expect(touchesRules([rule([label('is', 'Clients/*')])], 'Clients', EXISTING, '/')).toBe(true);
    for (const name of ['Test  mail x', 'Test\u00a0mail x']) {
      expect(touchesRules([rule([label('is', 'Test mail*')])], name, EXISTING, '/')).toBe(true);
    }
  });
});
