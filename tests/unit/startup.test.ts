import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.js';
import { buildSnapshot } from '../../src/config/snapshot.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { inTransaction, migrateFrom1, openFile } from '../../src/store/schema.js';
import { SecretBox } from '../../src/store/secret-box.js';
import {
  importRows,
  openDatabase,
  PREVIOUS_BACKUP_NAME,
  V1_COPY_NAME,
} from '../../src/store/startup.js';
import { writeBackup } from '../../src/store/backup.js';
import { backupPath, storePath } from '../../src/store/store.js';
import { openVersion1, schemaOf } from './store-fixture.js';

const PUBLIC_URL = new URL('https://mail.example.com');
const ENV = { MAILMCP_PASSWORD_WORK: 'work-secret', MAILMCP_PASSWORD_MY_SHOP: 'shop-secret' };
const YAML = `
accounts:
  - id: work
    address: me@example.com
    provider: gmail
    level: send
    description: Work mail
    signature: Best regards
  - id: my-shop
    address: shop@example.org
    username: shop-login
    provider: imap
    level: draft
    imap: { host: imap.example.org, port: 993 }
    smtp: { host: smtp.example.org, port: 465 }
    mailboxes: { drafts: Vázlatok }
`;
type Env = Parameters<typeof openDatabase>[0]['env'];

const TABLES = [
  'grants',
  'tokens',
  'login_failures',
  'totp_steps',
  'accounts',
  'endpoints',
  'endpoint_access',
  'settings',
];

const box = new SecretBox(Buffer.alloc(32, 1));

let dir: string;
let accountsFile: string;
let copyPath: string;
const open: DatabaseSync[] = [];

function track(db: DatabaseSync): DatabaseSync {
  open.push(db);
  return db;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mailmcp-startup-'));
  accountsFile = join(dir, 'accounts.yaml');
  copyPath = join(dir, V1_COPY_NAME);
});

// On Windows this also proves that a failed start closed its database: an open file cannot be
// deleted there.
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Started {
  db: DatabaseSync;
  store: ConfigStore;
  imported: number;
  leftoverFile: boolean;
}

async function start(options: { box?: SecretBox; env?: Env } = {}): Promise<Started> {
  const result = await openDatabase({ dataDir: dir, box, accountsFile, env: ENV, ...options });
  track(result.db);
  return { ...result, store: new ConfigStore(result.db) };
}

/** Starts, and closes the database again. */
async function startOnce(): Promise<void> {
  await start();
  open.pop()?.close();
}

/** Opens a file, gives its schema and every row, and closes it. */
function contentOf(path: string): object {
  const db = openFile(path);
  try {
    const { objects, ...rest } = schemaOf(db) as { objects: { name: string }[] };
    const names = new Set(objects.map((o) => o.name));
    const rows = TABLES.filter((t) => names.has(t)).map((t) => [
      t,
      db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all(),
    ]);
    return { ...rest, objects, rows };
  } finally {
    db.close();
  }
}

function addGrant(db: DatabaseSync, id: string, resource: string): void {
  db.prepare(`INSERT INTO grants VALUES (?, 'client', ?, 'offline_access', 1, 2, NULL)`).run(
    id,
    resource,
  );
}

/** The live file as phase 4 left it, with one sign-in. */
function seedVersion1(): void {
  const db = openVersion1(storePath(dir));
  addGrant(db, 'grant-a', 'https://mail.example.com/mcp/work');
  db.exec(`INSERT INTO tokens VALUES ('hash-a', 'grant-a', 'refresh', 900, NULL)`);
  db.close();
}

const temporaryFiles = (): string[] => readdirSync(dir).filter((name) => name.includes('.tmp'));

/** An env that runs `step` when the start reads it: after its first look, before its write lock. */
function envThatRuns(step: () => void): Env {
  return {
    ...ENV,
    get MAILMCP_PASSWORD_WORK(): string {
      step();
      return ENV.MAILMCP_PASSWORD_WORK;
    },
  };
}

async function failure(run: Promise<object>): Promise<string> {
  try {
    await run;
  } catch (err) {
    if (err instanceof Error) return err.message;
  }
  throw new Error('The start did not fail.');
}

describe('importRows', () => {
  it('makes an account row and an endpoint row of every account', () => {
    const { accounts, endpoints } = importRows(loadConfig(YAML, ENV), box);
    expect(
      accounts.map(({ sealedPassword, ...row }) => [row, box.openPassword(sealedPassword, row)]),
    ).toStrictEqual([
      [
        {
          key: 'work',
          id: 'work',
          name: 'work',
          address: 'me@example.com',
          username: 'me@example.com',
          provider: 'gmail',
          limit: 'send',
          askBeforeSend: true,
          signature: 'Best regards',
          description: 'Work mail',
          imap: { host: 'imap.gmail.com', port: 993 },
          smtp: { host: 'smtp.gmail.com', port: 465 },
          mailboxes: {},
          test: null,
        },
        'work-secret',
      ],
      [
        {
          key: 'my-shop',
          id: 'my-shop',
          name: 'my-shop',
          address: 'shop@example.org',
          username: 'shop-login',
          provider: 'imap',
          limit: 'draft',
          askBeforeSend: true,
          signature: undefined,
          description: undefined,
          imap: { host: 'imap.example.org', port: 993 },
          smtp: { host: 'smtp.example.org', port: 465 },
          mailboxes: { drafts: 'Vázlatok' },
          test: null,
        },
        'shop-secret',
      ],
    ]);
    expect(endpoints.map(({ slug, name, access }) => ({ slug, name, access }))).toStrictEqual([
      { slug: 'work', name: 'work', access: new Map([['work', 'send']]) },
      { slug: 'my-shop', name: 'my-shop', access: new Map([['my-shop', 'draft']]) },
    ]);
    const keys = endpoints.map((e) => e.key);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('openDatabase', () => {
  it('imports accounts, passwords and one endpoint per account', async () => {
    seedVersion1();
    writeFileSync(accountsFile, YAML);
    const { db, store, imported, leftoverFile } = await start();
    expect({ imported, leftoverFile }).toEqual({ imported: 2, leftoverFile: false });
    expect(
      store.accounts().map((a) => [a.key, a.limit, box.openPassword(a.sealedPassword, a)]),
    ).toEqual([
      ['work', 'send', 'work-secret'],
      ['my-shop', 'draft', 'shop-secret'],
    ]);
    expect(store.endpoints().map((e) => [e.slug, [...e.access]])).toEqual([
      ['work', [['work', 'send']]],
      ['my-shop', [['my-shop', 'draft']]],
    ]);
    expect(box.opensCheck(store.setting('key_check') ?? new Uint8Array())).toBe(true);
    expect(db.prepare('SELECT id FROM grants').all()).toEqual([{ id: 'grant-a' }]);
    expect(db.prepare('SELECT hash FROM tokens').all()).toEqual([{ hash: 'hash-a' }]);
  });

  it('imports into a new database, with nothing to set aside', async () => {
    writeFileSync(accountsFile, YAML);
    expect((await start()).imported).toBe(2);
    expect(existsSync(copyPath)).toBe(false);
  });

  it('keeps grants valid: the resources of the imported endpoints equal the old ones', async () => {
    // What the server before the import derived from the account ids; live grants name these.
    const old = new Map(
      ['/mcp', ...loadConfig(YAML, ENV).accounts.map((a) => `/mcp/${a.id}`)].map((path) => [
        path,
        `${PUBLIC_URL.origin}${path}`,
      ]),
    );
    const v1 = openVersion1(storePath(dir));
    for (const resource of old.values()) addGrant(v1, resource, resource);
    v1.close();
    writeFileSync(accountsFile, YAML);
    const { db, store } = await start();
    const snapshot = buildSnapshot(store.accounts(), store.endpoints(), PUBLIC_URL);
    expect([...snapshot.byResource.keys()]).toEqual([...old.values()]);
    expect([...snapshot.byPath.keys()]).toEqual([...old.keys()]);
    const granted = db.prepare('SELECT resource FROM grants ORDER BY rowid').all();
    expect(granted.map((g) => g.resource)).toEqual([...snapshot.byResource.keys()]);
  });

  it.each([
    ['a broken file', 'accounts: [ {id: hidden-value', ENV, /^accounts\.yaml is invalid:/],
    [
      'a missing password',
      YAML,
      { MAILMCP_PASSWORD_WORK: 'work-secret' },
      /MAILMCP_PASSWORD_MY_SHOP/,
    ],
  ])('%s stops the start and leaves version 1 untouched', async (_, yaml, env, message) => {
    seedVersion1();
    const before = contentOf(storePath(dir));
    writeFileSync(accountsFile, yaml);
    const text = await failure(start({ env }));
    expect(text).toMatch(message);
    expect(text).not.toMatch(/hidden-value|work-secret/);
    expect(before).toMatchObject({ version: { user_version: 1 } });
    expect(contentOf(storePath(dir))).toEqual(before);
    expect(readdirSync(dir).filter((name) => name.startsWith(V1_COPY_NAME))).toEqual([]);
  });

  it('sets the version 1 database aside with the content of its WAL', async () => {
    seedVersion1();
    // Kept open, so its last rows stay in the WAL, as after a server that was killed.
    const writer = track(openFile(storePath(dir)));
    addGrant(writer, 'grant-in-wal', 'https://mail.example.com/mcp');
    expect(statSync(`${storePath(dir)}-wal`).size).toBeGreaterThan(0);
    const mainOnly = join(dir, 'main-only.sqlite');
    copyFileSync(storePath(dir), mainOnly);
    expect(JSON.stringify(contentOf(mainOnly))).not.toContain('grant-in-wal');
    const before = contentOf(storePath(dir));

    await start();
    expect(contentOf(copyPath)).toEqual(before);
    expect(JSON.stringify(before)).toContain('grant-in-wal');
  });

  it('replaces an older copy and the remains of an interrupted one', async () => {
    seedVersion1();
    const before = contentOf(storePath(dir));
    // The WAL of another database: SQLite would replay it into the new copy.
    const other = join(dir, 'other.sqlite');
    const stale = track(openVersion1(other));
    addGrant(stale, 'stale', 'https://mail.example.com/mcp');
    copyFileSync(`${other}-wal`, `${copyPath}-wal`);
    for (const path of [copyPath, `${copyPath}.tmp`]) {
      writeFileSync(path, 'half a database'.repeat(1000));
      writeFileSync(`${path}-journal`, 'half a journal');
    }
    await start();
    expect(contentOf(copyPath)).toEqual(before);
    expect(temporaryFiles()).toEqual([]);
  });

  it('stops before the migration when the copy cannot be made', async () => {
    seedVersion1();
    const before = contentOf(storePath(dir));
    writeFileSync(accountsFile, YAML);
    mkdirSync(copyPath);
    expect(await failure(start())).toContain(`Cannot set the old database aside as ${copyPath}`);
    expect(contentOf(storePath(dir))).toEqual(before);
    // Not even the finished temporary copy stays: on a full disk it would keep the space.
    expect(temporaryFiles()).toEqual([]);
  });

  it('rolls everything back when the import fails half-way', async () => {
    class FailingBox extends SecretBox {
      #sealed = 0;
      override sealPassword(...args: Parameters<SecretBox['sealPassword']>): Uint8Array {
        this.#sealed += 1;
        if (this.#sealed === 2) throw new Error('sealing failed');
        return super.sealPassword(...args);
      }
    }
    seedVersion1();
    const before = contentOf(storePath(dir));
    writeFileSync(accountsFile, YAML);
    expect(await failure(start({ box: new FailingBox(Buffer.alloc(32, 1)) }))).toBe(
      'sealing failed',
    );
    expect(contentOf(storePath(dir))).toEqual(before);
    // The next start works, and sets the same database aside again.
    expect((await start()).imported).toBe(2);
    expect(contentOf(copyPath)).toEqual(before);
  });

  it('copies a revocation that another process wrote just before the lock', async () => {
    seedVersion1();
    writeFileSync(accountsFile, YAML);
    const other = track(openFile(storePath(dir)));
    const env = envThatRuns(() => {
      other.exec('UPDATE grants SET revoked_at = 5');
    });
    expect((await start({ env })).imported).toBe(2);
    const copy = track(openFile(copyPath));
    expect(copy.prepare('SELECT id, revoked_at FROM grants').all()).toEqual([
      { id: 'grant-a', revoked_at: 5 },
    ]);
  });

  it('keeps the good copy when another process migrated the database meanwhile', async () => {
    seedVersion1();
    const version1 = contentOf(storePath(dir));
    writeFileSync(accountsFile, YAML);
    const other = track(openFile(storePath(dir)));
    const env = envThatRuns(() => {
      copyFileSync(storePath(dir), copyPath);
      inTransaction(other, () => {
        migrateFrom1(other);
      });
    });
    expect(await failure(start({ env }))).toBe(
      'Another process changed the database. Start again.',
    );
    expect(contentOf(copyPath)).toEqual(version1);
    expect(contentOf(storePath(dir))).toMatchObject({ version: { user_version: 2 } });
  });

  it('stops when another process finished the import meanwhile', async () => {
    await startOnce();
    writeFileSync(accountsFile, YAML);
    const other = track(openFile(storePath(dir)));
    const env = envThatRuns(() => {
      new ConfigStore(other).setSetting('import_done', Uint8Array.of(1));
    });
    expect(await failure(start({ env }))).toBe(
      'Another process changed the database. Start again.',
    );
    expect(new ConfigStore(other).accounts()).toEqual([]);
  });

  // In one process the second start blocks the first until its busy timeout of 5 s is over.
  it('two starts at once end with one import and one good copy', { timeout: 20_000 }, async () => {
    seedVersion1();
    const before = contentOf(storePath(dir));
    writeFileSync(accountsFile, YAML);
    const results = await Promise.allSettled([start(), start()]);
    const done = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(done.map((r) => r.value.imported)).toEqual([2]);
    expect(failed.map((r) => String(r.reason))).toEqual([
      'Error: Another process is writing the database. Stop it, or wait for it, then start again.',
    ]);
    expect(done[0]?.value.store.accounts().map((a) => a.key)).toEqual(['work', 'my-shop']);
    expect(contentOf(storePath(dir))).toMatchObject({ version: { user_version: 2 } });
    expect(contentOf(copyPath)).toEqual(before);
    expect(temporaryFiles()).toEqual([]);
  });

  describe('an existing backup', () => {
    let kept: string;

    beforeEach(async () => {
      kept = join(dir, 'backup', PREVIOUS_BACKUP_NAME);
      writeFileSync(accountsFile, YAML);
      const { db } = await start();
      writeBackup(db, backupPath(dir));
      open.pop()?.close();
      rmSync(accountsFile);
    });

    const loseDatabase = (): void => {
      for (const suffix of ['', '-wal', '-shm']) rmSync(storePath(dir) + suffix, { force: true });
    };

    it('is kept when the start creates the database', async () => {
      const before = contentOf(backupPath(dir));
      loseDatabase();
      const { db } = await start();
      writeBackup(db, backupPath(dir));
      expect(contentOf(kept)).toEqual(before);
      expect(contentOf(backupPath(dir))).not.toEqual(before);
    });

    it('is kept when the start migrates a version 1 database', async () => {
      const before = contentOf(backupPath(dir));
      loseDatabase();
      seedVersion1();
      await startOnce();
      expect(contentOf(kept)).toEqual(before);
    });

    it('stays the backup when the database is already version 2', async () => {
      await startOnce();
      expect(existsSync(backupPath(dir))).toBe(true);
      expect(existsSync(kept)).toBe(false);
    });

    it('survives a start that fails after it was kept, and the next start', async () => {
      const before = contentOf(backupPath(dir));
      loseDatabase();
      seedVersion1();
      mkdirSync(join(kept, 'occupied'), { recursive: true });
      expect(await failure(start())).toContain('Cannot keep the previous backup');
      expect(contentOf(backupPath(dir))).toEqual(before);
      rmSync(kept, { recursive: true });
      await startOnce();
      expect(contentOf(kept)).toEqual(before);
    });
  });

  it('does not import twice, not even after every account was deleted', async () => {
    writeFileSync(accountsFile, YAML);
    const first = await start();
    inTransaction(first.db, () => {
      for (const { key } of first.store.accounts()) first.store.deleteAccount(key);
      for (const { key } of first.store.endpoints()) first.store.deleteEndpoint(key);
    });
    open.pop()?.close();
    const second = await start();
    expect(second.imported).toBe(0);
    expect(second.store.accounts()).toEqual([]);
    expect(second.store.endpoints()).toEqual([]);
  });

  it('starts with zero accounts without a file and still imports it later', async () => {
    seedVersion1();
    const first = await start();
    expect(first).toMatchObject({ imported: 0, leftoverFile: false });
    expect(first.store.accounts()).toEqual([]);
    expect(first.store.setting('import_done')).toBeUndefined();
    open.pop()?.close();
    const copy = readFileSync(copyPath);

    writeFileSync(accountsFile, YAML);
    const second = await start();
    expect(second).toMatchObject({ imported: 2, leftoverFile: false });
    // Only a version 1 database is set aside, so the copy is still the old one.
    expect(readFileSync(copyPath).equals(copy)).toBe(true);
  });

  it('stops when the file exists but cannot be read', async () => {
    seedVersion1();
    const before = contentOf(storePath(dir));
    mkdirSync(accountsFile);
    expect(await failure(start())).toBe(`Cannot read ${accountsFile} (EISDIR).`);
    expect(contentOf(storePath(dir))).toEqual(before);
    expect(existsSync(copyPath)).toBe(false);
  });

  it('refuses a database written by a newer version and changes nothing', async () => {
    writeFileSync(accountsFile, YAML);
    await startOnce();
    const db = openFile(storePath(dir));
    db.exec('PRAGMA user_version = 3');
    db.close();
    const before = contentOf(storePath(dir));
    await expect(start()).rejects.toThrow('written by a newer version (schema 3, supported 2)');
    expect(contentOf(storePath(dir))).toEqual(before);
    expect(existsSync(copyPath)).toBe(false);
  });

  it('refuses a wrong data key and changes nothing', async () => {
    // Without an import yet, so a start that went on would write the accounts with this key.
    await startOnce();
    const before = contentOf(storePath(dir));
    writeFileSync(accountsFile, YAML);
    expect(await failure(start({ box: new SecretBox(Buffer.alloc(32, 2)) }))).toBe(
      'MAILMCP_DATA_KEY does not match this database. Use the key it was created with.',
    );
    expect(contentOf(storePath(dir))).toEqual(before);
  });

  it('refuses a database of version 2 without a key check value', async () => {
    await startOnce();
    const db = openFile(storePath(dir));
    db.exec(`DELETE FROM settings WHERE name = 'key_check'`);
    db.close();
    expect(await failure(start())).toBe('The database has no key check value.');
  });

  it('reports a leftover file without reading it', async () => {
    writeFileSync(accountsFile, YAML);
    await startOnce();
    // Reading either of these would stop the start.
    writeFileSync(accountsFile, 'accounts: [');
    expect(await start({ env: {} })).toMatchObject({ imported: 0, leftoverFile: true });
    open.pop()?.close();
    rmSync(accountsFile);
    expect((await start()).leftoverFile).toBe(false);
  });
});
