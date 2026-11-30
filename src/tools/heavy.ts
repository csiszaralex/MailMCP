import { MailError } from '../errors.js';
import { Gate, GateWaitError } from '../gate.js';

/** Longest time a memory-heavy call waits for the slot before it answers busy (D50). */
export const HEAVY_WAIT_LIMIT_MS = 60_000;

export const BUSY_MESSAGE = 'Another large mail operation is running; try again in a minute.';

/**
 * One memory-heavy call at a time in the whole process, across accounts and sessions (D50): one
 * can add up to about 170 MiB to the process (measured), and two on different accounts stack.
 * Module-level because buildMcpServer runs per request. The slot covers the mail work and the
 * tool's own copies of the result, not the SDK's serialization of the answer after it, nor the
 * parsing of the request's arguments before it.
 */
const heavyGate = new Gate(1);

/**
 * Runs a memory-heavy task through the shared slot. `signal` is the request's
 * (ServerContext.mcpReq.signal): a client that cancels while waiting leaves the queue
 * (`cancelled`), and a wait over HEAVY_WAIT_LIMIT_MS answers `busy`. A started task is never cut.
 */
export async function runHeavy<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  try {
    return await heavyGate.run(task, { signal, maxWaitMs: HEAVY_WAIT_LIMIT_MS });
  } catch (err) {
    if (!(err instanceof GateWaitError)) throw err;
    if (err.reason === 'timeout') throw new MailError('busy', BUSY_MESSAGE);
    // The client no longer waits for an answer; the code only tells the log what happened.
    throw new MailError('cancelled', 'The call was cancelled before it started.');
  }
}

/** runHeavy when `heavy`, else the task right away: one tool whose cost depends on its arguments. */
export function runHeavyIf<T>(
  heavy: boolean,
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  return heavy ? runHeavy(signal, task) : task();
}
