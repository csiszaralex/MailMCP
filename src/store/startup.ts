import { existsSync } from 'node:fs';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup, type DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../config/load.js';
import { newKey } from '../config/names.js';
import type { Config } from '../config/types.js';
import { ConfigStore, readSetting, type AccountRow, type EndpointRow } from './config-store.js';
import { migrate, openFile, openRaw, SCHEMA_VERSION, schemaVersion } from './schema.js';
import type { SecretBox } from './secret-box.js';
import { backupPath, storePath } from './store.js';

type Env = Parameters<typeof loadConfig>[1];

/** The database as it was at `version`, kept next to the live one so the old server can run again. */
export const copyName = (version: number): string => `mailmcp-v${String(version)}.sqlite`;

/** The backup of an earlier database, kept next to the backup of the new one. */
export const PREVIOUS_BACKUP_NAME = 'mailmcp-previous.sqlite';

/** SQLITE_BUSY, the low byte of SQLite's extended result codes. */
const SQLITE_BUSY = 5;

/** The files SQLite may keep next to a database. */
const SIDE_FILES = ['-wal', '-shm', '-journal'];

export interface StartupResult {
  db: DatabaseSync;
  /** How many accounts this start took over from accounts.yaml. */
  imported: number;
  /** Something is still at the file's path, but it was imported before, or the import is closed. */
  leftoverFile: boolean;
}

/** The rows the import writes: one endpoint per account, at the URL the account had before (D57). */
export function importRows(
  config: Config,
  box: SecretBox,
): { accounts: AccountRow[]; endpoints: EndpointRow[] } {
  return {
    accounts: config.accounts.map((account) => ({
      key: account.key,
      id: account.id,
      name: account.name,
      address: account.address,
      username: account.username,
      provider: account.provider,
      auth: account.auth,
      signInNeeded: false,
      filter: null,
      limit: account.level,
      askBeforeSend: account.askBeforeSend,
      signature: account.signature,
      description: account.description,
      imap: account.imap,
      smtp: account.smtp,
      mailboxes: account.mailboxes,
      sealedSecret: box.sealSecret(config.passwordFor(account), account),
      test: null,
    })),
    endpoints: config.accounts.map((account) => ({
      key: newKey(),
      slug: account.id,
      name: account.name,
      access: new Map([[account.key, account.level]]),
      filters: new Map(),
    })),
  };
}

function assertKey(db: DatabaseSync, box: SecretBox): void {
  const check = readSetting(db, 'key_check');
  if (check === undefined) throw new Error('The database has no key check value.');
  if (!box.opensCheck(check)) {
    throw new Error(
      'MAILMCP_DATA_KEY does not match this database. Use the key it was created with.',
    );
  }
}

/**
 * Undefined only if there is no file. Any other failure stops the start: going on without accounts
 * would hide a wrong mount or missing rights.
 */
async function readConfig(path: string, env: Env): Promise<Config | undefined> {
  let yaml;
  try {
    yaml = await readFile(path, 'utf8');
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String(err.code) : 'unknown error';
    if (code === 'ENOENT') return undefined;
    throw new Error(`Cannot read ${path} (${code}).`, { cause: err });
  }
  return loadConfig(yaml, env);
}

async function removeFiles(paths: readonly string[]): Promise<void> {
  for (const path of paths) await rm(path, { force: true });
}

export const sideFilesOf = (path: string): string[] => SIDE_FILES.map((suffix) => path + suffix);

/** Waits until the content of a file, or the names in a directory, are on the disk. */
async function sync(path: string, flags: string): Promise<void> {
  const handle = await open(path, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Copies the database, WAL included, to the copyName of its version. Call it with the write lock
 * held by another connection. An older copy there comes from a start that failed later, or from
 * before a rollback, so it is replaced. The copy gets its name only when it is complete.
 */
async function setAside(dataDir: string, version: number): Promise<void> {
  const copy = join(dataDir, copyName(version));
  const temporary = `${copy}.tmp`;
  const temporaryFiles = [temporary, ...sideFilesOf(temporary)];
  try {
    // An interrupted start may have left these, and backup() fails on a damaged file.
    await removeFiles(temporaryFiles);
    const source = openFile(storePath(dataDir));
    try {
      await backup(source, temporary);
    } finally {
      source.close();
    }
    // Both syncs come before the migration is committed, so a power loss cannot leave a migrated
    // database without the copy. Windows needs write access to sync a file.
    await sync(temporary, 'r+');
    // SQLite would replay the WAL of an older copy into the new one.
    await removeFiles(sideFilesOf(copy));
    await rename(temporary, copy);
    // Windows cannot sync a directory.
    if (process.platform !== 'win32') await sync(dataDir, 'r');
  } catch (err) {
    // A partial copy would keep its space on a full disk. The first error is the one to report.
    await Promise.allSettled(temporaryFiles.map((path) => rm(path, { force: true })));
    const reason = err instanceof Error ? err.message : 'unknown error';
    throw new Error(`Cannot set the old database aside as ${copy}: ${reason}`, { cause: err });
  }
}

/**
 * A start that builds the database anew has none of the changes an existing backup holds, and the
 * server writes its first backup at once. Without this it would replace that one.
 */
async function keepPreviousBackup(dataDir: string): Promise<void> {
  const current = backupPath(dataDir);
  if (!existsSync(current)) return;
  const kept = join(dirname(current), PREVIOUS_BACKUP_NAME);
  try {
    // SQLite would replay the WAL of an older file into this one.
    await removeFiles(sideFilesOf(kept));
    await rename(current, kept);
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'unknown error';
    throw new Error(`Cannot keep the previous backup as ${kept}: ${reason}`, { cause: err });
  }
}

/** BEGIN IMMEDIATE: waits for another writer up to the connection's busy timeout. */
function takeWriteLock(db: DatabaseSync): void {
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (err) {
    if (
      err instanceof Error &&
      'errcode' in err &&
      typeof err.errcode === 'number' &&
      (err.errcode & 0xff) === SQLITE_BUSY
    ) {
      throw new Error(
        'Another process is writing the database. Stop it, or wait for it, then start again.',
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * Opens the server's database, brings it to SCHEMA_VERSION and takes the accounts over from
 * accounts.yaml once (D57). If it throws, the database is closed and has the content it had before.
 */
export async function openDatabase(options: {
  dataDir: string;
  box: SecretBox;
  accountsFile: string;
  env: Env;
}): Promise<StartupResult> {
  const { dataDir, box, accountsFile, env } = options;
  const db = openRaw(storePath(dataDir));
  try {
    const version = schemaVersion(db);
    // Version 2 brought the settings and the accounts table (D57).
    const hasAccounts = version >= 2;
    const isImportDone = (): boolean => hasAccounts && readSetting(db, 'import_done') !== undefined;
    if (hasAccounts) assertKey(db, box);
    const importDone = isImportDone();
    const leftoverFile = importDone && existsSync(accountsFile);
    if (version === SCHEMA_VERSION && importDone) return { db, imported: 0, leftoverFile };

    // Everything that can be wrong in the file or the environment fails here, before any write.
    // After a finished import the file does not count, whatever is in it.
    const config = importDone ? undefined : await readConfig(accountsFile, env);

    // Not inTransaction, which is synchronous: the lock has to last while the copy is made. It comes
    // before the copy because another start may have migrated the database since the version was
    // read, and copying then would replace the good copy with a migrated database.
    takeWriteLock(db);
    if (schemaVersion(db) !== version || isImportDone() !== importDone) {
      throw new Error('Another process changed the database. Start again.');
    }
    if (version > 0 && version < SCHEMA_VERSION) await setAside(dataDir, version);
    // From version 2 on the accounts stay, so the next backup holds them too.
    if (!hasAccounts) await keepPreviousBackup(dataDir);

    if (version < SCHEMA_VERSION) migrate(db, version);
    const store = new ConfigStore(db); // its statements need the newest tables
    if (!hasAccounts) store.setSetting('key_check', box.sealCheck());
    if (config !== undefined) {
      const { accounts, endpoints } = importRows(config, box);
      for (const row of accounts) store.insertAccount(row);
      for (const row of endpoints) store.insertEndpoint(row);
      // Only its presence counts.
      store.setSetting('import_done', Uint8Array.of(1));
    }
    db.exec('COMMIT');
    return { db, imported: config?.accounts.length ?? 0, leftoverFile };
  } catch (err) {
    // Closing rolls back a transaction that is still open.
    db.close();
    throw err;
  }
}
