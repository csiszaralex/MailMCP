import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { CimdResolver } from './auth/cimd.js';
import { AuthorizationFlow, endpointLookup } from './auth/flow.js';
import { LoginLimiter } from './auth/limiter.js';
import { TokenService } from './auth/tokens.js';
import { Registry } from './config/registry.js';
import { loadRuntime } from './config/runtime.js';
import { goneConnectionKeys } from './config/snapshot.js';
import { createApp } from './http/app.js';
import { tlsConnector } from './imap/client.js';
import { ImapPool } from './imap/pool.js';
import {
  errorClass,
  stderrAuthLogger,
  stderrBackupLogger,
  stderrChangeErrorLogger,
  stderrHttpErrorLogger,
  stderrLogger,
  stderrStartupLogger,
} from './log.js';
import { mailAccess } from './mail/access.js';
import { tlsSmtpSender } from './smtp/sender.js';
import { backupPath, BackupSchedule, writeBackup } from './store/backup.js';
import { SecretBox } from './store/secret-box.js';
import { openDatabase } from './store/startup.js';
import { Store } from './store/store.js';

/** How long shutdown waits for open requests and IMAP logouts before it exits anyway. */
const SHUTDOWN_GRACE_MS = 5_000;
/** Expired tokens are deleted once an hour, a day after their expiry. */
const PRUNE_INTERVAL_MS = 3_600_000;
const PRUNE_AFTER_MS = 86_400_000;

let runtime;
let started;
let registry: Registry;
try {
  // Also enforces D30: the public URL and the auth secrets are required, and MAILMCP_DEBUG
  // (which prints mail content, D25) only starts with loopback addresses. A missing or malformed
  // MAILMCP_DATA_KEY stops here too, before the database is touched.
  runtime = loadRuntime(process.env);
  const box = new SecretBox(runtime.dataKey);
  started = await openDatabase({
    dataDir: runtime.dataDir,
    box,
    accountsFile: runtime.accountsFile,
    env: process.env,
  });
  registry = new Registry({
    db: started.db,
    box,
    publicUrl: runtime.publicUrl,
    clock: Date.now,
    logError: (err) => {
      stderrChangeErrorLogger({ event: 'change_error', error: errorClass(err) });
    },
  });
} catch (err) {
  const message = err instanceof Error ? err.message : 'unknown error';
  process.stderr.write(`mailmcp: cannot start: ${message}\n`);
  process.exit(1);
}

const { host, port, debug } = runtime;
const { db } = started;
const accountCount = registry.current().accounts.length;
if (started.imported > 0) {
  stderrStartupLogger({ event: 'accounts_imported', accounts: started.imported });
}
if (started.leftoverFile) stderrStartupLogger({ event: 'accounts_file_ignored' });
if (accountCount === 0) stderrStartupLogger({ event: 'no_accounts' });

const store = new Store(db);
const current = () => registry.current();
const pool = new ImapPool(tlsConnector(registry.passwordFor, debug));
const depsFor = mailAccess(pool, tlsSmtpSender(registry.passwordFor, debug), stderrLogger);

const tokens = new TokenService(store, Date.now, stderrAuthLogger);
const flow = new AuthorizationFlow({
  publicUrl: runtime.publicUrl,
  // The same snapshot as the app's: the flow accepts exactly the resources the app serves.
  endpointFor: endpointLookup(current),
  cimd: new CimdResolver(fetch, Date.now),
  tokens,
  limiter: new LoginLimiter(store, Date.now),
  store,
  passwordHash: runtime.passwordHash,
  totpSecret: runtime.totpSecret,
  clock: Date.now,
  log: stderrAuthLogger,
});
const { app, snapshotChanged } = createApp({
  publicUrl: runtime.publicUrl,
  current,
  depsFor,
  oauth: {
    flow,
    tokens,
    behindProxy: runtime.behindProxy,
    remoteAddress: (c) => getConnInfo(c).remote.address,
  },
  logError: stderrHttpErrorLogger,
});
registry.onChange((change) => {
  for (const key of goneConnectionKeys(change.previous, change.current)) pool.retire(key);
  snapshotChanged();
});

const backupFile = backupPath(runtime.dataDir);
const backups = new BackupSchedule({
  write: () => {
    writeBackup(db, backupFile);
  },
  logError: (err) => {
    stderrBackupLogger({ event: 'backup_failed', error: errorClass(err) });
  },
});
// A listener of its own, so a failure of the one above cannot skip it.
registry.onChange(() => {
  backups.changed();
});
backups.start();

const pruneTimer = setInterval(() => {
  store.pruneTokens(Date.now() - PRUNE_AFTER_MS);
}, PRUNE_INTERVAL_MS);
pruneTimer.unref();

const publicOrigin = runtime.publicUrl.origin;
const server = serve({ fetch: app.fetch, hostname: host, port }, () => {
  process.stderr.write(
    `mailmcp: listening on ${host}:${String(port)}, public URL ${publicOrigin} (${String(accountCount)} accounts)${debug ? ' (protocol debug log on: mail content is printed)' : ''}\n`,
  );
});
server.on('error', (err: Error) => {
  const { code, name } = errorClass(err);
  process.stderr.write(`mailmcp: cannot listen on ${host}:${String(port)}: ${code ?? name}\n`);
  process.exit(1);
});

let stopping = false;
const shutdown = (): void => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => {
    // A request that hangs must not cost the backup of the last change.
    backups.stop();
    process.exit(1);
  }, SHUTDOWN_GRACE_MS).unref();
  const httpClosed = new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  clearInterval(pruneTimer);
  void Promise.all([httpClosed, pool.closeAll()]).then(() => {
    // Only now: a request that was still open may have changed something.
    backups.stop();
    // The store, the registry and the backup share this one handle.
    db.close();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
