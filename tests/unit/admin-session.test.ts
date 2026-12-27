import { describe, expect, it } from 'vitest';
import { SESSION_IDLE_MS, SESSION_MAX_MS, SessionStore } from '../../src/admin/session.js';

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
    expect(session).toEqual({ flash: null, undo: null, held: null });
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
