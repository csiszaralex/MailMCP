import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import { MCP_PATH, resourceUrls } from '../src/auth/resources.js';
import { MailError } from '../src/errors.js';
import { ImapPool } from '../src/imap/pool.js';
import { stderrLogger } from '../src/log.js';
import { ImapMailProvider } from '../src/mail/imap-provider.js';
import { ImapMailWriter } from '../src/mail/imap-writer.js';
import type { ToolDeps } from '../src/server.js';
import {
  connectAs,
  GREENMAIL_PASSWORD,
  greenMailAccounts,
  plainSmtpSend,
  WRITE_MAILBOXES,
} from '../tests/integration/greenmail-client.js';
import { accessTokenFor, createTestApp } from '../tests/unit/auth-fixture.js';
import {
  type Command,
  type Memory,
  type Ready,
  type Report,
  SAMPLE_INTERVAL_MS,
  type ServerArgs,
} from './attachment-memory-protocol.js';

/**
 * The measured process of measure-attachment-memory.ts: the real HTTP app over a real local socket,
 * wired as src/main.ts wires it (ImapPool, ImapMailProvider, ImapMailWriter, createApp with the
 * OAuth gate), but with plaintext IMAP and SMTP to GreenMail (plainSmtpSend) and the in-memory auth
 * of createTestApp. Both accounts are at the send level, so the write tools exist. It runs nothing
 * else, so its memory is the server's memory.
 */

const [host = '', imapPort = '', smtpPort = ''] = process.argv.slice(2) as Partial<ServerArgs>;
// The accounts startGreenMail builds, so the parent's message ids name these accounts.
const { account, bob } = greenMailAccounts(host, Number(imapPort), Number(smtpPort));
// GreenMail has no SPECIAL-USE flags; the parent creates these folders (seedMails).
const accounts = [account, bob].map((a) => ({
  ...a,
  level: 'send' as const,
  mailboxes: WRITE_MAILBOXES,
}));
// One pool for every account, as in main.ts: one IMAP connection per account.
const pool = new ImapPool(connectAs(GREENMAIL_PASSWORD));
const providers = new Map(accounts.map((a) => [a.key, new ImapMailProvider(a, pool)]));
const writers = new Map(
  [...providers].map(([key, p]) => [key, new ImapMailWriter(p.account, pool, p, plainSmtpSend)]),
);
function lookup<T>(map: Map<string, T>, key: string): T {
  const found = map.get(key);
  if (found === undefined) throw new MailError('unknown_account', 'Unknown account.');
  return found;
}
const deps: ToolDeps = {
  providerFor: (key) => lookup(providers, key),
  writerFor: (key) => lookup(writers, key),
  log: stderrLogger,
};

function memory(): Memory {
  const { rss, heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapTotal, heapUsed, external, arrayBuffers };
}

let sampledMax = memory();
function sample(): void {
  const now = memory();
  sampledMax = {
    rss: Math.max(sampledMax.rss, now.rss),
    heapTotal: Math.max(sampledMax.heapTotal, now.heapTotal),
    heapUsed: Math.max(sampledMax.heapUsed, now.heapUsed),
    external: Math.max(sampledMax.external, now.external),
    arrayBuffers: Math.max(sampledMax.arrayBuffers, now.arrayBuffers),
  };
}
const sampler = setInterval(sample, SAMPLE_INTERVAL_MS);

function report(): Report {
  sample();
  return {
    type: 'report',
    current: memory(),
    sampledMax,
    maxRssKiB: process.resourceUsage().maxRSS,
  };
}

function send(message: Ready | Report): void {
  if (process.send === undefined) throw new Error('run me through measure-attachment-memory.ts');
  process.send(message);
}

let app: Hono | undefined;
const server = serve({
  fetch: (request) => app?.fetch(request) ?? new Response('starting', { status: 503 }),
  hostname: '127.0.0.1',
  port: 0,
});
server.on('listening', () => {
  const { port } = server.address() as AddressInfo;
  const publicUrl = new URL(`http://127.0.0.1:${String(port)}`);
  const test = createTestApp(publicUrl, accounts, deps);
  app = test.app;
  const resource =
    resourceUrls(
      publicUrl,
      accounts.map((a) => a.id),
    ).get(MCP_PATH) ?? '';
  send({ type: 'ready', port, token: accessTokenFor(test.tokens, resource) });
});

process.on('message', (command: Command) => {
  switch (command) {
    case 'baseline':
      globalThis.gc?.();
      globalThis.gc?.();
      sampledMax = memory();
      send(report());
      break;
    case 'report':
      send(report());
      break;
    case 'exit':
      clearInterval(sampler);
      server.close();
      void pool.closeAll().then(() => process.exit(0));
      break;
  }
});
