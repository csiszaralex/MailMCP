import type { MailboxOverrides } from '../config/types.js';
import { MailError } from '../errors.js';
import type { MailboxSelector, SpecialUse } from '../search/query.js';
import type { ImapClient } from './client.js';

const OVERRIDE_KEY: Record<SpecialUse, keyof MailboxOverrides> = {
  '\\All': 'all',
  '\\Drafts': 'drafts',
  '\\Sent': 'sent',
  '\\Trash': 'trash',
  '\\Junk': 'junk',
  '\\Archive': 'archive',
};

export async function resolveMailbox(
  client: ImapClient,
  selector: MailboxSelector,
  overrides: MailboxOverrides,
): Promise<string> {
  switch (selector.kind) {
    case 'inbox':
      return 'INBOX';
    case 'path':
      return selector.path;
    case 'special': {
      const override = overrides[OVERRIDE_KEY[selector.use]];
      if (override !== undefined) return override;
      const match = (await client.list()).find((box) => box.specialUse === selector.use);
      if (match !== undefined) return match.path;
      throw new MailError(
        'mailbox_not_found',
        `No ${selector.use} folder found: the mail server marks no folder of this account as ${selector.use}.`,
      );
    }
  }
}
