import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { languageFrom, texts } from '../../src/admin/texts/index.js';
import type { FieldError } from '../../src/config/registry.js';
import type { TestOutcome } from '../../src/mail/connection-test.js';

type Node = string | ((...args: never[]) => string) | readonly Node[] | { [key: string]: Node };

/** Every path with what stands there: a string, or a function with its argument count. */
function shape(node: Node, path: string): string[] {
  if (typeof node === 'string') return [`${path}: string`];
  if (typeof node === 'function') return [`${path}: function(${String(node.length)})`];
  return Object.entries(node).flatMap(([key, value]: [string, Node]) =>
    shape(value, `${path}.${key}`),
  );
}

// Records, so that a new value of either type fails the type check here.
const FIELD_ERRORS: Record<FieldError, true> = {
  invalid: true,
  taken: true,
  locked: true,
  required: true,
  password_again: true,
  stale: true,
};
const OUTCOMES: Record<TestOutcome['result'], true> = {
  ok: true,
  rejected: true,
  unreachable: true,
  limited: true,
};

describe('admin texts', () => {
  it('both languages have the same keys, kinds and argument counts', () => {
    expect(shape(texts.en, 'texts').sort()).toEqual(shape(texts.hu, 'texts').sort());
  });

  it('no Hungarian text has a dash', () => {
    // The whole file: texts that are built by a function are covered too.
    expect(readFileSync('src/admin/texts/hu.ts', 'utf8')).not.toMatch(/[–—]/);
  });

  it.each(Object.values(texts))('has a text for every FieldError', (t) => {
    expect(Object.keys(t.errors).sort()).toEqual(Object.keys(FIELD_ERRORS).sort());
  });

  it.each(Object.values(texts))('has a text for every connection test outcome', (t) => {
    // 'ok' has its own sentence with the time of the test.
    const failures = Object.keys(OUTCOMES).filter((result) => result !== 'ok');
    expect(Object.keys(t.why).sort()).toEqual(failures.sort());
    expect(t.testOk('now')).toContain('now');
  });

  it('names a use within the last hour without minutes', () => {
    expect(texts.hu.lastUsed(0)).toBe('Használva: az elmúlt órában');
    expect(texts.hu.lastUsed(59)).toBe('Használva: az elmúlt órában');
    expect(texts.hu.lastUsed(60)).toBe('Használva: 1 órája');
    expect(texts.en.lastUsed(59)).toBe('used in the last hour');
    expect(texts.en.lastUsed(2880)).toBe('used 2 days ago');
  });

  it('languageFrom is Hungarian without a cookie and for an unknown value', () => {
    expect(languageFrom(undefined)).toBe('hu');
    expect(languageFrom('')).toBe('hu');
    expect(languageFrom('de')).toBe('hu');
    expect(languageFrom('toString')).toBe('hu');
    expect(languageFrom('hu')).toBe('hu');
    expect(languageFrom('en')).toBe('en');
  });
});
