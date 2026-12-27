import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../../src/auth/password.js';
import { TokenService } from '../../src/auth/tokens.js';
import { base32Decode, totpAt } from '../../src/auth/totp.js';
import { backupPath } from '../../src/store/store.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { inTransaction, openFile } from '../../src/store/schema.js';
import { indexPath } from '../../src/filter/index-builder.js';
import { newDataKey, SecretBox } from '../../src/store/secret-box.js';
import { openDatabase } from '../../src/store/startup.js';
import { Store, storePath } from '../../src/store/store.js';

/** Runs the real entry point in a child process. No mail server: nothing here logs in to one. */

/** How long a child may take to listen or to stop; it is killed after that. */
const CHILD_LIMIT_MS = 20_000;

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = hashPassword(PASSWORD);
const TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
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
      MAILMCP_TOTP_SECRET: TOTP_SECRET,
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
  publicUrl: string;
  /** The status of a request without a token. */
  status: (path: string) => Promise<number>;
  /** The whole log, without the times and with PORT for the port. */
  log: () => string[];
  stop: () => Promise<void>;
}

/** With an admin port the server is ready only when both are open. */
async function serve(env: Record<string, string> = {}, adminPort?: number): Promise<Server> {
  const port = await freePort();
  const ports = adminPort === undefined ? 1 : 2;
  const child = launch(port, { MAILMCP_DATA_KEY: DATA_KEY, ...env });
  await new Promise<void>((resolve, reject) => {
    const check = (): void => {
      if (child.stderr().split('listening on').length > ports) resolve();
    };
    child.process.stderr?.on('data', check);
    void child.exited.then(() => {
      reject(new Error(`The server stopped before it listened: ${child.stderr()}`));
    });
  });
  return {
    publicUrl: `http://127.0.0.1:${String(port)}`,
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
        .replaceAll(String(adminPort), 'ADMIN')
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

  it('opens no admin port without MAILMCP_ADMIN_URL', async () => {
    const adminPort = await freePort();
    const server = await serve({ MAILMCP_ADMIN_PORT: String(adminPort) });
    expect(server.log()).toEqual(['{"event":"no_accounts"}', listening(0)]);
    await expect(fetch(`http://127.0.0.1:${String(adminPort)}/sign-in`)).rejects.toThrow();
    expect(await server.status('/sign-in')).toBe(404);
    await server.stop();
  });

  it('serves the admin interface on its own port', async () => {
    const adminPort = await freePort();
    const adminUrl = `http://127.0.0.1:${String(adminPort)}`;
    const server = await serve(
      {
        MAILMCP_ADMIN_URL: adminUrl,
        MAILMCP_ADMIN_PORT: String(adminPort),
        MAILMCP_BEHIND_PROXY: '1',
      },
      adminPort,
    );
    const admin = async (path: string): Promise<Response> =>
      fetch(`${adminUrl}${path}`, { redirect: 'manual' });
    const page = await admin('/sign-in');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await page.text()).toContain('name="totp"');
    expect((await admin('/site.css')).status).toBe(200);
    expect((await admin('/mcp')).headers.get('location')).toBe('/sign-in');
    expect(await server.status('/sign-in')).toBe(404);
    expect(await server.status('/mcp')).toBe(401);

    // The client address, the log and the limiter's surface are wired too.
    const refused = await fetch(`${adminUrl}/sign-in`, {
      method: 'POST',
      headers: { origin: adminUrl, 'x-forwarded-for': '192.0.2.1, 198.51.100.1' },
      body: new URLSearchParams({ password: 'wrong', totp: '' }),
    });
    expect(refused.status).toBe(422);
    const db = openFile(storePath(dataDir));
    const failures = db.prepare('SELECT ip, surface FROM login_failures').all();
    db.close();
    expect(failures).toEqual([{ ip: '198.51.100.1', surface: 'admin' }]);
    expect(server.log().sort()).toEqual(
      [
        '{"event":"no_accounts"}',
        listening(0),
        'mailmcp: admin interface listening on 127.0.0.1:ADMIN, URL http://127.0.0.1:ADMIN',
        '{"event":"admin_login_failed","ip":"198.51.100.1"}',
      ].sort(),
    );
    await server.stop();
  });

  it('a change on the admin port reaches a client of the public port at once', async () => {
    writeFileSync(accountsFile, YAML.replace('level: read', 'level: send'));
    const adminPort = await freePort();
    const adminUrl = `http://127.0.0.1:${String(adminPort)}`;
    const server = await serve(
      {
        ...MAILBOX_PASSWORD,
        MAILMCP_ADMIN_URL: adminUrl,
        MAILMCP_ADMIN_PORT: String(adminPort),
      },
      adminPort,
    );
    const endpoint = `${server.publicUrl}/mcp/a`;
    // Written into the database of the running server, instead of the whole public sign-in.
    const db = openFile(storePath(dataDir));
    const tokens = new TokenService(new Store(db), Date.now, () => undefined);
    const grant = tokens.createGrant({
      clientId: 'https://c.example/id',
      resource: endpoint,
      scope: '',
    });
    const token = tokens.issue(grant, '127.0.0.1').access_token;
    db.close();
    const mcp = async (method: string, params: object = {}): Promise<Response> =>
      fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
    const admin = async (path: string, form: object, cookie = ''): Promise<Response> =>
      fetch(`${adminUrl}${path}`, {
        method: 'POST',
        redirect: 'manual',
        headers: { origin: adminUrl, cookie },
        body: new URLSearchParams({ ...form }),
      });

    expect(await (await mcp('tools/list')).text()).toContain('"name":"send"');
    const listening = await mcp('subscriptions/listen', {
      notifications: { toolsListChanged: true },
    });
    const totp = totpAt(base32Decode(TOTP_SECRET), Math.floor(Date.now() / 30_000));
    const signedIn = await admin('/sign-in', { password: PASSWORD, totp });
    const cookie = signedIn.headers.get('set-cookie')?.split(';')[0];
    const changed = await admin('/accounts/a/limit', { level: 'read' }, cookie);
    expect(changed.headers.get('location')).toBe('/');

    expect(await (await mcp('tools/list')).text()).not.toContain('"name":"send"');
    // Only the onChange listener of main.ts can send this.
    let events = '';
    const reader = listening.body?.pipeThrough(new TextDecoderStream()).getReader();
    while (reader !== undefined && !events.includes('notifications/tools/list_changed')) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`The subscription ended: ${events}`);
      events += value;
    }
    // Left open, it would hold up the stop.
    await reader?.cancel();
    expect(server.log()).toContain(
      '{"event":"admin_change","action":"limit_set","target":"a","fields":["limit"]}',
    );
    await server.stop();
  });

  it('builds the index of a filter at the start and after a change', async () => {
    // Takes connections and closes them, as a mail server that is not well.
    let connections = 0;
    const mailServer = createServer((socket) => {
      connections += 1;
      socket.on('error', () => undefined).destroy();
    });
    await new Promise<void>((resolve) => {
      mailServer.listen(0, '127.0.0.1', resolve);
    });
    try {
      const { port } = mailServer.address() as AddressInfo;
      writeFileSync(
        accountsFile,
        YAML.replace('host: imap.example.com, port: 993', `host: 127.0.0.1, port: ${String(port)}`),
      );
      const { db } = await openDatabase({
        dataDir,
        box: new SecretBox(Buffer.from(DATA_KEY, 'base64')),
        accountsFile,
        env: MAILBOX_PASSWORD,
      });
      const rule = {
        show: { op: 'and', items: [] },
        hide: { op: 'or', items: [{ field: 'from', rel: 'is', value: 'bank@example.com' }] },
      };
      db.prepare('UPDATE accounts SET filter = ?').run(JSON.stringify(rule));
      db.close();
      const adminPort = await freePort();
      const adminUrl = `http://127.0.0.1:${String(adminPort)}`;
      const server = await serve(
        { MAILMCP_ADMIN_URL: adminUrl, MAILMCP_ADMIN_PORT: String(adminPort) },
        adminPort,
      );
      const failures = () =>
        server.log().filter((line) => line.startsWith('{"event":"filter_index_failed"'));
      await vi.waitFor(() => {
        expect(failures()).toHaveLength(1);
      }, 10_000);
      expect(failures()[0]).toContain('"account":"a","error":{"name":"MailError"');
      expect(existsSync(indexPath(dataDir))).toBe(true);
      const before = connections;
      expect(before).toBeGreaterThan(0);

      const post = (path: string, form: object, cookie = ''): Promise<Response> =>
        fetch(`${adminUrl}${path}`, {
          method: 'POST',
          redirect: 'manual',
          headers: { origin: adminUrl, cookie },
          body: new URLSearchParams({ ...form }),
        });
      const totp = totpAt(base32Decode(TOTP_SECRET), Math.floor(Date.now() / 30_000));
      const signedIn = await post('/sign-in', { password: PASSWORD, totp });
      const cookie = signedIn.headers.get('set-cookie')?.split(';')[0];
      await post('/accounts/a/limit', { level: 'draft' }, cookie);
      // Long before the first retry, which comes after a minute.
      await vi.waitFor(() => {
        expect(failures()).toHaveLength(2);
      }, 10_000);
      await server.stop();
    } finally {
      mailServer.close();
    }
  });

  it('stops when the admin port is taken, and says so', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => {
      taken.listen(0, '127.0.0.1', resolve);
    });
    try {
      const adminPort = String((taken.address() as AddressInfo).port);
      const child = launch(await freePort(), {
        MAILMCP_DATA_KEY: DATA_KEY,
        MAILMCP_ADMIN_URL: `http://127.0.0.1:${adminPort}`,
        MAILMCP_ADMIN_PORT: adminPort,
      });
      expect(await child.exited).toBe(1);
      expect(child.stderr()).toContain(
        `mailmcp: cannot listen on 127.0.0.1:${adminPort}: EADDRINUSE\n`,
      );
    } finally {
      taken.close();
    }
  });
});
