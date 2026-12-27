import { describe, expect, it } from 'vitest';
import type { ListResponse } from 'imapflow';
import { ImapFlow } from 'imapflow';
import { normalizePath } from 'imapflow/lib/tools.js';
import { openedPath, resolveMailbox } from '../../src/imap/mailboxes.js';
import type { ImapClient } from '../../src/imap/client.js';
import { MailError } from '../../src/errors.js';

function clientWith(boxes: Partial<ListResponse>[]): ImapClient {
  return {
    list: () => Promise.resolve(boxes as ListResponse[]),
  } as Partial<ImapClient> as ImapClient;
}

describe('resolveMailbox', () => {
  const gmail = clientWith([
    { path: 'INBOX' },
    { path: '[Gmail]/Összes levél', specialUse: '\\All' },
    { path: '[Gmail]/Piszkozatok', specialUse: '\\Drafts' },
  ]);

  it('returns INBOX and explicit paths without listing', async () => {
    expect(await resolveMailbox(gmail, { kind: 'inbox' }, {})).toBe('INBOX');
    expect(await resolveMailbox(gmail, { kind: 'path', path: 'X/Y' }, {})).toBe('X/Y');
  });

  it('finds special-use mailboxes by flag, whatever their localized name', async () => {
    expect(await resolveMailbox(gmail, { kind: 'special', use: '\\All' }, {})).toBe(
      '[Gmail]/Összes levél',
    );
  });

  it('prefers the configured override', async () => {
    expect(await resolveMailbox(gmail, { kind: 'special', use: '\\Junk' }, { junk: 'Spam' })).toBe(
      'Spam',
    );
  });

  it('resolves the archive override and explains a missing archive mailbox', async () => {
    expect(
      await resolveMailbox(gmail, { kind: 'special', use: '\\Archive' }, { archive: 'Old' }),
    ).toBe('Old');
    const result = resolveMailbox(gmail, { kind: 'special', use: '\\Archive' }, {});
    await expect(result).rejects.toMatchObject({ code: 'mailbox_not_found' });
    await expect(result).rejects.toThrow('\\Archive');
  });

  it('names the folder and not accounts.yaml when a special folder is missing', async () => {
    const result = resolveMailbox(gmail, { kind: 'special', use: '\\Junk' }, {});
    await expect(result).rejects.toBeInstanceOf(MailError);
    await expect(result).rejects.toThrow('\\Junk');
    await expect(result).rejects.not.toThrow(/accounts\.yaml|mailboxes\./);
  });
});

describe('openedPath', () => {
  it.each(['', 'INBOX.'])('gives the path imapflow opens, with the prefix %j', (prefix) => {
    const real = new ImapFlow({ host: 'imap.example.org', port: 993, auth: { user: 'a' } });
    real.namespace = { prefix, delimiter: '.' };
    const client = { namespace: { prefix } } as Partial<ImapClient> as ImapClient;
    for (const path of ['inbox', 'INBOX', 'Bank', 'INBOX.Bank', 'inbox.Bank', 'Inboxes']) {
      expect(openedPath(client, path), path).toBe(normalizePath(real, path));
    }
  });

  it('is what a configured folder resolves to', async () => {
    const client = { namespace: { prefix: 'INBOX.' } } as Partial<ImapClient> as ImapClient;
    const trash = await resolveMailbox(
      client,
      { kind: 'special', use: '\\Trash' },
      { trash: 'Trash' },
    );
    expect(trash).toBe('INBOX.Trash');
  });
});
