/** Why a call of Gate.run did not run its task: it gave up, waited too long, or found the queue full. */
export type GateWaitEnd = 'aborted' | 'timeout' | 'full';

/** Rejects Gate.run when the caller gave up (the signal aborted), waited too long or found no room to wait. */
const GATE_WAIT_MESSAGES: Readonly<Record<GateWaitEnd, string>> = {
  aborted: 'Gave up waiting for the gate.',
  timeout: 'Waited too long for the gate.',
  full: 'The queue of the gate is full.',
};

export class GateWaitError extends Error {
  constructor(readonly reason: GateWaitEnd) {
    super(GATE_WAIT_MESSAGES[reason]);
    this.name = 'GateWaitError';
  }
}

export interface GateRunOptions {
  /** Aborting it before the task starts takes the waiter out of the queue; a running task goes on. */
  signal?: AbortSignal | undefined;
  /** Longest wait in the queue, in ms; after it the waiter leaves and nothing runs. */
  maxWaitMs?: number | undefined;
}

/**
 * Runs at most `limit` tasks at a time; up to `maxWaiting` others wait and start in arrival order,
 * and a call beyond them is rejected at once ('full').
 */
export class Gate {
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(
    private readonly limit: number,
    private readonly maxWaiting = Infinity,
  ) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be at least 1');
    if (!(maxWaiting >= 0)) throw new RangeError('maxWaiting must not be negative');
  }

  async run<T>(task: () => Promise<T>, options: GateRunOptions = {}): Promise<T> {
    if (options.signal?.aborted === true) throw new GateWaitError('aborted');
    if (this.#running >= this.limit) {
      if (this.#waiting.length >= this.maxWaiting) throw new GateWaitError('full');
      await this.#wait(options);
    } else {
      this.#running += 1;
    }
    try {
      return await task();
    } finally {
      // The slot passes straight to the next waiter, so #running only drops when none waits.
      const next = this.#waiting.shift();
      if (next === undefined) this.#running -= 1;
      else next();
    }
  }

  /** Queues the caller until a slot is handed to it, or until it leaves (abort, timeout). */
  #wait({ signal, maxWaitMs }: GateRunOptions): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const start = (): void => {
        settle();
        resolve();
      };
      // A waiter that leaves never held the slot, so only the queue changes.
      const leave = (reason: GateWaitEnd): void => {
        const index = this.#waiting.indexOf(start);
        if (index !== -1) this.#waiting.splice(index, 1);
        settle();
        reject(new GateWaitError(reason));
      };
      const onAbort = (): void => {
        leave('aborted');
      };
      this.#waiting.push(start);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (maxWaitMs !== undefined) {
        timer = setTimeout(() => {
          leave('timeout');
        }, maxWaitMs);
      }
    });
  }
}
