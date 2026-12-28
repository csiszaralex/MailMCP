import { serve, type ServerType } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { createAdminApp } from './admin/app.js';
import { labelLister } from './admin/labels.js';
import { CimdResolver } from './auth/cimd.js';
import { CredentialChecker } from './auth/credentials.js';
import { AuthorizationFlow, endpointLookup } from './auth/flow.js';
import { LoginLimiter } from './auth/limiter.js';
import { TokenService } from './auth/tokens.js';
import { Registry } from './config/registry.js';
import { loadRuntime, type RuntimeConfig } from './config/runtime.js';
import { goneConnectionKeys, signedOutConnectionKeys } from './config/snapshot.js';
import { GoogleOAuth } from './google/oauth.js';
import { GoogleTokens } from './google/tokens.js';
import { createApp } from './http/app.js';
import { tlsConnector } from './imap/client.js';
import { SeenLabels } from './filter/seen-labels.js';
import { ImapPool } from './imap/pool.js';
import {
  errorClass,
  stderrAdminLogger,
  stderrAuthLogger,
  stderrBackupLogger,
  stderrChangeErrorLogger,
  stderrFilterLogger,
  stderrGoogleLogger,
  stderrHttpErrorLogger,
  stderrLogger,
  stderrStartupLogger,
} from './log.js';
import { FilterIndex, indexPath } from './filter/index-builder.js';
import { mailAccess } from './mail/access.js';
import { connectImap, ConnectionTester, verifySmtp } from './mail/connection-test.js';
import { credentialLookup } from './mail/credentials.js';
import { tlsSmtpSender } from './smtp/sender.js';
import { BackupSchedule, writeBackup } from './store/backup.js';
import { OwnDrafts } from './store/own-drafts.js';
import { SecretBox } from './store/secret-box.js';
import { openDatabase } from './store/startup.js';
import { backupPath, Store, type LoginSurface } from './store/store.js';

/** How long shutdown waits for open requests and IMAP logouts before it exits anyway. */
const SHUTDOWN_GRACE_MS = 5_000;
/** Old rows are deleted once an hour; an expired token a day after its expiry. */
const PRUNE_INTERVAL_MS = 3_600_000;
const PRUNE_AFTER_MS = 86_400_000;
/** Then a draft nobody wrote again counts as any other mail (D114). */
const OWN_DRAFT_KEPT_MS = 365 * 86_400_000;

function cannotStart(err: Error): never {
  process.stderr.write(`mailmcp: cannot start: ${err.message}\n`);
  process.exit(1);
}

let runtime: RuntimeConfig;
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
  cannotStart(err instanceof Error ? err : new Error('unknown error'));
}

const { host, port, admin, debug, passwordHash, totpSecret, behindProxy, google } = runtime;
const { db } = started;
const accountCount = registry.current().accounts.length;
if (started.imported > 0) {
  stderrStartupLogger({ event: 'accounts_imported', accounts: started.imported });
}
if (started.leftoverFile) stderrStartupLogger({ event: 'accounts_file_ignored' });
if (accountCount === 0) stderrStartupLogger({ event: 'no_accounts' });

const store = new Store(db);
const ownDrafts = new OwnDrafts(db, Date.now);
const current = () => registry.current();
const googleOAuth = google === undefined ? undefined : new GoogleOAuth(google, fetch, Date.now);
const googleTokens = new GoogleTokens({
  oauth: googleOAuth,
  registry,
  adminUrl: admin?.url,
  clock: Date.now,
  log: stderrGoogleLogger,
});
const credentialFor = credentialLookup(registry, googleTokens);
const pool = new ImapPool(tlsConnector(credentialFor, debug));
const filterIndex = new FilterIndex({
  path: indexPath(runtime.dataDir),
  pool,
  clock: Date.now,
  log: stderrFilterLogger,
});
const seenLabels = new SeenLabels();
const depsFor = mailAccess(
  pool,
  tlsSmtpSender(credentialFor, debug),
  stderrLogger,
  ownDrafts,
  Date.now,
  filterIndex,
  seenLabels,
);

/** The same password and TOTP secret on both surfaces, each with its own limiter (D69). */
const credentialsFor = (surface: LoginSurface): CredentialChecker =>
  new CredentialChecker({
    limiter: new LoginLimiter(store, Date.now, surface),
    store,
    passwordHash,
    totpSecret,
    clock: Date.now,
  });
const remoteAddress = (c: Context): string | undefined => getConnInfo(c).remote.address;

const tokens = new TokenService(store, Date.now, stderrAuthLogger);
const flow = new AuthorizationFlow({
  publicUrl: runtime.publicUrl,
  // The same snapshot as the app's: the flow accepts exactly the resources the app serves.
  endpointFor: endpointLookup(current),
  cimd: new CimdResolver(fetch, Date.now),
  tokens,
  credentials: credentialsFor('public'),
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
    behindProxy,
    remoteAddress,
  },
  logError: stderrHttpErrorLogger,
});

// Before any port opens: it reads the static files, and without them the server must not start.
let adminApp;
if (admin !== undefined) {
  try {
    adminApp = createAdminApp({
      adminUrl: admin.url,
      credentials: credentialsFor('admin'),
      clock: Date.now,
      registry,
      tokens,
      tester: new ConnectionTester({ connectImap, verifySmtp, clock: Date.now }),
      credentialFor,
      google: googleOAuth,
      filterIndex,
      labelsOf: labelLister(pool, seenLabels),
      seenLabels,
      behindProxy,
      remoteAddress,
      log: stderrAdminLogger,
      logError: stderrHttpErrorLogger,
    });
  } catch (err) {
    cannotStart(err instanceof Error ? err : new Error('unknown error'));
  }
}

registry.onChange((change) => {
  for (const key of goneConnectionKeys(change.previous, change.current)) {
    pool.retire(key);
    googleTokens.forget(key);
  }
  for (const key of signedOutConnectionKeys(change.previous, change.current)) pool.retire(key);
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
registry.onChange((change) => {
  filterIndex.sync(change.current);
});
filterIndex.sync(registry.current());

const pruneTimer = setInterval(() => {
  store.pruneTokens(Date.now() - PRUNE_AFTER_MS);
  ownDrafts.prune(Date.now() - OWN_DRAFT_KEPT_MS);
}, PRUNE_INTERVAL_MS);
pruneTimer.unref();

/** Opens a port. The process stops if it cannot, so a missing admin port does not go unnoticed. */
function listen(
  fetchApp: Parameters<typeof serve>[0]['fetch'],
  onPort: number,
  opened: (address: string) => string,
): ServerType {
  const address = `${host}:${String(onPort)}`;
  const server = serve({ fetch: fetchApp, hostname: host, port: onPort }, () => {
    process.stderr.write(`mailmcp: ${opened(address)}\n`);
  });
  server.on('error', (err: Error) => {
    const { code, name } = errorClass(err);
    process.stderr.write(`mailmcp: cannot listen on ${address}: ${code ?? name}\n`);
    process.exit(1);
  });
  return server;
}

const publicOrigin = runtime.publicUrl.origin;
const servers = [
  listen(
    app.fetch,
    port,
    (address) =>
      `listening on ${address}, public URL ${publicOrigin} (${String(accountCount)} accounts)${debug ? ' (protocol debug log on: mail content is printed)' : ''}`,
  ),
];
if (admin !== undefined && adminApp !== undefined) {
  servers.push(
    listen(
      adminApp.fetch,
      admin.port,
      (address) => `admin interface listening on ${address}, URL ${admin.url.origin}`,
    ),
  );
}

let stopping = false;
const shutdown = (): void => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => {
    // A request that hangs must not cost the backup of the last change.
    backups.stop();
    process.exit(1);
  }, SHUTDOWN_GRACE_MS).unref();
  const httpClosed = servers.map(
    (server) =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  clearInterval(pruneTimer);
  // The build stops after its running batch, which still needs the pool.
  const mailClosed = filterIndex.close().then(() => pool.closeAll());
  void Promise.all([...httpClosed, mailClosed]).then(() => {
    // Only now: a request that was still open may have changed something.
    backups.stop();
    // The store, the registry and the backup share this one handle.
    db.close();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
