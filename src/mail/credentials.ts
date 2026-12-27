import type { Registry } from '../config/registry.js';
import type { Account, Credential, CredentialLookup } from '../config/types.js';
import type { GoogleTokens } from '../google/tokens.js';

/** The production lookup: the stored password, or an access token of a Google account. */
export function credentialLookup(
  registry: Pick<Registry, 'secretFor'>,
  tokens: Pick<GoogleTokens, 'accessToken'>,
): CredentialLookup {
  // The stored secret of a Google account is its refresh token, which no mail server may get.
  return async (account, refused) =>
    account.auth === 'google'
      ? tokens.accessToken(account, refused)
      : { password: registry.secretFor(account).value };
}

/**
 * The access token to replace after a refused login (D87): one from memory, which Google may have
 * revoked since. Undefined for a password and for a new token, where another try would not help.
 */
export function replaceableToken(credential: Credential): string | undefined {
  return 'accessToken' in credential && !credential.fresh ? credential.accessToken : undefined;
}

/**
 * Runs `logIn` with the account's credential, and once more with a new token if the server refused
 * an old one. `isRefusal` must be true only for an error of the login itself: `logIn` may do more
 * after it, such as sending a mail, and that must not happen twice.
 */
export async function withCredential<T>(
  credentialFor: CredentialLookup,
  account: Account,
  logIn: (credential: Credential) => Promise<T>,
  isRefusal: (err: Error) => boolean,
): Promise<T> {
  const credential = await credentialFor(account);
  try {
    return await logIn(credential);
  } catch (err) {
    const refused = replaceableToken(credential);
    if (refused === undefined || !(err instanceof Error) || !isRefusal(err)) throw err;
    return logIn(await credentialFor(account, refused));
  }
}
