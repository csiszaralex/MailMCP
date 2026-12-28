import type { GoogleErrorReason } from '../google/oauth.js';

/** One sign-in event of the admin interface (D71). Never a password, a code or a session id. */
export interface AdminAuthRecord {
  event: 'admin_login_ok' | 'admin_login_failed' | 'admin_login_blocked' | 'admin_logout';
  /** The client address as clientIp gives it; 'unknown' when there is none. */
  ip: string;
}

/** One change made in the admin interface (D71). Names what changed, never a value. */
export interface AdminChangeRecord {
  event: 'admin_change';
  /** Short fixed text, never user input. */
  action: string;
  /** The internal key of the account or endpoint. */
  target: string | null;
  /** The names of the changed fields. */
  fields: string[];
}

/** A sign-in to an account with Google that saved nothing (D90). Never a code, a token or an address. */
export interface AdminGoogleRecord {
  event: 'google_sign_in_failed';
  /** The internal key of the account; null for a new one, or if it is not known which it was. */
  target: string | null;
  reason:
    | GoogleErrorReason
    /** Not the sign-in this session has under way, or that one is too old. */
    | 'state'
    /** Google sent the browser back with an error instead of a code. */
    | 'denied'
    | 'other_account'
    /** The mail servers did not take the new token, or did not answer. */
    | 'test'
    /** The browser had no session when it came back, or lost it while the server worked. */
    | 'session'
    /** The Registry refused the save: what the sign-in was started with no longer holds. */
    | 'stale';
}

export type AdminLogRecord = AdminAuthRecord | AdminChangeRecord | AdminGoogleRecord;

export type AdminLogger = (record: AdminLogRecord) => void;
