/**
 * Part 2 feature 112 through the daemon: an expert request from the licence
 * check becomes a grant only when an owner or admin approves it; members,
 * API keys and unattended runs cannot ask for or approve one; revoke ends it.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog } from './audit-log';
import type { VigylConfig } from './config';
import { VigylDaemon, type CommandResult } from './daemon';
import { GrantStore } from './grants';
import type { McpClientLike } from './mcp-guy';
import type { Supervisor } from './supervisor';

const noop = (): void => undefined;
let workspace: string;
let daemon: VigylDaemon | undefined;
const REQUEST = { id: 'xr_00112233445566ff', expert: { id: 'ana', name: 'Ana Ops' }, scope: 'prod:write', minutes: 45 };

const mcpFactory = async (): Promise<McpClientLike> => ({
  listTools: async () => ({ tools: [] }),
  callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  close: async () => undefined,
});

function config(): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [42] },
    provider: 'anthropic',
    anthropic: { api_key: 'unused-in-tests', model: 'test-model' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [],
    hitl: { require_for: [], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as unknown as VigylConfig;
}

async function start(): Promise<VigylDaemon> {
  const dir = path.join(workspace, '.vigyl');
  fs.mkdirSync(dir, { recursive: true });
  const at = '2026-12-01T00:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({
    members: [
      { deviceId: 'dev-admin', name: 'Admin', role: 'admin', addedAt: at },
      { deviceId: 'dev-member', name: 'Member', role: 'member', addedAt: at },
    ],
    invites: [],
  }));
  const billing = {
    init: async () => undefined,
    checkCommandAllowed: () => ({ allowed: true as const }),
    recordCommand: () => undefined,
    expertRequests: () => [REQUEST],
  };
  const d = new VigylDaemon(config(), { supervisor: {} as unknown as Supervisor, billing, mcpFactory, stateDir: dir });
  await d.start();
  daemon = d;
  return d;
}

const grants = () => new GrantStore({ stateDir: path.join(workspace, '.vigyl') }).list().filter((grant) => grant.user === 'expert:ana');

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-p2-expert-')));
});

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('/expert', () => {
  it('creates the grant only after an owner or admin approves, and revoke ends it', async () => {
    const d = await start();
    const listed = await d.handleCommand('/expert', noop, { owner: 'dev-admin' });
    assert.equal(listed.status, 'tool_result');
    assert.match(listed.status === 'tool_result' ? listed.text : '', /xr_00112233445566ff: Ana Ops asks for prod:write for 45 min/);

    assert.equal((await d.handleCommand('/expert allow ' + REQUEST.id, noop, { owner: 'dev-member' })).status, 'rejected');
    assert.equal((await d.handleCommand('/expert allow ' + REQUEST.id, noop, { owner: 'api:key_1' })).status, 'rejected');
    assert.equal((await d.handleCommand('/expert allow ' + REQUEST.id, noop, { owner: 'dev-admin', unattended: true })).status, 'rejected');
    assert.equal((await d.handleCommand('/expert allow xr_ffffffffffffffff', noop, { owner: 'dev-admin' })).status, 'rejected');

    const asked: CommandResult = await d.handleCommand('/expert allow ' + REQUEST.id, noop, { owner: 'dev-admin' });
    assert.equal(asked.status, 'approval_required');
    const id = asked.status === 'approval_required' ? asked.approvalId : '';
    assert.deepEqual(grants(), [], 'asking is not granting');
    assert.equal((await d.approve(id, noop, { owner: 'dev-member' })).status, 'rejected', 'a member cannot approve');
    assert.deepEqual(grants(), []);

    const approved = await d.approve(id, noop, { owner: 'dev-admin' });
    assert.equal(approved.status, 'tool_result');
    const made = grants();
    assert.equal(made.length, 1);
    assert.equal(made[0]!.scope, 'prod:write');
    assert.equal(made[0]!.minutes, 45);
    assert.equal(made[0]!.approvedBy, 'dev-admin');
    assert.equal(made[0]!.status, 'active');

    assert.equal((await d.handleCommand('/expert revoke ' + made[0]!.id, noop, { owner: 'dev-member' })).status, 'rejected');
    assert.equal((await d.handleCommand('/expert revoke ' + made[0]!.id, noop, { owner: 'dev-admin' })).status, 'tool_result');
    assert.equal(grants()[0]!.status, 'revoked');

    const steps = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).entries().filter((entry) => entry.type === 'grant')
      .map((entry) => String((entry.detail as Record<string, unknown> | undefined)?.step));
    for (const step of ['expert_requested', 'created', 'approved', 'revoked']) assert.ok(steps.includes(step), step);
  });
});
