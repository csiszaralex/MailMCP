import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigStore } from '../../src/store/config-store.js';
import { OwnDrafts, type DraftIdentity } from '../../src/store/own-drafts.js';
import { accountRow } from './config-row-fixture.js';
import { openCurrent } from './store-fixture.js';

const draft = (key: string, messageId: string | null = '<d@example.com>'): DraftIdentity => ({
  key,
  messageId,
});

let db: DatabaseSync;
let now: number;
let drafts: OwnDrafts;

beforeEach(() => {
  db = openCurrent();
  const store = new ConfigStore(db);
  store.insertAccount(accountRow('a'));
  store.insertAccount(accountRow('b'));
  now = 100;
  drafts = new OwnDrafts(db, () => now);
});

afterEach(() => {
  db.close();
});

describe('OwnDrafts', () => {
  it('belongs to the endpoint that wrote it last', () => {
    expect(drafts.ownerOf('a', draft('d1'))).toBeNull();
    drafts.setOwner('a', draft('d1'), 'mcp');
    expect(drafts.ownerOf('a', draft('d1'))).toBe('mcp');
    drafts.setOwner('a', draft('d1'), 'key-office');
    expect(drafts.ownerOf('a', draft('d1'))).toBe('key-office');
    expect(drafts.hasAny('a', 'mcp')).toBe(false);
    expect(drafts.hasAny('a', 'key-office')).toBe(true);
  });

  it('keeps the same id of two accounts apart', () => {
    drafts.setOwner('a', draft('d1'), 'mcp');
    expect(drafts.ownerOf('b', draft('d1'))).toBeNull();
    expect(drafts.hasAny('b', 'mcp')).toBe(false);
    drafts.setOwner('b', draft('d1'), 'key-office');
    drafts.move('b', 'd1', 'd2');
    drafts.remove('b', 'd1');
    expect(drafts.ownerOf('a', draft('d1'))).toBe('mcp');
    drafts.remove('a', 'd1');
    expect(drafts.ownerOf('a', draft('d1'))).toBeNull();
    expect(drafts.ownerOf('b', draft('d2'))).toBe('key-office');
  });

  it('follows a moved draft, and a draft without an owner gets none', () => {
    drafts.setOwner('a', draft('d1'), 'mcp');
    drafts.setOwner('a', draft('d2'), 'key-old');
    drafts.move('a', 'd1', 'd2');
    expect(drafts.ownerOf('a', draft('d1'))).toBeNull();
    expect(drafts.ownerOf('a', draft('d2'))).toBe('mcp');
    drafts.move('a', 'd2', 'd2');
    expect(drafts.ownerOf('a', draft('d2'))).toBe('mcp');
    drafts.move('a', 'unknown', 'd3');
    expect(drafts.ownerOf('a', draft('d3'))).toBeNull();
  });

  it('belongs to nobody when another message is in its place', () => {
    drafts.setOwner('a', draft('d1', '<one@example.com>'), 'mcp');
    drafts.move('a', 'd1', 'd2');
    expect(drafts.ownerOf('a', draft('d2', '<one@example.com>'))).toBe('mcp');
    expect(drafts.ownerOf('a', draft('d2', '<two@example.com>'))).toBeNull();
    expect(drafts.ownerOf('a', draft('d2', null))).toBeNull();
    drafts.setOwner('a', draft('d2', null), 'mcp');
    expect(drafts.ownerOf('a', draft('d2', null))).toBe('mcp');
    expect(drafts.ownerOf('a', draft('d2', '<one@example.com>'))).toBeNull();
  });

  it('forgets what was written before a time; a move is no writing', () => {
    drafts.setOwner('a', draft('old'), 'mcp');
    drafts.setOwner('a', draft('rewritten'), 'mcp');
    now = 200;
    drafts.setOwner('a', draft('rewritten'), 'mcp');
    drafts.move('a', 'old', 'moved');
    drafts.prune(100);
    expect(drafts.ownerOf('a', draft('moved'))).toBe('mcp');
    drafts.prune(101);
    expect(drafts.ownerOf('a', draft('moved'))).toBeNull();
    expect(drafts.ownerOf('a', draft('rewritten'))).toBe('mcp');
  });

  it('forgets every draft of an endpoint', () => {
    drafts.setOwner('a', draft('d1'), 'key-office');
    drafts.setOwner('b', draft('d1'), 'key-office');
    drafts.setOwner('a', draft('d2'), 'mcp');
    drafts.removeEndpoint('key-office');
    expect([drafts.hasAny('a', 'key-office'), drafts.hasAny('b', 'key-office')]).toEqual([
      false,
      false,
    ]);
    expect(drafts.ownerOf('a', draft('d2'))).toBe('mcp');
  });

  it('keeps nothing of a deleted account, not even what a running request writes later', () => {
    drafts.setOwner('a', draft('d1'), 'mcp');
    new ConfigStore(db).deleteAccount('a');
    expect(drafts.ownerOf('a', draft('d1'))).toBeNull();
    drafts.setOwner('a', draft('d2'), 'mcp');
    expect(drafts.ownerOf('a', draft('d2'))).toBeNull();
  });
});
