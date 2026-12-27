import * as z from 'zod';
import { YAMLError } from 'yaml';
import { parseYamlText } from '../boundary.js';
import { MailError } from '../errors.js';
import { configFileSchema } from './schema.js';
import type { Account, Config, ServerAddress } from './types.js';

export const GMAIL_IMAP: ServerAddress = { host: 'imap.gmail.com', port: 993 };
export const GMAIL_SMTP: ServerAddress = { host: 'smtp.gmail.com', port: 465 };

export function passwordEnvName(accountId: string): string {
  return `MAILMCP_PASSWORD_${accountId.toUpperCase().replaceAll('-', '_')}`;
}

function invalid(details: string): MailError {
  return new MailError('config_invalid', `accounts.yaml is invalid:\n${details}`);
}

/** The YAML error's code and position only: its message quotes the line, which may hold an address. */
function yamlErrorText(err: Error | undefined): string {
  if (!(err instanceof YAMLError)) return 'YAML could not be parsed';
  const pos = err.linePos?.[0];
  const where = pos === undefined ? '' : ` at line ${String(pos.line)}, column ${String(pos.col)}`;
  return `YAML syntax error ${err.code}${where}`;
}

export function loadConfig(
  yamlText: string,
  env: Readonly<Record<string, string | undefined>>,
): Config {
  let raw;
  try {
    raw = parseYamlText(yamlText);
  } catch (err) {
    throw invalid(yamlErrorText(err instanceof Error ? err : undefined));
  }

  const parsed = configFileSchema.safeParse(raw);
  if (!parsed.success) throw invalid(z.prettifyError(parsed.error));

  const problems: string[] = [];
  const seen = new Set<string>();
  const accounts: Account[] = [];
  const passwords = new Map<string, string>();

  for (const entry of parsed.data.accounts) {
    if (seen.has(entry.id)) problems.push(`duplicate account id "${entry.id}"`);
    seen.add(entry.id);
    // The id becomes the account's key, and the admin has its form for a new account at that path.
    if (entry.id === 'new') problems.push('account id "new" is reserved, choose another one');

    const envName = passwordEnvName(entry.id);
    const password = env[envName];
    if (password === undefined || password === '') {
      problems.push(`missing password: set ${envName} for account "${entry.id}"`);
      continue;
    }

    accounts.push({
      key: entry.id,
      connectionKey: entry.id,
      id: entry.id,
      name: entry.id,
      address: entry.address,
      username: entry.username ?? entry.address,
      provider: entry.provider,
      auth: 'password',
      level: entry.level,
      askBeforeSend: true,
      signature: entry.signature,
      description: entry.description,
      imap: entry.provider === 'gmail' ? GMAIL_IMAP : entry.imap,
      smtp: entry.provider === 'gmail' ? GMAIL_SMTP : entry.smtp,
      mailboxes: entry.mailboxes ?? {},
    });
    passwords.set(entry.id, password);
  }

  if (problems.length > 0) throw invalid(`- ${problems.join('\n- ')}`);
  const passwordFor = (account: Account): string => {
    const password = passwords.get(account.key);
    // Without the key: ImapPool puts this text into an error the model reads.
    if (password === undefined) throw new Error('No password is stored for this account.');
    return password;
  };
  return { accounts, passwordFor };
}
