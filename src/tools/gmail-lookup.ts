import { MailError } from '../errors.js';
import type { GmailWebRef } from '../gmail-web.js';
import type { BodyFormat, MailProvider, MessageDetail, ThreadPage } from '../mail/types.js';

// A Gmail link names no account (D51): the Gmail accounts of the endpoint are asked in order,
// and the first that has the conversation or message answers. An account that fails stops the
// call, so a lookup never silently skips one.

export async function gmailThread(
  providers: readonly MailProvider[],
  web: GmailWebRef,
  format: BodyFormat,
): Promise<ThreadPage> {
  for (const provider of providers) {
    let gmailThreadId = web.kind === 'thread' ? web.gmailThreadId : null;
    if (web.kind === 'message') {
      gmailThreadId = (await provider.findGmailMessage(web.gmailMessageId))?.gmailThreadId ?? null;
    }
    if (gmailThreadId === null) continue;
    try {
      return await provider.getThread(
        { kind: 'gmail', account: provider.account.id, gmailThreadId },
        format,
      );
    } catch (err) {
      // This account has no such thread, so the next one is asked; any other failure stops the call.
      if (!(err instanceof MailError && err.code === 'not_found')) throw err;
    }
  }
  throw new MailError('not_found', 'No Gmail account on this endpoint has this conversation.');
}

export async function gmailMessage(
  providers: readonly MailProvider[],
  web: GmailWebRef,
  format: BodyFormat,
): Promise<MessageDetail> {
  if (web.kind === 'thread') {
    throw new MailError(
      'invalid_argument',
      'This Gmail link names a conversation; use get_thread.',
    );
  }
  for (const provider of providers) {
    const hit = await provider.findGmailMessage(web.gmailMessageId);
    if (hit !== null) return provider.getMessage(hit.ref, format);
  }
  throw new MailError('not_found', 'No Gmail account on this endpoint has this message.');
}
