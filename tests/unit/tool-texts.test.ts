import { afterEach, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { buildMcpServer, type ToolDeps } from '../../src/server.js';
import type { Account } from '../../src/config/types.js';

// claude.ai ties "Always allow" to the tool name, its description and the descriptions of its
// top-level parameters (D75), so a change to any of these texts has to be intentional.

const FIRST = {
  id: 'a',
  address: 'a@example.org',
  provider: 'imap',
  level: 'send',
  description: 'Bookings and guests',
} as Account;
const SECOND = { id: 'b', address: 'b@example.org', provider: 'imap', level: 'send' } as Account;

/** Listing the tools reaches neither the mail layer nor the log. */
const unused = (): never => {
  throw new Error('listing the tools calls no dependency');
};
const deps: ToolDeps = { providerFor: unused, writerFor: unused, log: unused };

const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

/** The texts of every tool an endpoint lists; with a scoped id, of that per-account endpoint. */
async function texts(accounts: Account[], scopedAccountId?: string) {
  const server = buildMcpServer({ accounts, scopedAccountId }, deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  clients.push(client);
  const { tools } = await client.listTools();
  return tools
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

type Texts = Awaited<ReturnType<typeof texts>>;

/** The entries of `all` for the tools that `kept` lists. */
function sameTools(all: Texts, kept: Texts): Texts {
  const names = new Set(kept.map((t) => t.name));
  return all.filter((t) => names.has(t.name));
}

describe('tool texts (D75)', () => {
  it('pins every text of a single-account endpoint', async () => {
    const listed = await texts([FIRST], 'a');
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
    const original = await texts([FIRST], 'a');
    const changed = await texts([{ ...FIRST, level: 'read', description: 'Invoices' }], 'a');
    expect(changed).toHaveLength(8);
    expect(changed).toEqual(sameTools(original, changed));
  });
});
