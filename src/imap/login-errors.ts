import { errorClass } from '../log.js';

/** RFC 5530 response codes that mark a refusal as temporary: the next call may log in. */
const TRANSIENT_LOGIN_CODES = new Set(['UNAVAILABLE', 'INUSE', 'LIMIT', 'SERVERBUG']);

/**
 * imapflow sets authenticationFailed for any tagged NO or BAD to LOGIN/AUTHENTICATE. A BAD is a
 * protocol error and a NO with a transient code is the server's state, not the password; every
 * other refusal (AUTHENTICATIONFAILED, or no code at all as GreenMail sends) counts as rejected
 * credentials, so a server without response codes still gets the back-off.
 */
export function isCredentialRejection(err: Error): boolean {
  if (!('authenticationFailed' in err) || err.authenticationFailed !== true) return false;
  const { responseStatus, serverResponseCode } = errorClass(err);
  if (responseStatus === 'BAD') return false;
  return serverResponseCode === null || !TRANSIENT_LOGIN_CODES.has(serverResponseCode);
}
