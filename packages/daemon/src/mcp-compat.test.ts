/**
 * Part 3 feature 121: protocol versions. Fake servers answer the SDK's real
 * Client over an in-process transport: an old one (2024-11-05), a current one
 * (2025-11-25), one that names a version nobody knows, and a modern-only one
 * that refuses `initialize` the way 2026-07-28 says it should.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import {
  UNSUPPORTED_PROTOCOL_VERSION_CODE,
  explainVersionRefusal,
  isProtocolVersion,
  protocolEra,
  sdkProtocolVersions,
  supportedVersionsFromError,
  versionsIn,
  watchProtocolVersion,
} from './mcp-compat';
import { IntegrationHealthStore, probeMcpServer } from './integrations';
import { McpHub, type McpClientLike } from './mcp-guy';

type Message = { jsonrpc: '2.0'; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

/** A server end that answers initialize and tools/list, as a server of `mode` would. */
class FakeServerTransport {
  onmessage?: (message: Message) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  constructor(private readonly mode: { version?: string; refuse?: { code: number; message: string; data?: unknown } }) {}
  async start(): Promise<void> {}
  async close(): Promise<void> {
    this.onclose?.();
  }
  async send(message: Message): Promise<void> {
    const reply = (body: Partial<Message>) => queueMicrotask(() => this.onmessage?.({ jsonrpc: '2.0', id: message.id, ...body } as Message));
    if (message.method === 'initialize') {
      if (this.mode.refuse) return reply({ error: this.mode.refuse });
      return reply({ result: { protocolVersion: this.mode.version, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } });
    }
    if (message.method === 'tools/list') return reply({ result: { tools: [{ name: 'fake_read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] } });
  }
}

async function connect(mode: ConstructorParameters<typeof FakeServerTransport>[0]): Promise<McpClientLike> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js') as {
    Client: new (info: object, options: object) => McpClientLike & { connect(t: unknown): Promise<void> };
  };
  const transport = new FakeServerTransport(mode) as FakeServerTransport & { setProtocolVersion?: (v: string) => void };
  const heard = watchProtocolVersion(transport, 'stdio');
  const client = new Client({ name: 'test', version: '0' }, { capabilities: {} });
  await client.connect(transport);
  return Object.assign(client, { negotiatedProtocol: heard });
}

describe('protocol versions (feature 121)', () => {
  it('knows which revisions are dates and which era each is', () => {
    assert.ok(isProtocolVersion('2025-11-25'));
    assert.ok(!isProtocolVersion('2025-1-25'));
    assert.ok(!isProtocolVersion('2025-11-2x'));
    assert.equal(protocolEra('2024-11-05'), 'legacy');
    assert.equal(protocolEra('2025-11-25'), 'legacy');
    assert.equal(protocolEra('2026-07-28'), 'modern');
    assert.equal(protocolEra('latest'), 'unknown');
    assert.deepEqual(versionsIn('supports 2026-07-28 and 2025-11-25, not 12026-07-281'), ['2026-07-28', '2025-11-25']);
  });

  it('reads the SDK list, which today stops at the handshake revisions', () => {
    const list = sdkProtocolVersions();
    assert.ok(list.includes('2025-11-25'));
    assert.ok(list.includes('2024-11-05'));
    assert.ok(list.every((v) => protocolEra(v) === 'legacy'), 'if this fails the SDK gained a modern revision: see docs/MCP-SPEC-STATUS.md');
  });

  it('an old server keeps working, and its revision is recorded', async () => {
    const client = await connect({ version: '2024-11-05' });
    assert.deepEqual(client.negotiatedProtocol?.(), { version: '2024-11-05', era: 'legacy', transport: 'stdio' });
    assert.equal((await client.listTools()).tools.length, 1);
    await client.close();
  });

  it('a current server negotiates 2025-11-25', async () => {
    const client = await connect({ version: '2025-11-25' });
    assert.equal(client.negotiatedProtocol?.()?.version, '2025-11-25');
    await client.close();
  });

  it('a server answering with an unknown revision is refused, with the reason', async () => {
    await assert.rejects(connect({ version: '2099-01-01' }), (error: unknown) => {
      const why = explainVersionRefusal(error);
      assert.ok(why !== undefined && why.includes('2099-01-01'), String(why));
      return true;
    });
  });

  it('a modern-only server refusing initialize is explained, not a bare error', async () => {
    const refuse = { code: UNSUPPORTED_PROTOCOL_VERSION_CODE, message: 'Unsupported protocol version', data: { supported: ['2026-07-28'], requested: '2025-11-25' } };
    await assert.rejects(connect({ refuse }), (error: unknown) => {
      assert.deepEqual(supportedVersionsFromError(error), ['2026-07-28']);
      const why = explainVersionRefusal(error) ?? '';
      assert.ok(why.includes('speaks only MCP 2026-07-28'), why);
      assert.ok(why.includes('2025-11-25'), why);
      return true;
    });
    // Same, when the server only names the versions in its message (code implementation-defined).
    const other = explainVersionRefusal({ code: -32601, message: 'initialize is not supported; this server speaks 2026-07-28' });
    assert.ok(other?.includes('2026-07-28'));
  });

  it('an ordinary error is left alone', () => {
    assert.equal(explainVersionRefusal(new Error('ECONNREFUSED')), undefined);
    assert.equal(explainVersionRefusal({ message: 'bad 2025-11-25 field' }), undefined);
  });

  it('the hub records the revision per server, and integrations.json keeps it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-p3-compat-'));
    try {
      const store = new IntegrationHealthStore(path.join(dir, 'integrations.json'));
      const hub = new McpHub([{ name: 'old', command: 'x' }, { name: 'new', command: 'y' }], {
        health: store,
        factory: async (config) => connect({ version: config.name === 'old' ? '2024-11-05' : '2025-11-25' }),
      });
      await hub.init();
      assert.equal(hub.protocolOf('old')?.version, '2024-11-05');
      assert.equal(hub.protocolOf('new')?.version, '2025-11-25');
      const records = store.read();
      assert.equal(records['old']?.protocol?.version, '2024-11-05');
      assert.equal(records['old']?.protocol?.era, 'legacy');
      assert.equal(records['new']?.protocol?.transport, 'stdio');
      await hub.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a probe reports the revision, or why a modern-only server cannot be reached', async () => {
    const ok = await probeMcpServer({ name: 'p', command: 'x' }, { factory: async () => connect({ version: '2025-06-18' }) });
    assert.ok(ok.ok && ok.protocol?.version === '2025-06-18');
    const refuse = { code: UNSUPPORTED_PROTOCOL_VERSION_CODE, message: 'no', data: { supported: ['2026-07-28'] } };
    const bad = await probeMcpServer({ name: 'p', command: 'x' }, { factory: async () => connect({ refuse }) });
    assert.ok(!bad.ok && bad.error.includes('2026-07-28'), JSON.stringify(bad));
  });
});
