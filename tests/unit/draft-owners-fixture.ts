import type { DraftOwners } from '../../src/mail/draft-owners.js';

/** For tests without a filter: it remembers nothing. */
export const noDraftOwners: DraftOwners = {
  owns: () => false,
  wrote: () => undefined,
  moved: () => undefined,
  gone: () => undefined,
};
