import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServerFactory, READ_ONLY_TOOLS } from './mcp-server.factory';

describe('McpServerFactory: readOnlyHint', () => {
  it('marca como solo lectura exactamente las tools de READ_ONLY_TOOLS', async () => {
    // Listar tools no usa los services, asi que alcanza con instanciar sin ellos.
    const factory = new (McpServerFactory as any)() as McpServerFactory;
    const server = factory.build('user-1');
    const client = new Client({ name: 'test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);

    const { tools } = await client.listTools();
    const marked = tools
      .filter((t) => t.annotations?.readOnlyHint)
      .map((t) => t.name);

    expect(marked.sort()).toEqual([...READ_ONLY_TOOLS].sort());
    await client.close();
  });
});
