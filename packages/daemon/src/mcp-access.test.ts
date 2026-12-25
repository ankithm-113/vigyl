/**
 * Part 3 feature 125: mcp_access, which roles may use which MCP server. The
 * hub refuses before the server is called; the config schema rejects bad roles.
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { McpAccessConfigSchema, checkMcpAccess } from './mcp-access';
import { McpAccessError, McpHub, type McpClientLike } from './mcp-guy';

describe('mcp_access (feature 125)', () => {
  const access = McpAccessConfigSchema.parse({
    enabled: true,
    servers: { prod_db: { roles: ['owner', 'admin'] }, grafana: { roles: ['owner', 'admin', 'member', 'viewer'] } },
  });

  it('off or absent allows everything', () => {
    assert.deepEqual(checkMcpAccess(undefined, 'prod_db', 'viewer'), { allowed: true });
    assert.deepEqual(checkMcpAccess(McpAccessConfigSchema.parse({}), 'prod_db', 'viewer'), { allowed: true });
  });

  it('a listed server is open only to its roles', () => {
    assert.equal(checkMcpAccess(access, 'prod_db', 'admin').allowed, true);
    const refused = checkMcpAccess(access, 'prod_db', 'member');
    assert.equal(refused.allowed, false);
    assert.ok(!refused.allowed && refused.reason.includes('owner, admin') && refused.reason.includes('member'));
    assert.equal(checkMcpAccess(access, 'prod_db', 'api').allowed, false, 'an API key is not a person with a role');
    assert.equal(checkMcpAccess(access, 'grafana', 'viewer').allowed, true);
  });

  it('an unlisted server follows default; deny fails closed', () => {
    assert.equal(checkMcpAccess(access, 'other', 'viewer').allowed, true);
    const strict = McpAccessConfigSchema.parse({ enabled: true, default: 'deny', servers: { grafana: { roles: ['member'] } } });
    assert.equal(checkMcpAccess(strict, 'other', 'owner').allowed, false);
    assert.equal(checkMcpAccess(strict, 'grafana', 'member').allowed, true);
  });

  it('a server name that is an Object prototype key is not a rule', () => {
    const strict = McpAccessConfigSchema.parse({ enabled: true, default: 'deny', servers: {} });
    assert.equal(checkMcpAccess(strict, 'constructor', 'owner').allowed, false);
    assert.equal(checkMcpAccess(strict, '__proto__', 'owner').allowed, false);
  });

  it('the schema refuses unknown roles, empty role lists and unknown keys', () => {
    assert.equal(McpAccessConfigSchema.safeParse({ enabled: true, servers: { a: { roles: ['root'] } } }).success, false);
    assert.equal(McpAccessConfigSchema.safeParse({ enabled: true, servers: { a: { roles: [] } } }).success, false);
    assert.equal(McpAccessConfigSchema.safeParse({ enabled: true, groups: {} }).success, false);
  });

  it('the hub refuses a requester whose role is not allowed, and never calls the server', async () => {
    const called: string[] = [];
    const client: McpClientLike = {
      listTools: async () => ({ tools: [{ name: 'sql_query', annotations: { readOnlyHint: true } }] }),
      callTool: async ({ name }) => {
        called.push(name);
        return { content: [{ type: 'text', text: 'rows' }] };
      },
      close: async () => undefined,
    };
    const hub = new McpHub([{ name: 'prod_db', command: 'x' }], { factory: async () => client, access });
    await hub.init();
    await assert.rejects(hub.callTool('sql_query', {}, { requester: 'member' }), (error: unknown) => error instanceof McpAccessError);
    await assert.rejects(hub.callTool('sql_query', {}, { requester: 'viewer' }), McpAccessError);
    assert.deepEqual(called, []);
    const ok = await hub.callTool('sql_query', {}, { requester: 'admin' });
    assert.equal(ok.content[0]?.text, 'rows');
    // The daemon's own calls (no requester) are not people asking.
    await hub.callTool('sql_query', {});
    assert.deepEqual(called, ['sql_query', 'sql_query']);
    hub.setAccess(McpAccessConfigSchema.parse({ enabled: true, servers: { prod_db: { roles: ['owner'] } } }));
    await assert.rejects(hub.callTool('sql_query', {}, { requester: 'admin' }), McpAccessError);
    await hub.close();
  });
});
