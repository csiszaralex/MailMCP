import { afterEach, describe, expect, it, vi } from 'vitest';
import { Gate, GateWaitError } from '../../src/gate.js';

/** A task that records its start and runs until finish() is called. */
function pending(log: string[], name: string): { task: () => Promise<string>; finish: () => void } {
  let finish = (): void => undefined;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    task: async () => {
      log.push(`start ${name}`);
      await done;
      log.push(`end ${name}`);
      return name;
    },
    finish: () => {
      finish();
    },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('Gate', () => {
  it('runs one task at a time with limit 1, in arrival order', async () => {
    const gate = new Gate(1);
    const log: string[] = [];
    const a = pending(log, 'a');
    const b = pending(log, 'b');
    const c = pending(log, 'c');
    const results = [gate.run(a.task), gate.run(b.task), gate.run(c.task)];
    await tick();
    expect(log).toEqual(['start a']);
    a.finish();
    await tick();
    expect(log).toEqual(['start a', 'end a', 'start b']);
    b.finish();
    c.finish();
    expect(await Promise.all(results)).toEqual(['a', 'b', 'c']);
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('passes the slot on when a task fails', async () => {
    const gate = new Gate(1);
    const failing = gate.run(() => Promise.reject(new Error('boom')));
    const next = gate.run(() => Promise.resolve('next'));
    await expect(failing).rejects.toThrow('boom');
    expect(await next).toBe('next');
  });

  it('runs up to the limit at once', async () => {
    const gate = new Gate(2);
    const log: string[] = [];
    const a = pending(log, 'a');
    const b = pending(log, 'b');
    const c = pending(log, 'c');
    const results = [gate.run(a.task), gate.run(b.task), gate.run(c.task)];
    await tick();
    expect(log).toEqual(['start a', 'start b']);
    b.finish();
    await tick();
    expect(log).toEqual(['start a', 'start b', 'end b', 'start c']);
    a.finish();
    c.finish();
    await Promise.all(results);
  });

  it('is free again after the queue drains', async () => {
    const gate = new Gate(1);
    await gate.run(() => Promise.resolve(1));
    const log: string[] = [];
    const a = pending(log, 'a');
    const running = gate.run(a.task);
    await tick();
    expect(log).toEqual(['start a']);
    a.finish();
    await running;
  });

  it('rejects a call beyond maxWaiting at once, without running or queueing it', async () => {
    const gate = new Gate(1, 1);
    const log: string[] = [];
    const a = pending(log, 'a');
    const b = pending(log, 'b');
    const first = gate.run(a.task);
    const second = gate.run(b.task);
    let ran = false;
    await expect(
      gate.run(() => {
        ran = true;
        return Promise.resolve();
      }),
    ).rejects.toMatchObject({ reason: 'full' });
    a.finish();
    await tick();
    expect(log).toEqual(['start a', 'end a', 'start b']);
    // b holds the slot and nobody waits, so one call may queue again.
    const c = pending(log, 'c');
    const third = gate.run(c.task);
    b.finish();
    await tick();
    c.finish();
    expect(await Promise.all([first, second, third])).toEqual(['a', 'b', 'c']);
    expect(ran).toBe(false);
  });

  it('counts only waiters toward maxWaiting, not running tasks', async () => {
    const gate = new Gate(2, 0);
    const log: string[] = [];
    const a = pending(log, 'a');
    const b = pending(log, 'b');
    const running = [gate.run(a.task), gate.run(b.task)];
    await tick();
    expect(log).toEqual(['start a', 'start b']);
    await expect(gate.run(() => Promise.resolve('c'))).rejects.toMatchObject({ reason: 'full' });
    a.finish();
    b.finish();
    expect(await Promise.all(running)).toEqual(['a', 'b']);
  });

  it('refuses a limit below 1 and a negative maxWaiting', () => {
    expect(() => new Gate(0)).toThrow(RangeError);
    expect(() => new Gate(1, -1)).toThrow(RangeError);
  });
});

describe('Gate waiters that leave', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects an already aborted call without running or queueing it', async () => {
    const gate = new Gate(1);
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    const call = gate.run(
      () => {
        ran = true;
        return Promise.resolve();
      },
      { signal: controller.signal },
    );
    await expect(call).rejects.toEqual(new GateWaitError('aborted'));
    expect(ran).toBe(false);
    // The slot is still free.
    expect(await gate.run(() => Promise.resolve('free'))).toBe('free');
  });

  it('takes an aborted waiter out of the queue without running it', async () => {
    const gate = new Gate(1);
    const log: string[] = [];
    const a = pending(log, 'a');
    const controller = new AbortController();
    const first = gate.run(a.task);
    const waiting = gate.run(
      () => {
        log.push('start b');
        return Promise.resolve('b');
      },
      { signal: controller.signal },
    );
    await tick();
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ reason: 'aborted' });
    a.finish();
    await first;
    expect(log).toEqual(['start a', 'end a']);
  });

  it('lets a waiter leave after the maximum wait, and nothing runs', async () => {
    vi.useFakeTimers();
    const gate = new Gate(1);
    const log: string[] = [];
    const a = pending(log, 'a');
    const first = gate.run(a.task);
    let ran = false;
    const waiting = gate.run(
      () => {
        ran = true;
        return Promise.resolve();
      },
      { maxWaitMs: 1000 },
    );
    const outcome = expect(waiting).rejects.toMatchObject({ reason: 'timeout' });
    await vi.advanceTimersByTimeAsync(999);
    expect(log).toEqual(['start a']);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    a.finish();
    await first;
    expect(ran).toBe(false);
  });

  it('does not interrupt a task that already started', async () => {
    vi.useFakeTimers();
    const gate = new Gate(1);
    const log: string[] = [];
    const a = pending(log, 'a');
    const controller = new AbortController();
    const running = gate.run(a.task, { signal: controller.signal, maxWaitMs: 10 });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    a.finish();
    expect(await running).toBe('a');
    expect(log).toEqual(['start a', 'end a']);
  });

  it('hands the slot past removed waiters, in arrival order', async () => {
    vi.useFakeTimers();
    const gate = new Gate(1);
    const log: string[] = [];
    const a = pending(log, 'a');
    const c = pending(log, 'c');
    const e = pending(log, 'e');
    const aborted = new AbortController();
    const results = [
      gate.run(a.task),
      gate.run(() => Promise.resolve('b'), { signal: aborted.signal }),
      gate.run(c.task),
      gate.run(() => Promise.resolve('d'), { maxWaitMs: 50 }),
      gate.run(e.task),
    ];
    const [, b, , d] = results;
    const left = Promise.all([
      expect(b).rejects.toMatchObject({ reason: 'aborted' }),
      expect(d).rejects.toMatchObject({ reason: 'timeout' }),
    ]);
    aborted.abort();
    await vi.advanceTimersByTimeAsync(50);
    await left;
    expect(log).toEqual(['start a']);
    a.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['start a', 'end a', 'start c']);
    c.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['start a', 'end a', 'start c', 'end c', 'start e']);
    e.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.at(-1)).toBe('end e');
    // Every slot came back: a new task starts at once.
    expect(await gate.run(() => Promise.resolve('next'))).toBe('next');
  });
});
