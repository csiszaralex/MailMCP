import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { CredentialChecker } from '../../src/auth/credentials.js';
import { totpAt } from '../../src/auth/totp.js';
import { credentialsFor, PASSWORD, TOTP_SECRET } from './auth-fixture.js';
import { openTestStore } from './store-fixture.js';

/** 15 seconds into a 30 second TOTP step. */
const NOW = 1_800_000_015_000;
const CODE = totpAt(TOTP_SECRET, Math.floor(NOW / 30_000));
const IP = '203.0.113.7';
const RIGHT = { ip: IP, password: PASSWORD, totp: CODE };

const open: DatabaseSync[] = [];

afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function setup(): { publicSide: CredentialChecker; admin: CredentialChecker } {
  const { db, store } = openTestStore();
  open.push(db);
  return {
    publicSide: credentialsFor(store, () => NOW, 'public'),
    admin: credentialsFor(store, () => NOW, 'admin'),
  };
}

describe('CredentialChecker', () => {
  it('accepts the right password and code, and the code once on either surface', () => {
    const { publicSide, admin } = setup();
    expect(admin.check(RIGHT)).toEqual({ kind: 'ok' });
    expect(admin.check(RIGHT)).toEqual({ kind: 'failed' });
    expect(publicSide.check(RIGHT)).toEqual({ kind: 'failed' });
  });

  it('does not use up the code when the password is wrong', () => {
    const { admin } = setup();
    expect(admin.check({ ...RIGHT, password: 'wrong' })).toEqual({ kind: 'failed' });
    expect(admin.check(RIGHT)).toEqual({ kind: 'ok' });
  });

  it.each(['', '12345', 'abcdef'])('refuses the code %j', (totp) => {
    expect(setup().admin.check({ ...RIGHT, totp })).toEqual({ kind: 'failed' });
  });

  it('blocks after five failures and then does not look at the right credentials', () => {
    const { publicSide, admin } = setup();
    for (let i = 0; i < 5; i += 1) admin.check({ ...RIGHT, password: 'wrong' });
    const blocked = { kind: 'blocked', retryAfterSeconds: 900 };
    expect(admin.check(RIGHT)).toEqual(blocked);
    expect(publicSide.check(RIGHT)).toEqual(blocked);
    // The blocked tries did not use up the code.
    expect(admin.check({ ...RIGHT, ip: '198.51.100.1' })).toEqual({ kind: 'ok' });
  });

  it('a success clears the failures of the ip', () => {
    const { admin } = setup();
    for (let i = 0; i < 4; i += 1) admin.check({ ...RIGHT, password: 'wrong' });
    expect(admin.check(RIGHT)).toEqual({ kind: 'ok' });
    expect(admin.check({ ...RIGHT, password: 'wrong' })).toEqual({ kind: 'failed' });
    expect(admin.check({ ...RIGHT, password: 'wrong' })).toEqual({ kind: 'failed' });
  });
});
