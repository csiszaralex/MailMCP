import { createTransport } from 'nodemailer';
import type { SMTPTransportOptions } from 'nodemailer';
import { protocolDebugLogger } from '../boundary.js';
import type { Account, Credential, CredentialLookup } from '../config/types.js';
import { MailError } from '../errors.js';
import { withCredential } from '../mail/credentials.js';

export interface Envelope {
  from: string;
  to: string[];
}

/** What the server answered: the envelope recipients it refused while accepting the others. */
export interface SmtpResult {
  rejected: string[];
}

/**
 * Sends an already composed RFC 5322 message; the envelope decides who receives it. Recipients
 * the server refuses while it accepts another one do not fail the send; they come back in
 * `rejected`.
 */
export type SmtpSend = (account: Account, raw: Buffer, envelope: Envelope) => Promise<SmtpResult>;

/** Budget for TCP, TLS and the greeting of a new connection. */
export const SMTP_CONNECTION_TIMEOUT_MS = 15_000;
/** A server silent this long is treated as stalled. */
export const SMTP_SOCKET_TIMEOUT_MS = 60_000;

/** The initial response of XOAUTH2, Google's format. */
function xoauth2Payload(user: string, accessToken: string): string {
  return Buffer.from(`user=${user}\x01auth=Bearer ${accessToken}\x01\x01`).toString('base64');
}

function authOptions(
  user: string,
  credential: Credential,
): Pick<SMTPTransportOptions, 'auth' | 'customAuth'> {
  if ('password' in credential) return { auth: { user, pass: credential.password } };
  const { accessToken } = credential;
  return {
    // The type makes nodemailer choose XOAUTH2 whatever the server offers.
    auth: { type: 'OAuth2', user },
    customAuth: {
      // nodemailer's own XOAUTH2 login answers a two-step refusal, as Google sends it, by trying the
      // same token again, and the reply code of the first refusal is lost.
      XOAUTH2: async (login) => {
        let reply = await login.sendCommand(`AUTH XOAUTH2 ${xoauth2Payload(user, accessToken)}`);
        // The reason of a refusal; the refusal itself comes after an empty answer.
        if (reply.status === 334) reply = await login.sendCommand('');
        // nodemailer adds the last reply and its code to this error, and the code EAUTH.
        if (reply.status !== 235) throw new Error('Invalid login');
      },
    },
  };
}

/** TLS is mandatory and certificate checks cannot be turned off: 465 is implicit TLS, anything else must STARTTLS. */
export function smtpTransportOptions(
  account: Account,
  credential: Credential,
  debug: boolean,
): SMTPTransportOptions {
  const implicitTls = account.smtp.port === 465;
  return {
    host: account.smtp.host,
    port: account.smtp.port,
    secure: implicitTls,
    ...(implicitTls ? {} : { requireTLS: true }),
    ...authOptions(account.username, credential),
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    disableFileAccess: true,
    disableUrlAccess: true,
    ...(debug
      ? { logger: protocolDebugLogger('smtp', account.key), debug: true }
      : { logger: false }),
  };
}

/**
 * nodemailer reports every failed AUTH as EAUTH, and nothing else; AUTH comes before the message. A
 * 4xx reply is the server's state, not the credential.
 */
export function isSmtpRefusal(err: Error): boolean {
  if (!('code' in err) || err.code !== 'EAUTH') return false;
  const status = 'responseCode' in err ? err.responseCode : undefined;
  return !(typeof status === 'number' && status >= 400 && status < 500);
}

/** The server's reply text may contain addresses, so only codes go into the message. */
function sendFailed(account: Account, err: Error | undefined): MailError {
  const detail: string[] = [];
  if (err !== undefined) {
    if ('code' in err && typeof err.code === 'string') detail.push(`code ${err.code}`);
    if ('responseCode' in err && typeof err.responseCode === 'number') {
      detail.push(`response ${String(err.responseCode)}`);
    }
  }
  const suffix = detail.length > 0 ? ` (${detail.join(', ')})` : '';
  return new MailError(
    'send_failed',
    `Sending through ${account.smtp.host} failed for account ${account.id}${suffix}.`,
    { cause: err },
  );
}

/**
 * Sends with the given options, on a new transport per login. A refused access token is replaced
 * once (withCredential); an error of the lookup itself is passed on as it is (D84).
 */
export function smtpSender(
  credentialFor: CredentialLookup,
  optionsFor: (account: Account, credential: Credential) => SMTPTransportOptions,
): SmtpSend {
  return (account, raw, envelope) =>
    withCredential(
      credentialFor,
      account,
      async (credential) => {
        const transport = createTransport(optionsFor(account, credential));
        try {
          const info = await transport.sendMail({
            envelope: { from: envelope.from, to: envelope.to },
            raw,
          });
          return { rejected: info.rejected };
        } catch (err) {
          throw sendFailed(account, err instanceof Error ? err : undefined);
        } finally {
          transport.close();
        }
      },
      ({ cause }) => cause instanceof Error && isSmtpRefusal(cause),
    );
}

/** The production sender: a fresh TLS transport per login, credentials from the given lookup. */
export function tlsSmtpSender(credentialFor: CredentialLookup, debug: boolean): SmtpSend {
  return smtpSender(credentialFor, (account, credential) =>
    smtpTransportOptions(account, credential, debug),
  );
}
