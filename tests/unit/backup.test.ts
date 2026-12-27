import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKUP_DELAY_MS, BackupSchedule, writeBackup } from '../../src/store/backup.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { inTransaction, openFile } from '../../src/store/schema.js';
import { SecretBox } from '../../src/store/secret-box.js';
import { openDatabase } from '../../src/store/startup.js';
import { backupPath, storePath } from '../../src/store/store.js';
import {
  accountRow,
  BROKEN_JSON,
  endpointRow,
  ruleFrom,
  storedFilter,
  storedRule,
} from './config-row-fixture.js';
import {
  openCurrent,
  openVersion2,
  schemaOf,
  SEALED_IN_VERSION_2,
  seedVersion2,
} from './store-fixture.js';

const box = new SecretBox(Buffer.alloc(32, 1));
const work = accountRow('work');
const WORK = {
  ...work,
  sealedSecret: box.sealSecret('work-secret', work),
  filter: storedRule(ruleFrom('work')),
};
const HOME = endpointRow(
  'home',
  { work: 'send', shop: 'read' },
  // The second is for an account the endpoint has no level for.
  { work: storedRule(ruleFrom('home')), google: storedFilter(BROKEN_JSON) },
);
const GOOGLE = accountRow('google', {
  provider: 'gmail',
  auth: 'google',
  signInNeeded: true,
  sealedSecret: Uint8Array.of(7, 7, 7),
});

describe('writeBackup', () => {
  let dir: string;
  let path: string;
  let db: DatabaseSync;
  const open: DatabaseSync[] = [];

  function track(opened: DatabaseSync): DatabaseSync {
    open.push(opened);
    return opened;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mailmcp-backup-'));
    path = backupPath(dir);
    db = track(openCurrent(storePath(dir)));
    inTransaction(db, () => {
      const store = new ConfigStore(db);
      store.setSetting('key_check', box.sealCheck());
      store.setSetting('import_done', Uint8Array.of(1));
      store.insertAccount(WORK);
      store.insertAccount(accountRow('shop'));
      store.insertAccount(GOOGLE);
      store.insertEndpoint(HOME);
    });
  });

  // On Windows this also proves that writeBackup closed its files: an open one cannot be deleted.
  afterEach(() => {
    for (const opened of open.splice(0)) opened.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const rowsOf = (source: DatabaseSync): object[] =>
    ['accounts', 'endpoints', 'endpoint_access', 'endpoint_filters', 'settings'].map((table) =>
      source.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  const filesInBackup = (): string[] => readdirSync(dirname(path));

  it('is written to backup/mailmcp.sqlite in the data directory', () => {
    expect(path).toBe(join(dir, 'backup', 'mailmcp.sqlite'));
  });

  it('holds accounts, endpoints, access, filters, the import marker and the key check', () => {
    writeBackup(db, path);
    // Only the one file, copied away from its directory: it has to be complete on its own.
    expect(filesInBackup()).toEqual(['mailmcp.sqlite']);
    const alone = join(dir, 'alone.sqlite');
    copyFileSync(path, alone);
    const copy = track(openFile(alone));
    expect(rowsOf(copy)).toEqual(rowsOf(db));
    expect(schemaOf(copy)).toEqual(schemaOf(db));
    expect(copy.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    const store = new ConfigStore(copy);
    expect(store.accounts().map((a) => a.key)).toEqual(['work', 'shop', 'google']);
    expect(store.accounts()[0]?.filter).toEqual(WORK.filter);
    expect(store.accounts()[2]).toEqual(GOOGLE);
    expect(store.endpoints()).toEqual([HOME]);
    expect(store.setting('import_done')).toBeDefined();
    expect(box.opensCheck(store.setting('key_check') ?? new Uint8Array())).toBe(true);
  });

  it('holds no grant, token, login failure, TOTP step or draft owner, not even as raw bytes', () => {
    // Six bytes that SQLite stores as they are, so a time can be searched for as well.
    const totpAt = 0x112233445566;
    for (const state of ['kept', 'deleted']) {
      db.exec(`
        INSERT INTO grants VALUES ('grant-${state}', 'client-${state}', 'res', 'scope', 1, 2, NULL);
        INSERT INTO tokens VALUES ('hash-${state}', 'grant-${state}', 'refresh', 900, NULL);
        INSERT INTO login_failures (ip, at) VALUES ('ip-${state}', 1);
        INSERT INTO own_drafts VALUES ('shop', 'draft-${state}', '<${state}@draft.example>', 'mcp', 1);
      `);
    }
    db.exec(`INSERT INTO totp_steps VALUES (7, ${String(totpAt)})`);
    new ConfigStore(db).insertAccount(accountRow('removed-account'));
    db.exec(`
      DELETE FROM grants WHERE id = 'grant-deleted';
      DELETE FROM login_failures WHERE ip = 'ip-deleted';
      DELETE FROM own_drafts WHERE draft = 'draft-deleted';
      DELETE FROM accounts WHERE key = 'removed-account';
    `);
    const secrets = [
      ...['kept', 'deleted'].flatMap((s) => [
        `grant-${s}`,
        `client-${s}`,
        `hash-${s}`,
        `ip-${s}`,
        `draft-${s}`,
      ]),
      'removed-account',
      Buffer.from('112233445566', 'hex'),
    ];
    // The live files do have all of them, so the search below can find what it looks for.
    const live = Buffer.concat(['', '-wal'].map((end) => readFileSync(storePath(dir) + end)));
    expect(secrets.filter((secret) => !live.includes(secret))).toEqual([]);

    writeBackup(db, path);
    const bytes = readFileSync(path);
    expect(bytes.includes('work@example.org')).toBe(true);
    expect(secrets.filter((secret) => bytes.includes(secret))).toEqual([]);
    const copy = track(openFile(path));
    for (const table of ['grants', 'tokens', 'login_failures', 'totp_steps', 'own_drafts']) {
      expect(copy.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
    }
  });

  it('a server starts from it with the key and has no grants', async () => {
    db.exec(`INSERT INTO grants VALUES ('g', 'client', 'res', 'scope', 1, 2, NULL)`);
    writeBackup(db, path);
    const restored = join(dir, 'restored');
    mkdirSync(restored);
    copyFileSync(path, storePath(restored));
    const started = await openDatabase({
      dataDir: restored,
      box,
      accountsFile: join(dir, 'accounts.yaml'),
      env: {},
    });
    track(started.db);
    const [first] = new ConfigStore(started.db).accounts();
    expect(first && box.openSecret(first.sealedSecret, first)).toBe('work-secret');
    expect(started.db.prepare('SELECT * FROM grants').all()).toEqual([]);
  });

  it('a server starts from a backup of schema version 2', async () => {
    const { dataKey, binding, password } = SEALED_IN_VERSION_2;
    const restored = join(dir, 'restored');
    mkdirSync(restored);
    const old = openVersion2(storePath(restored));
    // A backup is one file without a WAL.
    old.exec('PRAGMA journal_mode = DELETE');
    seedVersion2(old);
    old.close();
    const started = await openDatabase({
      dataDir: restored,
      box: new SecretBox(dataKey),
      accountsFile: join(dir, 'accounts.yaml'),
      env: {},
    });
    track(started.db);
    const [first] = new ConfigStore(started.db).accounts();
    expect(first).toMatchObject({ ...binding, auth: 'password', signInNeeded: false });
    expect(first && new SecretBox(dataKey).openSecret(first.sealedSecret, first)).toBe(password);
  });

  it('keeps the previous backup when writing fails', () => {
    writeBackup(db, path);
    const before = readFileSync(path);
    // The last table to be copied is missing, so it fails with the others already written.
    db.exec('ALTER TABLE settings RENAME TO hidden');
    expect(() => {
      writeBackup(db, path);
    }).toThrow('no such table');
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(filesInBackup()).toEqual(['mailmcp.sqlite']);

    // A failure leaves nothing behind that would stop the next one.
    db.exec('ALTER TABLE hidden RENAME TO settings');
    new ConfigStore(db).deleteAccount('shop');
    writeBackup(db, path);
    expect(rowsOf(track(openFile(path)))).toEqual(rowsOf(db));
  });

  it('leaves no temporary file when the finished copy cannot get its name', () => {
    mkdirSync(join(path, 'in-the-way'), { recursive: true });
    expect(() => {
      writeBackup(db, path);
    }).toThrow();
    expect(filesInBackup()).toEqual(['mailmcp.sqlite']);
  });

  it('replaces the remains of an interrupted backup and stale side files', () => {
    mkdirSync(dirname(path));
    for (const end of ['.tmp', '.tmp-journal', '', '-wal', '-shm', '-journal']) {
      copyFileSync(import.meta.filename, path + end);
    }
    writeBackup(db, path);
    expect(filesInBackup()).toEqual(['mailmcp.sqlite']);
    expect(rowsOf(track(openFile(path)))).toEqual(rowsOf(db));
  });

  it('neither waits for another writer nor copies what it has not committed', () => {
    const other = track(openFile(storePath(dir)));
    const before = rowsOf(db);
    other.exec('BEGIN IMMEDIATE; DELETE FROM accounts');
    writeBackup(db, path);
    other.exec('ROLLBACK');
    expect(rowsOf(track(openFile(path)))).toEqual(before);
  });
});

describe('BackupSchedule', () => {
  const MINUTE = 60_000;
  const DAY = 86_400_000;
  const write = vi.fn<() => void>();
  const logError = vi.fn<(err: Error) => void>();
  let schedule: BackupSchedule;

  const failing = (): never => {
    throw new Error('disk full');
  };

  beforeEach(() => {
    vi.useFakeTimers();
    write.mockReset();
    logError.mockReset();
    schedule = new BackupSchedule({ write, logError });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Starts, and forgets the backup the start wrote. */
  function started(): void {
    schedule.start();
    expect(write).toHaveBeenCalledTimes(1);
    write.mockClear();
  }

  it('writes within a minute of a change, and once for a burst', () => {
    started();
    schedule.changed();
    vi.advanceTimersByTime(BACKUP_DELAY_MS - 1);
    // A later change does not push the time out.
    schedule.changed();
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(MINUTE);
    expect(write).toHaveBeenCalledTimes(1);

    schedule.changed();
    vi.advanceTimersByTime(MINUTE);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('writes daily', () => {
    started();
    vi.advanceTimersByTime(DAY - 1);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(DAY);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('still writes daily after a change and after a retry', () => {
    started();
    schedule.changed();
    vi.advanceTimersByTime(BACKUP_DELAY_MS);
    vi.advanceTimersByTime(DAY);
    expect(write).toHaveBeenCalledTimes(2);

    write.mockImplementationOnce(failing);
    vi.advanceTimersByTime(DAY + MINUTE);
    expect(write).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(DAY);
    expect(write).toHaveBeenCalledTimes(5);
  });

  it('tries again a minute after a failure until it succeeds', () => {
    write.mockImplementationOnce(failing).mockImplementationOnce(failing);
    schedule.start();
    // A change while a retry is due waits for that retry, which is at most a minute away.
    schedule.changed();
    vi.advanceTimersByTime(MINUTE - 1);
    expect(write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(MINUTE);
    expect(write).toHaveBeenCalledTimes(3);
    expect(logError.mock.calls.map(([err]) => err.message)).toEqual(['disk full', 'disk full']);
    vi.advanceTimersByTime(DAY - 1);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('goes on when the logger fails too', () => {
    write.mockImplementationOnce(failing);
    logError.mockImplementationOnce(failing);
    schedule.start();
    vi.advanceTimersByTime(MINUTE);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('writes a pending backup on stop', () => {
    started();
    schedule.changed();
    schedule.stop();
    expect(write).toHaveBeenCalledTimes(1);
    schedule.stop();
    schedule.changed();
    expect(write).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes nothing on stop when nothing is pending', () => {
    started();
    schedule.stop();
    expect(write).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tries a due retry once more on stop and does not throw', () => {
    write.mockImplementation(failing);
    schedule.start();
    schedule.stop();
    schedule.stop();
    expect(write).toHaveBeenCalledTimes(2);
    expect(logError).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not keep the process alive', () => {
    vi.useRealTimers();
    const timers = (): number =>
      process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    const before = timers();
    schedule.start();
    schedule.changed();
    expect(timers()).toBe(before);
    schedule.stop();
  });
});
