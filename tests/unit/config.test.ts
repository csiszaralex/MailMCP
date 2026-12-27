import { describe, expect, it } from 'vitest';
import { loadConfig, passwordEnvName } from '../../src/config/load.js';
import { DESCRIPTION_MAX_CHARS } from '../../src/config/schema.js';
import { MailError } from '../../src/errors.js';
import { testAccount } from './account-fixture.js';

const VALID = `
owner: alex
accounts:
  - id: personal
    address: personal@example.com
    provider: gmail
    level: send
    signature: |
      Cheers
  - id: work-box
    address: info@example.org
    username: info
    provider: imap
    imap: { host: mail.example.org, port: 993 }
    smtp: { host: mail.example.org, port: 465 }
    level: draft
    mailboxes: { junk: Spam }
`;

const ENV = { MAILMCP_PASSWORD_PERSONAL: 'p1', MAILMCP_PASSWORD_WORK_BOX: 'p2' };

function expectConfigError(run: () => void, fragment: string): void {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(MailError);
    if (err instanceof MailError) {
      expect(err.code).toBe('config_invalid');
      expect(err.message).toContain(fragment);
    }
    return;
  }
  throw new Error('expected loadConfig to throw');
}

describe('passwordEnvName', () => {
  it('upper-cases the id and replaces dashes', () => {
    expect(passwordEnvName('work-box')).toBe('MAILMCP_PASSWORD_WORK_BOX');
  });
});

describe('loadConfig', () => {
  it('loads an archive mailbox override', () => {
    const yaml = VALID.replace('{ junk: Spam }', '{ archive: Archive }');
    expect(loadConfig(yaml, ENV).accounts[1]?.mailboxes.archive).toBe('Archive');
  });

  it('fills Gmail endpoints and defaults the username to the address', () => {
    const config = loadConfig(VALID, ENV);
    const personal = config.accounts[0];
    expect(personal?.imap).toEqual({ host: 'imap.gmail.com', port: 993 });
    expect(personal?.smtp).toEqual({ host: 'smtp.gmail.com', port: 465 });
    expect(personal?.username).toBe('personal@example.com');
    expect(personal).not.toHaveProperty('password');
    expect(JSON.stringify(config.accounts)).not.toContain('p1');
    expect(personal?.signature).toBe('Cheers\n');
  });

  it('accepts a file with or without owner', () => {
    const without = loadConfig(VALID.replace('owner: alex\n', ''), ENV);
    const withOwner = loadConfig(VALID, ENV);
    expect(without.accounts).toEqual(withOwner.accounts);
    expect(withOwner).not.toHaveProperty('owner');
    expect(withOwner.accounts[0]).not.toHaveProperty('owner');
  });

  it('takes the key, the connection key and the name from the YAML id, and asks before sending', () => {
    for (const account of loadConfig(VALID, ENV).accounts) {
      const { key, connectionKey, name, askBeforeSend, auth } = account;
      expect({ key, connectionKey, name, askBeforeSend, auth }).toEqual({
        key: account.id,
        connectionKey: account.id,
        name: account.id,
        askBeforeSend: true,
        auth: 'password',
      });
    }
  });

  it('loads an account description, and none when it is left out (D52)', () => {
    const yaml = VALID.replace(
      '    level: draft\n',
      '    level: draft\n    description: Bookings and guests\n',
    );
    const config = loadConfig(yaml, ENV);
    expect(config.accounts[1]?.description).toBe('Bookings and guests');
    expect(config.accounts[0]?.description).toBeUndefined();
  });

  it('rejects a description of more than one line or over the limit', () => {
    const multiLine = VALID.replace(
      '    level: draft\n',
      '    level: draft\n    description: "Bookings\\nand guests"\n',
    );
    expectConfigError(() => loadConfig(multiLine, ENV), 'description must be one line');
    const separator = multiLine.replace('\\nand', '\\u2028and');
    expectConfigError(() => loadConfig(separator, ENV), 'description must be one line');
    const long = VALID.replace(
      '    level: draft\n',
      `    level: draft\n    description: ${'x'.repeat(DESCRIPTION_MAX_CHARS + 1)}\n`,
    );
    expectConfigError(() => loadConfig(long, ENV), 'description');
    const atLimit = VALID.replace(
      '    level: draft\n',
      `    level: draft\n    description: ${'x'.repeat(DESCRIPTION_MAX_CHARS)}\n`,
    );
    expect(loadConfig(atLimit, ENV).accounts[1]?.description).toHaveLength(DESCRIPTION_MAX_CHARS);
  });

  it('keeps passwords in a lookup apart from the accounts', () => {
    const config = loadConfig(VALID, ENV);
    expect(config.accounts.map((a) => config.passwordFor(a))).toEqual(['p1', 'p2']);
    expect(() => config.passwordFor(testAccount({ key: 'nope' }))).toThrow(
      /^No password is stored for this account\.$/,
    );
  });

  it('keeps explicit IMAP settings, username and mailbox overrides', () => {
    const work = loadConfig(VALID, ENV).accounts[1];
    expect(work?.imap).toEqual({ host: 'mail.example.org', port: 993 });
    expect(work?.username).toBe('info');
    expect(work?.mailboxes).toEqual({ junk: 'Spam' });
    expect(work?.level).toBe('draft');
  });

  it('names the missing password variable', () => {
    expectConfigError(
      () => loadConfig(VALID, { MAILMCP_PASSWORD_PERSONAL: 'p1' }),
      'MAILMCP_PASSWORD_WORK_BOX',
    );
  });

  it('treats an empty password as missing', () => {
    expectConfigError(
      () => loadConfig(VALID, { ...ENV, MAILMCP_PASSWORD_PERSONAL: '' }),
      'MAILMCP_PASSWORD_PERSONAL',
    );
  });

  it('rejects duplicate ids', () => {
    const yaml = `
owner: alex
accounts:
  - { id: a, address: a@example.com, provider: gmail, level: read }
  - { id: a, address: b@example.com, provider: gmail, level: read }
`;
    expectConfigError(
      () => loadConfig(yaml, { MAILMCP_PASSWORD_A: 'x' }),
      'duplicate account id "a"',
    );
  });

  it('rejects the id "new", the path of the admin form for a new account', () => {
    const yaml = 'accounts: [{ id: new, address: me@example.com, provider: gmail, level: read }]';
    expect(() => loadConfig(yaml, { MAILMCP_PASSWORD_NEW: 'secret' })).toThrow(
      'account id "new" is reserved',
    );
  });

  it('rejects an id that cannot be used in a URL', () => {
    const yaml = `
owner: alex
accounts:
  - { id: Work_Box, address: a@example.com, provider: gmail, level: read }
`;
    expectConfigError(() => loadConfig(yaml, {}), 'id');
  });

  it('rejects a username or host with a line break', () => {
    const username = VALID.replace('username: info', 'username: "info\\r\\nA1 LOGOUT"');
    expectConfigError(() => loadConfig(username, ENV), 'username must be one line');
    const host = VALID.replace('imap: { host: mail', 'imap: { host: "mail\\nx", port: 993 } #');
    expectConfigError(() => loadConfig(host, ENV), 'host must not contain spaces');
  });

  it('rejects unknown keys', () => {
    const yaml = `
owner: alex
accounts:
  - { id: a, address: a@example.com, provider: gmail, level: read, tls: false }
`;
    expectConfigError(() => loadConfig(yaml, { MAILMCP_PASSWORD_A: 'x' }), 'tls');
  });

  it('requires imap and smtp for generic IMAP accounts', () => {
    const yaml = `
owner: alex
accounts:
  - { id: a, address: a@example.org, provider: imap, level: read }
`;
    expectConfigError(() => loadConfig(yaml, { MAILMCP_PASSWORD_A: 'x' }), 'imap');
  });

  it('reports YAML syntax errors as config errors', () => {
    expectConfigError(() => loadConfig('owner: [unclosed', {}), 'accounts.yaml');
  });

  it('names the YAML error position without echoing the config line', () => {
    const yaml = 'owner: alex\naccounts:\n  - id: a\n    address: [secret@example.org\n';
    expectConfigError(() => loadConfig(yaml, {}), 'line 5, column 1');
    try {
      loadConfig(yaml, {});
    } catch (err) {
      expect(err instanceof Error ? err.message : '').not.toContain('secret');
    }
  });
});
