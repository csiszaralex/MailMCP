import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigStore } from '../../src/store/config-store.js';
import { OwnDrafts } from '../../src/store/own-drafts.js';
import { accountRow } from './config-row-fixture.js';
import { openCurrent } from './store-fixture.js';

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
    expect(drafts.ownerOf('a', 'd1')).toBeNull();
    drafts.setOwner('a', 'd1', 'mcp');
    expect(drafts.ownerOf('a', 'd1')).toBe('mcp');
    drafts.setOwner('a', 'd1', 'key-office');
    expect(drafts.ownerOf('a', 'd1')).toBe('key-office');
    expect(drafts.hasAny('a', 'mcp')).toBe(false);
    expect(drafts.hasAny('a', 'key-office')).toBe(true);
  });

  it('keeps the same id of two accounts apart', () => {
    drafts.setOwner('a', 'd1', 'mcp');
    expect(drafts.ownerOf('b', 'd1')).toBeNull();
    expect(drafts.hasAny('b', 'mcp')).toBe(false);
    drafts.setOwner('b', 'd1', 'key-office');
    drafts.move('b', 'd1', 'd2');
    drafts.remove('b', 'd1');
    expect(drafts.ownerOf('a', 'd1')).toBe('mcp');
    drafts.remove('a', 'd1');
    expect(drafts.ownerOf('a', 'd1')).toBeNull();
    expect(drafts.ownerOf('b', 'd2')).toBe('key-office');
  });

  it('follows a moved draft, and a draft without an owner gets none', () => {
    drafts.setOwner('a', 'd1', 'mcp');
    drafts.setOwner('a', 'd2', 'key-old');
    drafts.move('a', 'd1', 'd2');
    expect(drafts.ownerOf('a', 'd1')).toBeNull();
    expect(drafts.ownerOf('a', 'd2')).toBe('mcp');
    drafts.move('a', 'd2', 'd2');
    expect(drafts.ownerOf('a', 'd2')).toBe('mcp');
    drafts.move('a', 'unknown', 'd3');
    expect(drafts.ownerOf('a', 'd3')).toBeNull();
  });

  it('forgets what was written before a time; a move is no writing', () => {
    drafts.setOwner('a', 'old', 'mcp');
    drafts.setOwner('a', 'rewritten', 'mcp');
    now = 200;
    drafts.setOwner('a', 'rewritten', 'mcp');
    drafts.move('a', 'old', 'moved');
    drafts.prune(100);
    expect(drafts.ownerOf('a', 'moved')).toBe('mcp');
    drafts.prune(101);
    expect(drafts.ownerOf('a', 'moved')).toBeNull();
    expect(drafts.ownerOf('a', 'rewritten')).toBe('mcp');
  });

  it('forgets every draft of an endpoint', () => {
    drafts.setOwner('a', 'd1', 'key-office');
    drafts.setOwner('b', 'd1', 'key-office');
    drafts.setOwner('a', 'd2', 'mcp');
    drafts.removeEndpoint('key-office');
    expect([drafts.hasAny('a', 'key-office'), drafts.hasAny('b', 'key-office')]).toEqual([
      false,
      false,
    ]);
    expect(drafts.ownerOf('a', 'd2')).toBe('mcp');
  });

  it('keeps nothing of a deleted account, not even what a running request writes later', () => {
    drafts.setOwner('a', 'd1', 'mcp');
    new ConfigStore(db).deleteAccount('a');
    expect(drafts.ownerOf('a', 'd1')).toBeNull();
    drafts.setOwner('a', 'd2', 'mcp');
    expect(drafts.ownerOf('a', 'd2')).toBeNull();
  });
});
