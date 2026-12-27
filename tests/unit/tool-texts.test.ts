import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { Client, InMemoryTransport, type Tool } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { buildMcpServer, type ToolDeps } from '../../src/server.js';
import type { AccountFilter } from '../../src/config/snapshot.js';
import type { Account } from '../../src/config/types.js';
import { withUnlistedAccount } from '../../src/tools/scope.js';
import { accountNamed, scopeOf } from './account-fixture.js';
import { ruleFrom } from './config-row-fixture.js';

// claude.ai ties "Always allow" to the tool name, its description and the descriptions of its
// top-level parameters (D75), so a change to any of these texts has to be intentional.

const FIRST = accountNamed('a', {
  key: 'k1',
  level: 'send',
  description: 'Bookings and guests',
});
const SECOND = accountNamed('b', { key: 'k2', level: 'send' });

/** They accept an account without listing it, whatever the endpoint (withUnlistedAccount). */
const ID_TOOLS = [
  'delete_draft',
  'download_attachment',
  'forward',
  'get_draft',
  'get_message',
  'get_thread',
  'mark_spam',
  'reply',
  'trash',
  'unmark_spam',
  'untrash',
  'update_draft',
  'update_labels',
];

/** Listing the tools reaches neither the mail layer nor the log. */
const unused = (): never => {
  throw new Error('listing the tools calls no dependency');
};
const deps: ToolDeps = { providerFor: unused, writerFor: unused, log: unused };

const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

async function toolsOf(server: McpServer): Promise<Tool[]> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  clients.push(client);
  return (await client.listTools()).tools;
}

/** Every tool the endpoint called `name` lists; without a name, the built-in /mcp. */
async function listTools(accounts: Account[], name?: string): Promise<Tool[]> {
  const server = buildMcpServer(scopeOf(accounts, name), deps);
  return toolsOf(server);
}

/** The texts of the same tools. */
async function texts(accounts: Account[], name?: string) {
  return (await listTools(accounts, name))
    .map(({ name, title, description, inputSchema }) => ({
      name,
      title,
      description,
      params: Object.fromEntries(
        Object.entries(inputSchema.properties ?? {}).map(([param, schema]) => [
          param,
          typeof schema === 'object' && schema !== null && 'description' in schema
            ? schema.description
            : undefined,
        ]),
      ),
    }))
    .sort((x, y) => x.name.localeCompare(y.name));
}

/** The schema as z.object lists it when the tool has no account field. */
function withoutAccount(schema: Tool['inputSchema']): Tool['inputSchema'] {
  const { properties, required } = schema;
  const kept = required?.filter((name) => name !== 'account') ?? [];
  // Rebuilt in the order of the original keys; z.object leaves out an empty required.
  return Object.fromEntries(
    Object.entries(schema).flatMap(([key, value]) => {
      if (key === 'properties') {
        const fields = Object.entries(properties ?? {}).filter(([name]) => name !== 'account');
        return [[key, Object.fromEntries(fields)]];
      }
      if (key === 'required') return kept.length === 0 ? [] : [[key, kept]];
      return [[key, value]];
    }),
  ) as Tool['inputSchema'];
}

type Texts = Awaited<ReturnType<typeof texts>>;

/** The entries of `all` for the tools that `kept` lists. */
function sameTools(all: Texts, kept: Texts): Texts {
  const names = new Set(kept.map((t) => t.name));
  return all.filter((t) => names.has(t.name));
}

describe('tool texts (D75)', () => {
  it('pins every text of a single-account endpoint', async () => {
    const listed = await texts([FIRST], 'Office');
    expect(listed).toHaveLength(20);
    expect(listed).toMatchSnapshot();
  });

  it('pins every text of the shared endpoint', async () => {
    const listed = await texts([FIRST, SECOND]);
    expect(listed).toHaveLength(20);
    expect(listed).toMatchSnapshot();
  });

  it('keeps every text when level, address, provider or description of an account changes', async () => {
    const changed: Account = {
      ...SECOND,
      level: 'draft',
      address: 'other@example.com',
      provider: 'gmail',
      description: 'Invoices',
    };
    expect(await texts([FIRST, changed])).toEqual(await texts([FIRST, SECOND]));
  });

  it('lists the same tools whatever filter an account has', async () => {
    const filters = new Map<string, AccountFilter>([
      [FIRST.key, { kind: 'broken' }],
      [SECOND.key, { kind: 'rules', rules: [ruleFrom('bob')] }],
    ]);
    for (const [accounts, name] of [
      [[FIRST, SECOND], undefined],
      [[FIRST], 'Office'],
    ] as const) {
      const filtered = await toolsOf(buildMcpServer(scopeOf(accounts, name, filters), deps));
      expect(filtered).toEqual(await listTools([...accounts], name));
    }
  });

  it('keeps the texts of the tools that remain when a level drops', async () => {
    const original = await texts([FIRST, SECOND]);
    const lowered = await texts([
      { ...FIRST, level: 'read' },
      { ...SECOND, level: 'read' },
    ]);
    expect(lowered).toHaveLength(8);
    expect(lowered).toEqual(sameTools(original, lowered));
  });

  it('keeps the texts of a single-account endpoint when level or description changes', async () => {
    const original = await texts([FIRST], 'Office');
    const changed = await texts([{ ...FIRST, level: 'read', description: 'Invoices' }], 'Office');
    expect(changed).toHaveLength(8);
    expect(changed).toEqual(sameTools(original, changed));
  });

  it('lists the input schemas of a single-account endpoint as a plain z.object without account', async () => {
    // The built-in endpoint makes the schema of every account-taking tool with z.object, with
    // account as the last field. The other tools must list the same on both.
    const builtIn = await listTools([FIRST]);
    const single = await listTools([FIRST], 'Office');
    // Strings, so that the order of the keys counts too.
    expect(single.map((t) => [t.name, JSON.stringify(t.inputSchema)])).toEqual(
      builtIn.map((t) => [t.name, JSON.stringify(withoutAccount(t.inputSchema))]),
    );
  });

  it('lists the tools that work from an id without account, the same on every endpoint', async () => {
    const schemas = async (accounts: Account[], name?: string) =>
      (await listTools(accounts, name))
        .filter((t) => ID_TOOLS.includes(t.name))
        .map((t) => [t.name, JSON.stringify(t.inputSchema)]);
    const single = await schemas([FIRST], 'Office');
    expect(single.map(([name]) => name).sort()).toEqual(ID_TOOLS);
    for (const [name, schema] of single) expect(schema, name).not.toContain('"account"');
    expect(await schemas([FIRST])).toEqual(single);
    expect(await schemas([FIRST, SECOND])).toEqual(single);
    expect(await schemas([FIRST, SECOND], 'Office')).toEqual(single);
  });

  it('lists withUnlistedAccount exactly as z.object of the same fields', async () => {
    const fields = {
      needed: z.string().describe('Needed.'),
      size: z.int().min(1).default(20),
      extra: z.array(z.email()).optional(),
    };
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const answer = () => ({ content: [] });
    server.registerTool('plain', { inputSchema: z.object(fields) }, answer);
    server.registerTool('unlisted', { inputSchema: withUnlistedAccount(fields) }, answer);
    server.registerTool('plain_empty', { inputSchema: z.object({}) }, answer);
    server.registerTool('unlisted_empty', { inputSchema: withUnlistedAccount({}) }, answer);
    const [plain, unlisted, plainEmpty, unlistedEmpty] = (await toolsOf(server)).map((t) =>
      JSON.stringify(t.inputSchema),
    );
    expect(plain).toContain('needed');
    expect(unlisted).toBe(plain);
    expect(unlistedEmpty).toBe(plainEmpty);
  });
});
