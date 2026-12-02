import { runHeavy } from '../../src/tools/heavy.js';

/** Lets the in-memory transport and queued promise callbacks run. */
export async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Takes the process-wide slot of memory-heavy calls (runHeavy, D50) and keeps it until the
 * returned function is called; that function resolves once the slot has been handed on.
 */
export async function holdHeavySlot(): Promise<() => Promise<void>> {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = (): void => undefined;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const done = runHeavy(new AbortController().signal, () => {
    started();
    return held;
  });
  await running;
  return async () => {
    release();
    await done;
  };
}

/**
 * Starts `call` while the slot is held, and reports whether it reached the mail layer
 * (`reached()`) before the slot came free. The slot is released even when `call` throws, so a
 * failing test cannot leave it taken for the tests after it.
 */
export async function callWhileHeld<T>(
  call: () => Promise<T>,
  reached: () => boolean,
): Promise<{ reachedWhileHeld: boolean; result: T }> {
  const release = await holdHeavySlot();
  let pending: Promise<T>;
  let reachedWhileHeld: boolean;
  try {
    pending = call();
    await settle();
    reachedWhileHeld = reached();
  } finally {
    await release();
  }
  return { reachedWhileHeld, result: await pending };
}
