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

export type AdminLogRecord = AdminAuthRecord | AdminChangeRecord;

export type AdminLogger = (record: AdminLogRecord) => void;
