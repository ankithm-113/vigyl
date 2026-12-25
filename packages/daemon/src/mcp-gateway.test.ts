/**
 * Part 3 feature 128: the MCP gateway. A real SDK client talks Streamable
 * HTTP to it on 127.0.0.1. The first half fakes the daemon to check the
 * gateway's own duties (keys, loopback, rate limit, audit, waiting for a
 * person); the second runs the real VigylDaemon.gatewayToolCall so the tool
 * gate, mcp_access and the approval store are the daemon's own.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { AuthenticatedKey } from './api-keys';
import type { ApiKeyLookup } from './api-server';
import type { VigylConfig } from './config';
import { VigylDaemon, type CommandResult } from './daemon';
import type { McpClientLike, McpTool, McpToolCall } from './mcp-guy';
import { GATEWAY_WAITING_TEXT, McpGateway, gatewayResultFrom, loopbackAuthority, type GatewayDaemon } from './mcp-gateway';
import type { Supervisor } from './supervisor';

const GOOD = 'gw-test-key-good';
const READONLY_SCOPE = 'gw-test-key-commands-only';

const keys: ApiKeyLookup = {
  authenticate(presented: string | undefined): AuthenticatedKey | undefined {
    if (presented === GOOD) return { id: 'key_gw1', name: 'cursor', scopes: ['mcp:gateway'] };
    if (presented === READONLY_SCOPE) return { id: 'key_gw2', name: 'ci', scopes: ['commands:run'] };
    return undefined;
  },
};

function tool(name: string, overrides: Partial<McpTool> = {}): McpTool {
  return { name, description: name, serverId: 'svc', inputSchema: {}, readOnly: true, destructive: false, ...overrides };
}

interface Audited {
  actor: string;
  target: string;
  outcome: string;
  detail: Record<string, unknown>;
}

async function client(port: number, key: string): Promise<{ listTools(): Promise<{ tools: Array<{ name: string; annotations?: Record<string, unknown> }> }>; callTool(r: object): Promise<{ content: Array<{ text?: string }>; isError?: boolean }>; close(): Promise<void> }> {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  /* eslint-enable @typescript-eslint/no-var-requires */
  const c = new Client({ name: 'test-client', version: '0' }, { capabilities: {} });
  await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + key } } }));
  return c;
}

function raw(port: number, options: { headers?: Record<string, string>; body?: string; method?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: options.method ?? 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...options.headers } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end(options.body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  });
}

describe('MCP gateway, its own duties (feature 128)', () => {
  let gateway: McpGateway | undefined;
  afterEach(async () => {
    await gateway?.stop();
    gateway = undefined;
  });

  async function start(daemon: GatewayDaemon, extra: Partial<ConstructorParameters<typeof McpGateway>[0]> = {}) {
    const audited: Audited[] = [];
    gateway = new McpGateway({ daemon, workspaceRoot: os.tmpdir(), keys, port: 0, audit: (e) => audited.push(e), ...extra });
    await gateway.start();
    return { port: gateway.port as number, audited };
  }

  const reader: GatewayDaemon = {
    gatewayTools: () => [tool('svc_read'), tool('svc_write', { readOnly: false })],
    gatewayToolCall: async (call) => ({ status: 'tool_result', tool: call.tool, description: call.description, text: 'rows for ' + JSON.stringify(call.args), isError: false }),
  };

  it('lists tools and calls one for a key with mcp:gateway, auditing it', async () => {
    const { port, audited } = await start(reader);
    const c = await client(port, GOOD);
    const listed = await c.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name), ['svc_read', 'svc_write']);
    assert.equal(listed.tools[1]?.annotations?.['readOnlyHint'], false);
    const result = await c.callTool({ name: 'svc_read', arguments: { q: 1 } });
    assert.equal(result.content[0]?.text, 'rows for {"q":1}');
    assert.equal(audited.length, 1);
    assert.deepEqual({ actor: audited[0]?.actor, target: audited[0]?.target, outcome: audited[0]?.outcome }, { actor: 'api:key_gw1', target: 'svc_read', outcome: 'success' });
    await c.close();
  });

  it('refuses no key, an unknown key, a key without the scope, GET, and non-loopback Host or Origin', async () => {
    const { port } = await start(reader);
    assert.equal((await raw(port)).status, 401);
    assert.equal((await raw(port, { headers: { Authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await raw(port, { headers: { Authorization: 'Bearer ' + READONLY_SCOPE } })).status, 401);
    assert.equal((await raw(port, { headers: { Authorization: 'Bearer ' + GOOD, Host: 'evil.example:' + port } })).status, 403);
    assert.equal((await raw(port, { headers: { Authorization: 'Bearer ' + GOOD, Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await raw(port, { headers: { Authorization: 'Bearer ' + GOOD }, method: 'GET' })).status, 405);
    assert.ok(loopbackAuthority('127.0.0.1:8476') && loopbackAuthority('[::1]:8476') && loopbackAuthority('http://localhost:1'));
    assert.ok(!loopbackAuthority('127.0.0.1.evil.example') && !loopbackAuthority(undefined));
  });

  it('will not listen beyond loopback', async () => {
    const g = new McpGateway({ daemon: reader, workspaceRoot: os.tmpdir(), keys, port: 0, host: '0.0.0.0' });
    await assert.rejects(g.start(), /loopback/);
  });

  it('rate-limits per key', async () => {
    const { port } = await start(reader, { requestsPerMinute: 2 });
    const auth = { Authorization: 'Bearer ' + GOOD };
    assert.equal((await raw(port, { headers: auth })).status, 200);
    assert.equal((await raw(port, { headers: auth })).status, 200);
    const third = await raw(port, { headers: auth });
    assert.equal(third.status, 429);
  });

  it('a call that needs a person waits for the owner; the client is never the one approving', async () => {
    const asked: string[] = [];
    let decide: (outcome: CommandResult | 'denied') => void = () => undefined;
    const needsApproval: GatewayDaemon = {
      gatewayTools: () => [tool('svc_write', { readOnly: false })],
      gatewayToolCall: async (call, owner, delegates) => {
        asked.push(owner + ' ' + delegates.length);
        return { status: 'approval_required', approvalId: 'appr_1', command: call.tool, description: call.description, isDestructive: false, expiresAt: Date.now() + 60_000, reasons: ['the tool is not read-only'] };
      },
    };
    const { port, audited } = await start(needsApproval, {
      approvers: () => [{ owner: 42 }],
      requestApproval: () => new Promise((resolve) => (decide = resolve)),
    });
    const c = await client(port, GOOD);
    const pending = c.callTool({ name: 'svc_write', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(asked, ['api:key_gw1 1'], 'filed under the api: owner, with the owner chat as delegate');
    decide({ status: 'tool_result', tool: 'svc_write', description: '', text: 'written', isError: false });
    const result = await pending;
    assert.equal(result.content[0]?.text, 'written');
    assert.deepEqual(audited.map((a) => a.outcome), ['pending', 'success']);

    const second = c.callTool({ name: 'svc_write', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    decide('denied');
    const denied = await second;
    assert.equal(denied.isError, true);
    assert.ok(denied.content[0]?.text?.includes('denied'));
    await c.close();
  });

  it('with nobody to ask, says so at once; with no answer in time, says nothing ran', async () => {
    const needsApproval: GatewayDaemon = {
      gatewayTools: () => [tool('svc_write', { readOnly: false })],
      gatewayToolCall: async (call) => ({ status: 'approval_required', approvalId: 'a', command: call.tool, description: '', isDestructive: false, expiresAt: Date.now() + 60_000, reasons: [] }),
    };
    const { port } = await start(needsApproval, { approvers: () => [], requestApproval: () => new Promise(() => undefined) });
    const c = await client(port, GOOD);
    const unrouted = await c.callTool({ name: 'svc_write', arguments: {} });
    assert.ok(unrouted.isError && unrouted.content[0]?.text?.startsWith(GATEWAY_WAITING_TEXT));
    await c.close();
    await gateway?.stop();
    const timed = await start(needsApproval, { approvers: () => [{ owner: 1 }], requestApproval: () => new Promise(() => undefined), approvalWaitMs: 30 });
    const c2 = await client(timed.port, GOOD);
    const late = await c2.callTool({ name: 'svc_write', arguments: {} });
    assert.ok(late.isError && late.content[0]?.text?.includes('Nothing has run yet'));
    await c2.close();
  });

  it('an unknown tool is refused and audited; results are capped and redacted', async () => {
    const { port, audited } = await start(reader);
    const c = await client(port, GOOD);
    const unknown = await c.callTool({ name: 'svc_delete_everything', arguments: {} });
    assert.equal(unknown.isError, true);
    assert.equal(audited[0]?.outcome, 'denied');
    await c.close();
    assert.equal(gatewayResultFrom({ status: 'rejected', reason: 'mcp_access says no' } as CommandResult).content[0]?.text, 'Refused: mcp_access says no');
    assert.equal(gatewayResultFrom({ status: 'approval_required' } as CommandResult).isError, true, 'approval_required is never a success');
    const long = gatewayResultFrom({ status: 'tool_result', tool: 't', description: '', text: 'x'.repeat(60_000), isError: false });
    assert.ok((long.content[0]?.text.length ?? 0) < 49_000);
  });
});

describe('MCP gateway through the real daemon (feature 128)', () => {
  let workspace: string;
  let daemon: VigylDaemon | undefined;
  let gateway: McpGateway | undefined;
  const ran: string[] = [];

  const mcpFactory = async (): Promise<McpClientLike> => ({
    listTools: async () => ({
      tools: [
        { name: 'svc_read', annotations: { readOnlyHint: true } },
        { name: 'svc_restart', annotations: { readOnlyHint: false } },
        { name: 'k8s_restart', annotations: { readOnlyHint: true } },
      ],
    }),
    callTool: async ({ name }) => {
      ran.push(name);
      return { content: [{ type: 'text', text: name + ' ok, contact jane.doe@example.com' }] };
    },
    close: async () => undefined,
  });

  beforeEach(() => {
    workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-p3-gw-')));
    ran.length = 0;
  });
  afterEach(async () => {
    await gateway?.stop();
    gateway = undefined;
    await daemon?.stop();
    daemon = undefined;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  async function boot(access?: unknown): Promise<number> {
    const config = {
      workspace_root: workspace,
      telegram: { bot_token: '', allowed_chat_ids: [42] },
      provider: 'anthropic',
      anthropic: { api_key: 'unused-in-tests', model: 'test-model' },
      billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
      mcp_servers: [{ name: 'svc', command: 'unused', args: [], env: {} }],
      hitl: { require_for: [], timeout_seconds: 300 },
      self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
      monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
      daemon: { log_level: 'error', log_retention_days: 7 },
      ...(access === undefined ? {} : { mcp_access: access }),
    } as unknown as VigylConfig;
    const billing = { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: () => undefined, refundCommand: () => undefined };
    const d = new VigylDaemon(config, { supervisor: {} as unknown as Supervisor, billing, mcpFactory, stateDir: path.join(workspace, '.vigyl') });
    await d.start();
    daemon = d;
    gateway = new McpGateway({
      daemon: { gatewayTools: () => d.gatewayTools(), gatewayToolCall: (call: McpToolCall, owner: string, delegates) => d.gatewayToolCall(call, owner, delegates) },
      workspaceRoot: workspace,
      keys,
      port: 0,
      approvers: () => [{ owner: 42 }],
      // The owner is asked; in this test nobody answers, so the approval stays pending.
      requestApproval: () => new Promise(() => undefined),
      approvalWaitMs: 50,
    });
    await gateway.start();
    return gateway.port as number;
  }

  it('a read-only tool runs, its result masked; an acting one or an ALWAYS_APPROVE one waits; nothing approves itself', async () => {
    const port = await boot();
    const c = await client(port, GOOD);
    const read = await c.callTool({ name: 'svc_read', arguments: {} });
    assert.equal(read.isError, undefined);
    assert.ok(!(read.content[0]?.text ?? '').includes('jane.doe@example.com'), 'personal data is masked before it leaves');
    for (const name of ['svc_restart', 'k8s_restart']) {
      const waited = await c.callTool({ name, arguments: {} });
      assert.equal(waited.isError, true, name);
      assert.ok(waited.content[0]?.text?.includes('Nothing has run yet'), name);
    }
    assert.deepEqual(ran, ['svc_read'], 'neither acting tool ran');
    // The approval is the daemon's, under api:key_gw1, and that owner cannot claim it.
    const pending = (daemon as VigylDaemon).status.pendingApprovals;
    assert.equal(pending, 2);
    await c.close();
  });

  it('mcp_access refuses the api role for a listed server before anything is filed', async () => {
    const port = await boot({ enabled: true, default: 'allow', servers: { svc: { roles: ['owner', 'admin'] } } });
    const c = await client(port, GOOD);
    const refused = await c.callTool({ name: 'svc_read', arguments: {} });
    assert.equal(refused.isError, true);
    assert.ok(refused.content[0]?.text?.includes('mcp_access'));
    assert.deepEqual(ran, []);
    assert.equal((daemon as VigylDaemon).status.pendingApprovals, 0);
    await c.close();
  });

  it('the client cannot approve its own call through the daemon', async () => {
    await boot();
    const d = daemon as VigylDaemon;
    const filed = await d.gatewayToolCall({ tool: 'svc_restart', serverId: 'svc', args: {}, description: 'x' }, 'api:key_gw1', [{ owner: 42 }]);
    assert.equal(filed.status, 'approval_required');
    const id = filed.status === 'approval_required' ? filed.approvalId : '';
    const self = await d.approve(id, () => undefined, { owner: 'api:key_gw1' });
    assert.notEqual(self.status, 'tool_result');
    assert.deepEqual(ran, []);
  });
});
