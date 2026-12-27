import { MailError } from '../errors.js';
import type { GmailWebRef } from '../gmail-web.js';
import type { BodyFormat, MailProvider, MessageDetail, ThreadPage } from '../mail/types.js';

// A Gmail link names no account (D51): the Gmail accounts of the endpoint are asked in order,
// and the first that has the conversation or message answers. An account that fails stops the
// call, so a lookup never silently skips one. If the call itself gives an account, that one is
// the only provider and `chosen` is true, which changes nothing but the not_found text.
// An account whose filter hides it does not stop the call: another account may show it (D99).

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

/**
 * The answer of the first provider that has one. `ask` gives null, or fails with not_found, where
 * the account lacks it. If none answers but an account hid it, the error is hidden_by_filter.
 */
async function firstAnswer<T>(
  providers: readonly MailProvider[],
  ask: (provider: MailProvider) => Promise<T | null>,
  notFound: () => MailError,
): Promise<T> {
  let hidden: MailError | undefined;
  for (const provider of providers) {
    try {
      const answer = await ask(provider);
      if (answer !== null) return answer;
    } catch (err) {
      if (!(err instanceof MailError)) throw err;
      if (err.code === 'hidden_by_filter') hidden ??= err;
      else if (err.code !== 'not_found') throw err;
    }
  }
  throw hidden ?? notFound();
}

export function gmailThread(
  providers: readonly MailProvider[],
  web: GmailWebRef,
  format: BodyFormat,
  chosen = false,
): Promise<ThreadPage> {
  return firstAnswer(
    providers,
    async (provider) => {
      const gmailThreadId =
        web.kind === 'thread'
          ? web.gmailThreadId
          : (await provider.findGmailMessage(web.gmailMessageId))?.gmailThreadId;
      if (gmailThreadId === undefined) return null;
      const account = provider.account.key;
      return provider.getThread({ kind: 'gmail', account, gmailThreadId }, format);
    },
    () => notInAnyAccount(providers, 'conversation', chosen),
  );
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
  return firstAnswer(
    providers,
    async (provider) => {
      const hit = await provider.findGmailMessage(web.gmailMessageId);
      return hit === null ? null : provider.getMessage(hit.ref, format);
    },
    () => notInAnyAccount(providers, 'message', chosen),
  );
}
