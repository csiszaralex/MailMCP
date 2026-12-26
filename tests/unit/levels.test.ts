import { describe, expect, it } from 'vitest';
import { assertLevel, effectiveLevel, levelAllows } from '../../src/config/levels.js';
import { testAccount } from './account-fixture.js';

const account = testAccount({ key: 'k1', id: 'personal', level: 'send' });

describe('levelAllows', () => {
  it('orders read < draft < send', () => {
    expect(levelAllows('send', 'draft')).toBe(true);
    expect(levelAllows('draft', 'draft')).toBe(true);
    expect(levelAllows('draft', 'send')).toBe(false);
    expect(levelAllows('read', 'draft')).toBe(false);
  });
});

describe('effectiveLevel', () => {
  it.each([
    ['read', null, null],
    ['read', 'read', 'read'],
    ['read', 'draft', 'read'],
    ['read', 'send', 'read'],
    ['draft', null, null],
    ['draft', 'read', 'read'],
    ['draft', 'draft', 'draft'],
    ['draft', 'send', 'draft'],
    ['send', null, null],
    ['send', 'read', 'read'],
    ['send', 'draft', 'draft'],
    ['send', 'send', 'send'],
  ] as const)('limit %s and own %s give %s', (limit, own, expected) => {
    expect(effectiveLevel(limit, own)).toBe(expected);
  });
});

describe('assertLevel', () => {
  it('rejects a too low level with not_permitted', () => {
    expect(() => {
      assertLevel({ ...account, level: 'read' }, 'draft');
    }).toThrow(
      expect.objectContaining({
        code: 'not_permitted',
        message: 'Account "personal" has level read; this tool needs draft.',
      }),
    );
  });

  it('passes when the level is high enough', () => {
    expect(() => {
      assertLevel(account, 'send');
    }).not.toThrow();
  });
});
