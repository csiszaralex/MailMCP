import { describe, expect, it } from 'vitest';
import { foldName, NAME_PATTERN, newKey } from '../../src/config/names.js';

describe('NAME_PATTERN', () => {
  it.each(['a', '7', 'my-shop', 'a--b', 'a'.repeat(32)])('accepts %s', (name) => {
    expect(NAME_PATTERN.test(name)).toBe(true);
  });

  it.each(['', '-a', 'a-', 'A', 'á', 'a b', 'a/b', 'a\n', 'a'.repeat(33)])('refuses %j', (name) => {
    expect(NAME_PATTERN.test(name)).toBe(false);
  });
});

describe('foldName', () => {
  it('ignores case, outer spaces and how an accent is encoded', () => {
    expect(foldName('  BOHE\u0301M ')).toBe(foldName('boh\u00e9m'));
  });

  it('keeps names apart that differ in an accent or an inner space', () => {
    expect(foldName('Bohem')).not.toBe(foldName('Boh\u00e9m'));
    expect(foldName('My Shop')).not.toBe(foldName('MyShop'));
  });
});

describe('newKey', () => {
  it('is 16 hex characters, new on every call', () => {
    expect(newKey()).toMatch(/^[0-9a-f]{16}$/);
    expect(newKey()).not.toBe(newKey());
  });
});
