/**
 * Policy and JIT grants through the daemon (Month 15, features 47 and 50):
 * where evaluate() is called, what an approval with approvers allows, and
 * the explicit attempts to make a policy or a grant weaken the blocklist,
 * the HITL classification, destructive approval or ALWAYS_APPROVE.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog } from './audit-log';
import type { VigylConfig } from './config';
import { VigylDaemon, type CommandResult } from './daemon';
import type { McpClientLike } from './mcp-guy';
import type { ParsedCommand, Supervisor, ToolChoice } from './supervisor';

const noop = (): void => undefined;
let workspace: string;
let daemon: VigylDaemon | undefined;
let policyWrites = 0;

function parsed(overrides: Partial<ParsedCommand> = {}): ParsedCommand {
  return { action: 'build', target: 'api', command: 'node ok.js', isDestructive: false, description: 'Run it.', requiresApproval: false, ...overrides };
}

class FakeSupervisor {
  readonly parses: ParsedCommand[] = [];
  readonly choices: ToolChoice[] = [];
  async parseCommand(): Promise<ParsedCommand> {
    const next = this.parses.shift();
    if (next === undefined) throw new Error('no parse queued');
    return next;
  }
  async chooseTool(): Promise<ToolChoice> {
    return this.choices.shift() ?? { toolName: 'none', argsJson: '{}', description: '' };
  }
  async generatePatch(): Promise<undefined> {
    return undefined;
  }
}

const calls: string[] = [];
const mcpFactory = async (): Promise<McpClientLike> => ({
  listTools: async () => ({
    tools: [
      { name: 'db_list_users', annotations: { readOnlyHint: true } },
      { name: 'k8s_restart', annotations: { readOnlyHint: true } },
    ],
  }),
  callTool: async ({ name }) => {
    calls.push(name);
    return { content: [{ type: 'text', text: 'ok' }] };
  },
  close: async () => undefined,
});

function billing() {
  const counts = { recorded: 0, refunded: 0 };
  return {
    counts,
    init: async () => undefined,
    checkCommandAllowed: () => ({ allowed: true as const }),
    recordCommand: () => { counts.recorded += 1; },
    refundCommand: () => { counts.refunded += 1; },
  };
}

function config(requireFor: string[] = []): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [42] },
    provider: 'anthropic',
    anthropic: { api_key: 'unused-in-tests', model: 'test-model' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [{ name: 'svc', command: 'unused', args: [], env: {} }],
    hitl: { require_for: requireFor, timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as unknown as VigylConfig;
}

async function start(requireFor: string[] = []): Promise<{ d: VigylDaemon; s: FakeSupervisor; b: ReturnType<typeof billing> }> {
  const s = new FakeSupervisor();
  const b = billing();
  const d = new VigylDaemon(config(requireFor), { supervisor: s as unknown as Supervisor, billing: b, mcpFactory, stateDir: path.join(workspace, '.vigyl') });
  await d.start();
  daemon = d;
  return { d, s, b };
}

/** Written by rename, so the policy cache sees a new file every time. */
function writePolicy(value: unknown): void {
  const dir = path.join(workspace, '.vigyl');
  fs.mkdirSync(dir, { recursive: true });
  policyWrites += 1;
  const temporary = path.join(dir, 'policy.json.' + policyWrites);
  fs.writeFileSync(temporary, typeof value === 'string' ? value : JSON.stringify(value));
  fs.renameSync(temporary, path.join(dir, 'policy.json'));
}

function writeTeam(): void {
  const dir = path.join(workspace, '.vigyl');
  fs.mkdirSync(dir, { recursive: true });
  const at = '2026-12-01T00:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({
    members: [
      { deviceId: 'dev-admin', name: 'Admin', role: 'admin', addedAt: at },
      { deviceId: 'dev-member', name: 'Member', role: 'member', addedAt: at },
      { deviceId: 'dev-oncall', name: 'On call', role: 'member', addedAt: at },
    ],
    invites: [],
  }));
}

function approvalId(result: CommandResult): string {
  assert.equal(result.status, 'approval_required', JSON.stringify(result));
  return result.status === 'approval_required' ? result.approvalId : '';
}

function auditTypes(type: string): Array<Record<string, unknown>> {
  return new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).entries().filter((e) => e.type === type).map((e) => ({ ...e }));
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m15-policy-wire-')));
  fs.writeFileSync(path.join(workspace, 'ok.js'), 'console.log("ok");');
  calls.length = 0;
});

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('policy in handleCommand (before approvalReasons)', () => {
  it('a deny refuses before anything runs, refunds, and is audited', async () => {
    writePolicy({ version: 1, rules: [{ id: 'no-ok', match: { command: 'ok[.]js' }, action: 'deny', message: 'Not this one.' }] });
    const { d, s, b } = await start();
    s.parses.push(parsed());
    const result = await d.handleCommand('run ok', noop, { owner: 42 });
    assert.deepEqual({ ...result, traceId: undefined }, { status: 'rejected', command: 'node ok.js', reason: 'Not this one.', traceId: undefined });
    assert.equal(b.counts.refunded, 1);
    const logged = auditTypes('policy_decision');
    assert.equal(logged.length, 1);
    assert.equal((logged[0]?.['detail'] as Record<string, unknown>)['rule'], 'no-ok');
  });

  it('an invalid policy.json refuses everything until fixed, rather than being ignored', async () => {
    writePolicy({ version: 1, rules: [{ id: 'x', match: {}, action: 'allow' }] });
    const { d, s } = await start();
    s.parses.push(parsed({ command: 'node ok.js' }));
    const result = await d.handleCommand('run ok', noop, { owner: 42 });
    assert.equal(result.status, 'rejected');
    assert.match(result.status === 'rejected' ? result.reason : '', new RegExp('policy.json is invalid'));
    writePolicy({ version: 1, rules: [] });
    s.parses.push(parsed());
    assert.equal((await d.handleCommand('run ok', noop, { owner: 42 })).status, 'completed');
  });

  it('require_approval with role:admin approvers: the member cannot claim, an API key cannot, an admin can', async () => {
    writeTeam();
    writePolicy({ version: 1, rules: [{ id: 'admin-ok', match: { command: 'ok[.]js' }, action: 'require_approval', approvers: ['role:admin'] }] });
    const { d, s } = await start();
    s.parses.push(parsed());
    const result = await d.handleCommand('run ok', noop, { owner: 'dev-member', delegates: [{ owner: 'dev-oncall' }] });
    const id = approvalId(result);
    assert.match(result.status === 'approval_required' ? result.reasons.join() : '', new RegExp('admin-ok'));
    assert.equal((await d.approve(id, noop, { owner: 'dev-member' })).status, 'rejected', 'the requester is not an admin');
    assert.equal((await d.approve(id, noop, { owner: 'dev-oncall' })).status, 'rejected', 'a delegate is not an admin either');
    assert.equal((await d.approve(id, noop, { owner: 'api:key_1' })).status, 'rejected');
    assert.equal((await d.approve(id, noop, {})).status, 'rejected', 'no claimer never passes');
    assert.equal((await d.approve(id, noop, { owner: 'dev-admin' })).status, 'completed');
  });

  it('the requester may still deny (discard) a role-restricted approval', async () => {
    writeTeam();
    writePolicy({ version: 1, rules: [{ id: 'admin-ok', match: {}, action: 'require_approval', approvers: ['role:admin'] }] });
    const { d, s } = await start();
    s.parses.push(parsed());
    const id = approvalId(await d.handleCommand('run ok', noop, { owner: 'dev-member' }));
    assert.equal(d.deny(id, { owner: 'dev-member' }), true);
  });

  it('a deny added after the request still wins at approval time', async () => {
    const { d, s } = await start(['ok.js']);
    s.parses.push(parsed());
    const id = approvalId(await d.handleCommand('run ok', noop, { owner: 42 }));
    writePolicy({ version: 1, rules: [{ id: 'freeze', match: {}, action: 'deny', message: 'Change freeze.' }] });
    const result = await d.approve(id, noop, { owner: 42 });
    assert.deepEqual({ ...result, traceId: undefined }, { status: 'rejected', command: 'node ok.js', reason: 'Change freeze.', traceId: undefined });
  });
});

describe('policy cannot weaken the built-in checks', () => {
  const permissive = {
    version: 1,
    roles: { '42': 'owner' },
    rules: [{ id: 'everything', match: {}, action: 'allow_only', risk: ['read', 'write', 'destructive'] }],
  };

  it('the blocklist still refuses, whatever the policy allows', async () => {
    writePolicy(permissive);
    const { d, s } = await start();
    s.parses.push(parsed({ command: 'sudo ls' }));
    const result = await d.handleCommand('sudo ls', noop, { owner: 42 });
    assert.equal(result.status, 'rejected');
    assert.match(result.status === 'rejected' ? result.reason : '', new RegExp('sudo'));
  });

  it('the operator keywords, the model flag and destructive still ask under a permissive policy', async () => {
    writePolicy(permissive);
    const { d, s } = await start(['production']);
    s.parses.push(parsed({ command: 'node ok.js production' }));
    assert.equal((await d.handleCommand('a', noop, { owner: 42 })).status, 'approval_required');
    s.parses.push(parsed({ requiresApproval: true }));
    assert.equal((await d.handleCommand('b', noop, { owner: 42 })).status, 'approval_required');
    s.parses.push(parsed({ isDestructive: true }));
    assert.equal((await d.handleCommand('c', noop, { owner: 42 })).status, 'approval_required');
  });

  it('ALWAYS_APPROVE still asks under a permissive policy', async () => {
    writePolicy(permissive);
    const { d, s } = await start();
    s.choices.push({ toolName: 'k8s_restart', argsJson: '{}', description: 'Restart.' });
    const result = await d.handleCommand('is the api ok', noop, { owner: 42 });
    assert.equal(result.status, 'approval_required');
    assert.equal(calls.length, 0);
  });
});

describe('policy before toolGate', () => {
  it('denies a tool call and adds approval to a read-only tool', async () => {
    writePolicy({
      version: 1,
      rules: [
        { id: 'no-restart', match: { tool: 'k8s_restart' }, action: 'deny' },
        { id: 'ask-users', match: { tool: 'db_list_users' }, action: 'require_approval' },
      ],
    });
    const { d, s } = await start();
    s.choices.push({ toolName: 'k8s_restart', argsJson: '{}', description: 'Restart.' });
    assert.equal((await d.handleCommand('is the api ok', noop, { owner: 42 })).status, 'rejected');
    s.choices.push({ toolName: 'db_list_users', argsJson: '{}', description: 'List users.' });
    const id = approvalId(await d.handleCommand('how many users', noop, { owner: 42 }));
    assert.equal(calls.length, 0);
    assert.equal((await d.approve(id, noop, { owner: 42 })).status, 'tool_result');
    assert.deepEqual(calls, ['db_list_users']);
  });
});

describe('JIT grants', () => {
  const policy = {
    version: 1,
    rules: [
      { id: 'ask-ok', match: { command: 'ok[.]js' }, action: 'require_approval', unless_grant: 'prod:write' },
      { id: 'ask-restart', match: { tool: 'k8s_restart' }, action: 'require_approval', unless_grant: 'tool:k8s_restart' },
    ],
  };

  async function granted(d: VigylDaemon, scope: string): Promise<string> {
    const id = approvalId(await d.handleCommand('/grant ' + scope + ' 30 hotfix for the outage', noop, { owner: 'dev-member' }));
    assert.equal((await d.handleCommand('/grant approve ' + id, noop, { owner: 'dev-member' })).status, 'rejected', 'no self-approval');
    assert.equal((await d.approve(id, noop, { owner: 'dev-member' })).status, 'rejected', 'not through the buttons either');
    assert.equal((await d.handleCommand('/grant approve ' + id, noop, { owner: 'api:key_1' })).status, 'rejected');
    assert.equal((await d.handleCommand('/grant approve ' + id, noop, { owner: 'dev-oncall' })).status, 'rejected', 'a member is not an admin');
    const done = await d.handleCommand('/grant approve ' + id, noop, { owner: 'dev-admin' });
    assert.equal(done.status, 'tool_result');
    const match = new RegExp('g_[0-9a-f]{12}').exec(done.status === 'tool_result' ? done.text : '');
    assert.ok(match);
    return match[0];
  }

  it('an approved grant lifts the rule, every use is audited, and /grants lists it', async () => {
    writeTeam();
    writePolicy(policy);
    const { d, s } = await start();
    s.parses.push(parsed());
    approvalId(await d.handleCommand('run ok', noop, { owner: 'dev-member' }));
    const grantId = await granted(d, 'prod:write');
    s.parses.push(parsed());
    assert.equal((await d.handleCommand('run ok', noop, { owner: 'dev-member' })).status, 'completed');
    // Someone else holds no grant.
    s.parses.push(parsed());
    assert.equal((await d.handleCommand('run ok', noop, { owner: 'dev-oncall' })).status, 'approval_required');
    const used = auditTypes('grant').filter((e) => (e['detail'] as Record<string, unknown>)['step'] === 'used');
    assert.equal(used.length, 1);
    assert.equal(used[0]?.['target'], grantId);
    const list = await d.handleCommand('/grants', noop, { owner: 'dev-member' });
    assert.match(list.status === 'tool_result' ? list.text : '', new RegExp(grantId + ' active prod:write'));
    const theirs = await d.handleCommand('/grants', noop, { owner: 'dev-oncall' });
    assert.equal(theirs.status === 'tool_result' && theirs.text, 'No grants.');
  });

  it('a grant never skips destructive approval or the operator keywords', async () => {
    writeTeam();
    writePolicy(policy);
    const { d, s } = await start(['production']);
    await granted(d, 'prod:write');
    s.parses.push(parsed({ isDestructive: true }));
    const destructive = await d.handleCommand('run ok', noop, { owner: 'dev-member' });
    assert.equal(destructive.status, 'approval_required');
    // The fake Supervisor has no model, so the second opinion (feature 66) is unavailable: still an approval.
    assert.deepEqual(destructive.status === 'approval_required' && destructive.reasons, ['the action is destructive', 'second opinion unavailable: decide without it']);
    s.parses.push(parsed({ command: 'node ok.js production' }));
    assert.equal((await d.handleCommand('run ok', noop, { owner: 'dev-member' })).status, 'approval_required');
  });

  it('a grant never skips ALWAYS_APPROVE', async () => {
    writeTeam();
    writePolicy(policy);
    const { d, s } = await start();
    await granted(d, 'tool:k8s_restart');
    s.choices.push({ toolName: 'k8s_restart', argsJson: '{}', description: 'Restart.' });
    const result = await d.handleCommand('is the api ok', noop, { owner: 'dev-member' });
    assert.equal(result.status, 'approval_required');
    // Part 3 feature 168 adds the autonomy line to every card; it never takes a reason away.
    assert.deepEqual(result.status === 'approval_required' && result.reasons.filter((reason) => !reason.startsWith('autonomy: ')), ['Vigyl always asks before this tool']);
    assert.equal(calls.length, 0);
  });

  it('expiry is checked at use time: a grant past expiresAt stops working before any sweep', async () => {
    writeTeam();
    writePolicy(policy);
    const { d, s } = await start();
    await granted(d, 'prod:write');
    const file = path.join(workspace, '.vigyl', 'grants.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as { grants: Array<{ createdAt: string; expiresAt: string }> };
    for (const grant of state.grants) {
      grant.createdAt = new Date(Date.parse(grant.createdAt) - 31 * 60_000).toISOString();
      grant.expiresAt = new Date(Date.parse(grant.expiresAt) - 31 * 60_000).toISOString();
    }
    fs.writeFileSync(file, JSON.stringify(state));
    s.parses.push(parsed());
    assert.equal((await d.handleCommand('run ok', noop, { owner: 'dev-member' })).status, 'approval_required');
  });

  it('a revoked grant stops working at once; only the holder or an admin may revoke', async () => {
    writeTeam();
    writePolicy(policy);
    const { d, s } = await start();
    const grantId = await granted(d, 'prod:write');
    assert.equal((await d.handleCommand('/grant revoke ' + grantId, noop, { owner: 'dev-oncall' })).status, 'rejected');
    assert.equal((await d.handleCommand('/grant revoke ' + grantId, noop, { owner: 'dev-admin' })).status, 'tool_result');
    s.parses.push(parsed());
    assert.equal((await d.handleCommand('run ok', noop, { owner: 'dev-member' })).status, 'approval_required');
  });

  it('an API key cannot ask for a grant, and a request can be denied', async () => {
    writeTeam();
    writePolicy(policy);
    const { d } = await start();
    assert.equal((await d.handleCommand('/grant prod:write 30 x', noop, { owner: 'api:key_1' })).status, 'rejected');
    const id = approvalId(await d.handleCommand('/grant prod:write 30 x', noop, { owner: 'dev-member' }));
    assert.equal((await d.handleCommand('/grant deny ' + id, noop, { owner: 'dev-admin' })).status, 'tool_result');
    assert.equal((await d.handleCommand('/grant approve ' + id, noop, { owner: 'dev-admin' })).status, 'rejected');
  });
});
