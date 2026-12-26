import { MailError } from '../errors.js';
import type { GmailWebRef } from '../gmail-web.js';
import type { BodyFormat, MailProvider, MessageDetail, ThreadPage } from '../mail/types.js';

// A Gmail link names no account (D51): the Gmail accounts of the endpoint are asked in order,
// and the first that has the conversation or message answers. An account that fails stops the
// call, so a lookup never silently skips one. If the call itself gives an account, that one is
// the only provider and `chosen` is true, which changes nothing but the not_found text.

/**
 * not_found for a link no searched account has. It names the accounts asked: the link may come
 * from an account that is not connected here, and only the user can tell.
 */
function notInAnyAccount(
  providers: readonly MailProvider[],
  what: string,
  chosen: boolean,
): MailError {
  if (providers.length === 0) {
    return new MailError(
      'not_found',
      `This endpoint has no Gmail account to look up the ${what} in.`,
    );
  }
  const asked = providers.map((p) => `${p.account.id} (${p.account.address})`).join(', ');
  if (chosen) {
    return new MailError(
      'not_found',
      `Account ${asked} does not have this ${what}. The link may come from another account.`,
    );
  }
  return new MailError(
    'not_found',
    `None of the Gmail accounts on this endpoint has this ${what}: ${asked}. The link may come from an account that is not connected here.`,
  );
}

export async function gmailThread(
  providers: readonly MailProvider[],
  web: GmailWebRef,
  format: BodyFormat,
  chosen = false,
): Promise<ThreadPage> {
  for (const provider of providers) {
    let gmailThreadId = web.kind === 'thread' ? web.gmailThreadId : null;
    if (web.kind === 'message') {
      gmailThreadId = (await provider.findGmailMessage(web.gmailMessageId))?.gmailThreadId ?? null;
    }
    if (gmailThreadId === null) continue;
    try {
      return await provider.getThread(
        { kind: 'gmail', account: provider.account.key, gmailThreadId },
        format,
      );
    } catch (err) {
      // This account has no such thread, so the next one is asked; any other failure stops the call.
      if (!(err instanceof MailError && err.code === 'not_found')) throw err;
    }
  }
  throw notInAnyAccount(providers, 'conversation', chosen);
}

export async function gmailMessage(
  providers: readonly MailProvider[],
  web: GmailWebRef,
  format: BodyFormat,
  chosen = false,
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
  throw notInAnyAccount(providers, 'message', chosen);
}
