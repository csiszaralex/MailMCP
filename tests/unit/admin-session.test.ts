import { afterEach, describe, expect, it, vi } from 'vitest';
import { inputOf, NEW_ACCOUNT } from '../../src/admin/account-form.js';
import { SIGN_IN_MS, SignInSlot, type SignInTarget } from '../../src/admin/google-sign-in.js';
import { HOLD_MS, PasswordSlot } from '../../src/admin/held-password.js';
import { SESSION_IDLE_MS, SESSION_MAX_MS, SessionStore } from '../../src/admin/session.js';
import { normalizeAccount } from '../../src/config/registry.js';

const START = 1_800_000_000_000;

function setup(): { sessions: SessionStore; setNow: (at: number) => void } {
  let now = START;
  return {
    sessions: new SessionStore(() => now),
    setNow: (at) => {
      now = at;
    },
  };
}

describe('SessionStore', () => {
  it('gives every session its own 32 byte id and its own data', () => {
    const { sessions } = setup();
    const [a, b] = [sessions.create(), sessions.create()];
    expect(a).not.toBe(b);
    expect(Buffer.from(a, 'base64url').length).toBe(32);
    const session = sessions.get(a);
    expect(session).toMatchObject({ flash: null, undo: null });
    expect(session?.held).toBeInstanceOf(PasswordSlot);
    expect(sessions.get(a)).toBe(session);
    expect(sessions.get(b)).not.toBe(session);
  });

  it('knows no other id', () => {
    const { sessions } = setup();
    sessions.create();
    for (const id of [undefined, '', 'x', '__proto__']) expect(sessions.get(id)).toBeUndefined();
  });

  it('forgets a deleted session', () => {
    const { sessions } = setup();
    const id = sessions.create();
    sessions.delete(id);
    expect(sessions.get(id)).toBeUndefined();
  });

  it('ends after 30 idle minutes; a use starts them again', () => {
    const { sessions, setNow } = setup();
    const id = sessions.create();
    setNow(START + SESSION_IDLE_MS - 1);
    expect(sessions.get(id)).toBeDefined();
    setNow(START + 2 * SESSION_IDLE_MS - 2);
    expect(sessions.get(id)).toBeDefined();
    setNow(START + 3 * SESSION_IDLE_MS - 2);
    expect(sessions.get(id)).toBeUndefined();
  });

  it('ends after 12 hours of use', () => {
    const { sessions, setNow } = setup();
    const id = sessions.create();
    for (let at = 0; at < SESSION_MAX_MS; at += SESSION_IDLE_MS / 2) {
      setNow(START + at);
      expect(sessions.get(id)).toBeDefined();
    }
    setNow(START + SESSION_MAX_MS - 1);
    expect(sessions.get(id)).toBeDefined();
    setNow(START + SESSION_MAX_MS);
    expect(sessions.get(id)).toBeUndefined();
  });

  it('removes an expired session from memory at the next call for any other', () => {
    const { sessions, setNow } = setup();
    const [first, second] = [sessions.create(), sessions.create()];
    setNow(START + SESSION_IDLE_MS);
    sessions.get('another');
    // With the clock back, a session that was only hidden would be there again.
    setNow(START);
    expect(sessions.get(first)).toBeUndefined();
    expect(sessions.get(second)).toBeUndefined();
  });
});

describe('PasswordSlot', () => {
  const held = {
    accountKey: 'a',
    connection: 'c',
    password: 'typed password',
    outcome: null,
    testedAt: null,
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives the password only for its id, account and connection', () => {
    const slot = new PasswordSlot(() => START);
    for (const [other, accountKey, connection] of [
      ['x', 'a', 'c'],
      ['', 'b', 'c'],
      ['', null, 'c'],
      ['', 'a', 'd'],
    ] as const) {
      const { id } = slot.hold(held);
      expect(slot.find(other || id, accountKey, connection)).toBeUndefined();
      // Only another form's id leaves it: the form it was held for can never use it any more.
      expect(slot.find(id, 'a', 'c')?.password).toBe(other === '' ? undefined : 'typed password');
    }
  });

  it('holds one at a time, for 5 minutes by the clock and by its own timer', () => {
    vi.useFakeTimers();
    let now = START;
    const slot = new PasswordSlot(() => now);
    const first = slot.hold(held);
    const second = slot.hold({ ...held, password: 'another password' });
    expect(slot.find(first.id, 'a', 'c')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);

    now = START + HOLD_MS - 1;
    expect(slot.find(second.id, 'a', 'c')?.password).toBe('another password');
    now = START + HOLD_MS;
    expect(slot.find(second.id, 'a', 'c')).toBeUndefined();

    // With the clock back, one that was only out of date would be there again.
    now = START;
    const third = slot.hold(held);
    expect(slot.find(third.id, 'a', 'c')).toBeDefined();
    vi.advanceTimersByTime(HOLD_MS);
    expect(slot.find(third.id, 'a', 'c')).toBeUndefined();
  });

  it('forgets when the session ends, signed out or expired', () => {
    vi.useFakeTimers();
    const { sessions, setNow } = setup();
    const [out, late] = [sessions.create(), sessions.create()].map((id) => {
      const slot = sessions.get(id)?.held;
      if (slot === undefined) throw new Error('no session');
      return { id, slot, held: slot.hold(held) };
    });
    if (out === undefined || late === undefined) throw new Error('no session');
    sessions.delete(out.id);
    expect(out.slot.find(out.held.id, 'a', 'c')).toBeUndefined();
    expect(late.slot.find(late.held.id, 'a', 'c')).toBeDefined();
    setNow(START + SESSION_IDLE_MS);
    sessions.get('another');
    expect(vi.getTimerCount()).toBe(0);
    setNow(START);
    expect(late.slot.find(late.held.id, 'a', 'c')).toBeUndefined();
  });
});

describe('SignInSlot', () => {
  const target: SignInTarget = {
    accountKey: null,
    values: NEW_ACCOUNT,
    account: normalizeAccount(inputOf(NEW_ACCOUNT, undefined).input),
    revision: undefined,
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('forgets a sign-in after 10 minutes, by the clock and by its own timer', () => {
    vi.useFakeTimers();
    let now = START;
    const slot = new SignInSlot(() => now);
    slot.begin(target);
    const { state } = slot.begin(target);
    expect(vi.getTimerCount()).toBe(1);
    now = START + SIGN_IN_MS - 1;
    expect(slot.take(state)?.codeVerifier).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);

    now = START;
    const late = slot.begin(target);
    now = START + SIGN_IN_MS;
    expect(slot.take(late.state)).toBeUndefined();

    now = START;
    const left = slot.begin(target);
    vi.advanceTimersByTime(SIGN_IN_MS);
    expect(slot.take(left.state)).toBeUndefined();
  });

  it('forgets when the session ends', () => {
    vi.useFakeTimers();
    const { sessions } = setup();
    const id = sessions.create();
    const slot = sessions.get(id)?.signIn;
    const { state } = slot?.begin(target) ?? { state: '' };
    sessions.delete(id);
    expect(vi.getTimerCount()).toBe(0);
    expect(slot?.take(state)).toBeUndefined();
  });
});
