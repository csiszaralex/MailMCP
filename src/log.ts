import type { AdminLogger, AdminLogRecord } from './admin/log.js';
import type { GoogleErrorReason } from './google/oauth.js';

/**
 * Sanitized description of an unexpected error: its class and codes, never its message text
 * (which may carry server text). responseStatus and serverResponseCode are set by imapflow.
 */
export interface ErrorClass {
  name: string;
  code: string | null;
  responseStatus: string | null;
  serverResponseCode: string | null;
}

export function errorClass(err: Error): ErrorClass {
  return {
    name: err.name,
    code: 'code' in err && typeof err.code === 'string' ? err.code : null,
    responseStatus:
      'responseStatus' in err && typeof err.responseStatus === 'string' ? err.responseStatus : null,
    serverResponseCode:
      'serverResponseCode' in err && typeof err.serverResponseCode === 'string'
        ? err.serverResponseCode
        : null,
  };
}

export interface LogRecord {
  tool: string;
  /**
   * Account.key, not the AI id, so a rename does not split an account's log; null when the call
   * names no account. For an invalid or foreign id see messageTarget and threadTarget.
   */
  account: string | null;
  /**
   * The opaque message or thread id the call targeted. null when the call has none, the id is
   * invalid, or it is a thread id that embeds a Message-ID header (never logged).
   */
  id: string | null;
  outcome: 'ok' | 'error';
  code: string | null;
  /** Set for failures that are not an expected MailError, or for a MailError's underlying cause. */
  error: ErrorClass | null;
  durationMs: number;
}

export type Logger = (record: LogRecord) => void;

/** What a tool call targeted, as far as the log may say. */
export type LogTarget = Pick<LogRecord, 'account' | 'id'>;

/** An 'error' event of an open IMAP connection (logged once per connection). */
export interface ConnectionErrorRecord {
  event: 'connection_error';
  /** Account.key, as in LogRecord. */
  account: string;
  error: ErrorClass;
}

export type ConnectionLogger = (record: ConnectionErrorRecord) => void;

/** One OAuth event (D37). Never a token, code, password or TOTP code. */
export interface AuthEventRecord {
  event:
    | 'login_ok'
    | 'login_failed'
    | 'login_blocked'
    | 'authorize_rejected'
    | 'token_issued'
    | 'token_refreshed'
    | 'refresh_reuse'
    | 'code_reuse'
    /** The endpoint of a sign-in form or a code was removed, moved or replaced meanwhile (D62). */
    | 'endpoint_gone';
  /** The client_id URL (D47). */
  client: string | null;
  resource: string | null;
  /** The client address as clientIp gives it (D34); 'unknown' when there is none. */
  ip: string;
  /** Short fixed text, never user input. */
  reason: string | null;
}

export type AuthLogger = (record: AuthEventRecord) => void;

/** An error no route handled; the HTTP answer is a generic 500. Never the message or stack. */
export interface HttpErrorRecord {
  event: 'http_error';
  error: ErrorClass;
}

export type HttpErrorLogger = (record: HttpErrorRecord) => void;

/** What a start did with the accounts (D57). Counts only, never a name or an address. */
export type StartupRecord =
  | { event: 'accounts_imported'; accounts: number }
  /** accounts.yaml is still there, but it was imported before, or the import is closed. */
  | { event: 'accounts_file_ignored' }
  | { event: 'no_accounts' };

export type StartupLogger = (record: StartupRecord) => void;

/** A saved change of the accounts or endpoints whose follow-up work in the running server failed. */
export interface ChangeErrorRecord {
  event: 'change_error';
  error: ErrorClass;
}

export type ChangeErrorLogger = (record: ChangeErrorRecord) => void;

/** A backup that could not be written (D74). The message and the path stay out of the log. */
export interface BackupRecord {
  event: 'backup_failed';
  error: ErrorClass;
}

export type BackupLogger = (record: BackupRecord) => void;

/** Google gave no access token for an account (D90). Never a token or an address. */
export interface GoogleRecord {
  event: 'google_token_failed';
  /** Account.key, as in LogRecord. */
  account: string;
  reason: GoogleErrorReason;
}

export type GoogleLogger = (record: GoogleRecord) => void;

/** The index a filtered search needs (D118). Never a rule, a folder or an address. */
export type FilterRecord =
  | {
      event: 'filter_index_ready';
      /** Account.key, as in LogRecord. */
      account: string;
      /** How many messages were looked through since the build began. */
      messages: number;
      durationMs: number;
    }
  | {
      event: 'filter_index_failed';
      /** null when the index file itself cannot be used, so no account can be searched. */
      account: string | null;
      error: ErrorClass;
    };

export type FilterLogger = (record: FilterRecord) => void;

/** One JSON line per record. Never put mail content, passwords or tokens in a record. */
function writeLine(
  record:
    | LogRecord
    | ConnectionErrorRecord
    | AuthEventRecord
    | HttpErrorRecord
    | StartupRecord
    | ChangeErrorRecord
    | BackupRecord
    | GoogleRecord
    | FilterRecord
    | AdminLogRecord,
): void {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), ...record })}\n`);
}

export const stderrLogger: Logger = writeLine;
export const stderrConnectionLogger: ConnectionLogger = writeLine;
export const stderrAuthLogger: AuthLogger = writeLine;
export const stderrHttpErrorLogger: HttpErrorLogger = writeLine;
export const stderrStartupLogger: StartupLogger = writeLine;
export const stderrChangeErrorLogger: ChangeErrorLogger = writeLine;
export const stderrBackupLogger: BackupLogger = writeLine;
export const stderrGoogleLogger: GoogleLogger = writeLine;
export const stderrFilterLogger: FilterLogger = writeLine;
export const stderrAdminLogger: AdminLogger = writeLine;
