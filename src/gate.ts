/** Why a waiter left the queue of a Gate without running its task. */
export type GateWaitEnd = 'aborted' | 'timeout';

/** Rejects Gate.run when the caller gave up (the signal aborted) or waited too long. */
export class GateWaitError extends Error {
  constructor(readonly reason: GateWaitEnd) {
    super(reason === 'aborted' ? 'Gave up waiting for the gate.' : 'Waited too long for the gate.');
    this.name = 'GateWaitError';
  }
}

export interface GateRunOptions {
  /** Aborting it before the task starts takes the waiter out of the queue; a running task goes on. */
  signal?: AbortSignal | undefined;
  /** Longest wait in the queue, in ms; after it the waiter leaves and nothing runs. */
  maxWaitMs?: number | undefined;
}

/** Runs at most `limit` tasks at a time; the others wait and start in arrival order. */
export class Gate {
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be at least 1');
  }

  async run<T>(task: () => Promise<T>, options: GateRunOptions = {}): Promise<T> {
    if (options.signal?.aborted === true) throw new GateWaitError('aborted');
    if (this.#running >= this.limit) {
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
