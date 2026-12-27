import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/auth/password.js';
import { backupPath } from '../../src/store/backup.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { inTransaction, openFile } from '../../src/store/schema.js';
import { newDataKey, SecretBox } from '../../src/store/secret-box.js';
import { openDatabase } from '../../src/store/startup.js';
import { storePath } from '../../src/store/store.js';

/** Runs the real entry point in a child process. No mail server: nothing here logs in to one. */

/** How long a child may take to listen or to stop; it is killed after that. */
const CHILD_LIMIT_MS = 20_000;

const PASSWORD_HASH = hashPassword('correct horse battery staple');
const DATA_KEY = newDataKey();
const YAML = `
accounts:
  - id: a
    address: mailbox@example.com
    provider: imap
    level: read
    imap: { host: imap.example.com, port: 993 }
    smtp: { host: smtp.example.com, port: 465 }
`;
const MAILBOX_PASSWORD = { MAILMCP_PASSWORD_A: 'invented-mailbox-password' };

let dir: string;
let dataDir: string;
let accountsFile: string;
const running = new Set<Child>();

interface Child {
  process: ChildProcess;
  stderr: () => string;
  exited: Promise<number | null>;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mailmcp-main-'));
  dataDir = join(dir, 'data');
  accountsFile = join(dir, 'accounts.yaml');
});

// Also after a failed test: a child left running would keep its port and, on Windows, its files.
afterEach(async () => {
  for (const child of running) {
    child.process.kill('SIGKILL');
    await child.exited;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** Another process could take the port before the child listens; then the start fails, and says so. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return port;
}

function launch(port: number, env: Record<string, string>): Child {
  // The developer's own settings must not reach the child.
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('MAILMCP_'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    env: {
      ...Object.fromEntries(inherited),
      MAILMCP_PUBLIC_URL: `http://127.0.0.1:${String(port)}`,
      MAILMCP_PORT: String(port),
      MAILMCP_DATA_DIR: dataDir,
      MAILMCP_ACCOUNTS_FILE: accountsFile,
      MAILMCP_ADMIN_PASSWORD_HASH: PASSWORD_HASH,
      MAILMCP_TOTP_SECRET: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const limit = setTimeout(() => child.kill('SIGKILL'), CHILD_LIMIT_MS);
  // 'close' comes after the last output was read.
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(limit);
      running.delete(launched);
      resolve(code);
    });
  });
  const launched: Child = { process: child, stderr: () => stderr, exited };
  running.add(launched);
  return launched;
}

interface Server {
  /** The status of a request without a token. */
  status: (path: string) => Promise<number>;
  /** The whole log, without the times and with PORT for the port. */
  log: () => string[];
  stop: () => Promise<void>;
}

async function serve(env: Record<string, string> = {}): Promise<Server> {
  const port = await freePort();
  const child = launch(port, { MAILMCP_DATA_KEY: DATA_KEY, ...env });
  await new Promise<void>((resolve, reject) => {
    const check = (): void => {
      if (child.stderr().includes('listening on')) resolve();
    };
    child.process.stderr?.on('data', check);
    void child.exited.then(() => {
      reject(new Error(`The server stopped before it listened: ${child.stderr()}`));
    });
  });
  return {
    status: async (path) => {
      const response = await fetch(`http://127.0.0.1:${String(port)}${path}`);
      await response.body?.cancel();
      return response.status;
    },
    log: () =>
      child
        .stderr()
        .trimEnd()
        .replaceAll(String(port), 'PORT')
        .split('\n')
        .map((line) => line.replace(/"time":"[^"]+",/, '')),
    stop: async () => {
      child.process.kill('SIGTERM');
      const code = await child.exited;
      // Windows has no signals: there kill() ends the process at once and no handler runs.
      if (process.platform !== 'win32') expect(code).toBe(0);
    },
  };
}

const listening = (accounts: number): string =>
  `mailmcp: listening on 127.0.0.1:PORT, public URL http://127.0.0.1:PORT (${String(accounts)} accounts)`;

describe('main', () => {
  it('stops without MAILMCP_DATA_KEY and names it', async () => {
    writeFileSync(accountsFile, YAML);
    const child = launch(await freePort(), MAILBOX_PASSWORD);
    expect(await child.exited).toBe(1);
    expect(child.stderr()).toBe('mailmcp: cannot start: MAILMCP_DATA_KEY is required.\n');
    expect(existsSync(dataDir)).toBe(false);
  });

  it('imports on the first start and serves the same endpoints after a restart without the file', async () => {
    writeFileSync(accountsFile, YAML);
    const first = await serve(MAILBOX_PASSWORD);
    expect(await first.status('/mcp/a')).toBe(401);
    expect(await first.status('/mcp/x')).toBe(404);
    // Whole lines, so nothing about the account can be in them.
    expect(first.log()).toEqual(['{"event":"accounts_imported","accounts":1}', listening(1)]);
    // Also proves that the backup of the start did not fail: the log above has no line about it.
    const copy = openFile(backupPath(dataDir));
    const backedUp = new ConfigStore(copy).accounts().map((account) => account.key);
    copy.close();
    expect(backedUp).toEqual(['a']);
    await first.stop();

    rmSync(accountsFile);
    const second = await serve();
    expect(await second.status('/mcp/a')).toBe(401);
    expect(await second.status('/mcp/x')).toBe(404);
    expect(second.log()).toEqual([listening(1)]);
    await second.stop();
  });

  it('says that it has no accounts and that it ignores a leftover file', async () => {
    const { db } = await openDatabase({
      dataDir,
      box: new SecretBox(Buffer.from(DATA_KEY, 'base64')),
      accountsFile,
      env: {},
    });
    // As after an import whose accounts were all deleted later.
    inTransaction(db, () => {
      new ConfigStore(db).setSetting('import_done', Uint8Array.of(1));
    });
    db.close();
    expect(existsSync(storePath(dataDir))).toBe(true);
    writeFileSync(accountsFile, YAML);
    const server = await serve();
    expect(await server.status('/mcp')).toBe(401);
    expect(await server.status('/mcp/a')).toBe(404);
    expect(server.log()).toEqual([
      '{"event":"accounts_file_ignored"}',
      '{"event":"no_accounts"}',
      listening(0),
    ]);
    await server.stop();
  });
});
