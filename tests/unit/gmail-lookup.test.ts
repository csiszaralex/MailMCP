import { describe, expect, it } from 'vitest';
import { MailError } from '../../src/errors.js';
import type { MessageRef, ThreadRef } from '../../src/ids.js';
import type { MailProvider, MessageDetail, ThreadPage } from '../../src/mail/types.js';
import { gmailMessage, gmailThread } from '../../src/tools/gmail-lookup.js';
import { accountNamed } from './account-fixture.js';

const THREAD = '1790000000000000001';
const MESSAGE = '1790000000000000002';

interface Holdings {
  threads?: string[];
  messages?: Record<string, string>;
  fails?: boolean;
  /** The account's filter hides whatever it is asked for. */
  hides?: boolean;
}

const HIDDEN = new MailError('hidden_by_filter', 'Hidden.');

/** A Gmail provider that has the given threads, and messages (X-GM-MSGID → X-GM-THRID). */
function gmail(id: string, holdings: Holdings, calls: string[]): MailProvider {
  const page = (ref: ThreadRef): ThreadPage => ({
    messages: [{ account: id, subject: JSON.stringify(ref) } as MessageDetail],
    olderOmitted: 0,
    hiddenByFilter: 0,
  });
  return {
    account: accountNamed(id, {
      key: `key-${id}`,
      address: `${id}@example.com`,
      provider: 'gmail',
    }),
    getThread: (ref: ThreadRef) => {
      calls.push(`${id} getThread`);
      if (holdings.fails === true) return Promise.reject(new Error('connection lost'));
      if (holdings.hides === true) return Promise.reject(HIDDEN);
      const has = ref.kind === 'gmail' && (holdings.threads ?? []).includes(ref.gmailThreadId);
      return has
        ? Promise.resolve(page(ref))
        : Promise.reject(new MailError('not_found', 'No messages of this thread were found.'));
    },
    findGmailMessage: (gmailMessageId: string) => {
      calls.push(`${id} findGmailMessage`);
      if (holdings.fails === true) return Promise.reject(new Error('connection lost'));
      if (holdings.hides === true) return Promise.reject(HIDDEN);
      const thread = holdings.messages?.[gmailMessageId];
      const ref: MessageRef = { account: `key-${id}`, mailbox: 'All', uidValidity: '5', uid: 9 };
      return Promise.resolve(thread === undefined ? null : { ref, gmailThreadId: thread });
    },
    getMessage: (ref: MessageRef) => {
      calls.push(`${id} getMessage ${ref.mailbox}/${String(ref.uid)}`);
      return Promise.resolve({ account: id } as MessageDetail);
    },
  } as Partial<MailProvider> as MailProvider;
}

describe('gmailThread', () => {
  it('asks the accounts in order and answers from the first that has the thread', async () => {
    const calls: string[] = [];
    const providers = [
      gmail('personal', {}, calls),
      gmail('studio', { threads: [THREAD] }, calls),
      gmail('later', { threads: [THREAD] }, calls),
    ];
    const page = await gmailThread(providers, { kind: 'thread', gmailThreadId: THREAD }, 'plain');
    expect(page.messages[0]).toMatchObject({
      account: 'studio',
      subject: JSON.stringify({ kind: 'gmail', account: 'key-studio', gmailThreadId: THREAD }),
    });
    expect(calls).toEqual(['personal getThread', 'studio getThread']);
  });

  it("opens a message link's thread", async () => {
    const calls: string[] = [];
    const providers = [
      gmail('personal', {}, calls),
      gmail('studio', { messages: { [MESSAGE]: THREAD }, threads: [THREAD] }, calls),
    ];
    const page = await gmailThread(
      providers,
      { kind: 'message', gmailMessageId: MESSAGE },
      'metadata',
    );
    expect(page.messages[0]?.account).toBe('studio');
    expect(calls).toEqual([
      'personal findGmailMessage',
      'studio findGmailMessage',
      'studio getThread',
    ]);
  });

  it('answers not_found naming the accounts it asked, as a link may come from another one', async () => {
    const providers = [gmail('personal', {}, []), gmail('studio', {}, [])];
    await expect(
      gmailThread(providers, { kind: 'thread', gmailThreadId: THREAD }, 'plain'),
    ).rejects.toMatchObject({
      code: 'not_found',
      message:
        'None of the Gmail accounts on this endpoint has this conversation: personal (personal@example.com), studio (studio@example.com). The link may come from an account that is not connected here.',
    });
    await expect(
      gmailThread([], { kind: 'thread', gmailThreadId: THREAD }, 'plain'),
    ).rejects.toMatchObject({
      code: 'not_found',
      message: 'This endpoint has no Gmail account to look up the conversation in.',
    });
  });

  it('names only the account the call chose, not every account of the endpoint', async () => {
    await expect(
      gmailThread(
        [gmail('personal', {}, [])],
        { kind: 'thread', gmailThreadId: THREAD },
        'plain',
        true,
      ),
    ).rejects.toMatchObject({
      code: 'not_found',
      message:
        'Account personal (personal@example.com) does not have this conversation. The link may come from another account.',
    });
  });

  it('stops at an account that fails rather than skipping it', async () => {
    const calls: string[] = [];
    const providers = [
      gmail('personal', { fails: true }, calls),
      gmail('studio', { threads: [THREAD] }, calls),
    ];
    await expect(
      gmailThread(providers, { kind: 'thread', gmailThreadId: THREAD }, 'plain'),
    ).rejects.toThrow('connection lost');
    expect(calls).toEqual(['personal getThread']);
  });
});

describe('gmailMessage', () => {
  it('reads the message from the first account that has it', async () => {
    const calls: string[] = [];
    const providers = [
      gmail('personal', {}, calls),
      gmail('studio', { messages: { [MESSAGE]: THREAD } }, calls),
    ];
    const detail = await gmailMessage(
      providers,
      { kind: 'message', gmailMessageId: MESSAGE },
      'plain',
    );
    expect(detail.account).toBe('studio');
    expect(calls).toEqual([
      'personal findGmailMessage',
      'studio findGmailMessage',
      'studio getMessage All/9',
    ]);
  });

  it('sends a conversation link to get_thread', async () => {
    const calls: string[] = [];
    await expect(
      gmailMessage(
        [gmail('personal', { threads: [THREAD] }, calls)],
        { kind: 'thread', gmailThreadId: THREAD },
        'plain',
      ),
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(calls).toEqual([]);
  });

  it('answers not_found when no account has it', async () => {
    await expect(
      gmailMessage(
        [gmail('personal', {}, [])],
        { kind: 'message', gmailMessageId: MESSAGE },
        'plain',
      ),
    ).rejects.toMatchObject({
      code: 'not_found',
      message: expect.stringContaining(
        'has this message: personal (personal@example.com)',
      ) as string,
    });
  });
});

describe('a Gmail link and the filter (D99)', () => {
  const THREAD_REF = { kind: 'thread', gmailThreadId: THREAD } as const;
  const MESSAGE_REF = { kind: 'message', gmailMessageId: MESSAGE } as const;
  const hiding = gmail('hiding', { hides: true }, []);
  const empty = gmail('empty', {}, []);

  it('takes the visible hit of another account', async () => {
    const has = gmail('studio', { messages: { [MESSAGE]: THREAD }, threads: [THREAD] }, []);
    for (const web of [THREAD_REF, MESSAGE_REF]) {
      const page = await gmailThread([hiding, has], web, 'plain');
      expect(page.messages[0]?.account).toBe('studio');
    }
    expect((await gmailMessage([hiding, has], MESSAGE_REF, 'plain')).account).toBe('studio');
  });

  it('says it is hidden when no account shows it and one hides it', async () => {
    for (const providers of [
      [hiding, empty],
      [empty, hiding],
    ]) {
      await expect(gmailThread(providers, THREAD_REF, 'plain')).rejects.toBe(HIDDEN);
      await expect(gmailMessage(providers, MESSAGE_REF, 'plain')).rejects.toBe(HIDDEN);
    }
  });

  it('still stops at an account that fails', async () => {
    const failing = gmail('failing', { fails: true }, []);
    await expect(gmailThread([hiding, failing], THREAD_REF, 'plain')).rejects.toThrow(
      'connection lost',
    );
  });
});
