import { describe, expect, it } from 'vitest';
import { Gate } from '../../src/gate.js';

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

  it('refuses a limit below 1', () => {
    expect(() => new Gate(0)).toThrow(RangeError);
  });
});
