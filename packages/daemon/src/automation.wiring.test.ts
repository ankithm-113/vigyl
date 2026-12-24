/**
 * Schedules and workflows inside the daemon: /schedule through handleCommand
 * and approve(), the unattended gate (destructive refused, writes asked),
 * a scheduled write waiting in the normal store and settling on approve(),
 * and /workflow approvals claimed through approve().
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { VigylConfig } from './config';
import { VigylDaemon, type DaemonProposal } from './daemon';
import type { McpClientLike } from './mcp-guy';
import type { ParsedCommand, Supervisor } from './supervisor';
import type { Executor } from './executor';
import type { LlmProvider } from './llm';
import { readSchedules, writeSchedules, type Schedule } from './schedules';
import { workflowsDir } from './workflows';

const noProgress = (): void => undefined;
let workspace = '';

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'vigyl-auto-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function parsed(command: string, isDestructive = false): ParsedCommand {
  return { action: 'exec', target: '', command, isDestructive, description: 'run ' + command, requiresApproval: false };
}

async function harness(nextParse: { value: ParsedCommand }) {
  const shell: string[] = [];
  const toolCalls: string[] = [];
  const client: McpClientLike = {
    listTools: async () => ({
      tools: [{ name: 'k8s_restart', description: 'restart', inputSchema: {}, annotations: { readOnlyHint: false } }],
    }),
    callTool: async (request) => {
      toolCalls.push(request.name);
      return { content: [{ type: 'text', text: 'restarted' }] };
    },
    close: async () => undefined,
  };
  const executor = {
    isRunning: false,
    execute: async (command: string) => {
      shell.push(command);
      return { command, cwd: workspace, exitCode: 0, output: 'out', cleanOutput: 'out', durationMs: 1, timedOut: false, truncated: false };
    },
    kill: () => undefined,
    on: () => undefined,
    off: () => undefined,
  };
  const supervisor = {
    parseCommand: async () => nextParse.value,
    chooseTool: async () => ({ toolName: 'none', argsJson: '{}', description: '' }),
    generatePatch: async () => undefined,
  };
  const llm: LlmProvider = {
    name: 'openai',
    model: 'fake',
    async structured() {
      return {
        parsed: { cron: '0 8 * * 1-5', tz: 'UTC', intent: 'errors', request: 'summarize overnight errors', risk: 'read', understood: true } as never,
        stopReason: 'stop',
        totalTokens: 1,
      };
    },
  };
  const config = {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'unused', model: 'claude-haiku-4-5' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [{ name: 'ops', command: 'unused' }],
    hitl: { require_for: [], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
    // A long tick: the tests drive automationTick() themselves.
    schedules: { enabled: true, timezone: 'UTC', grace_minutes: 10, tick_seconds: 300 },
  } as unknown as VigylConfig;
  const billing = { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: () => undefined, refundCommand: () => undefined };
  const daemon = new VigylDaemon(config, {
    supervisor: supervisor as unknown as Supervisor,
    executor: executor as unknown as Executor,
    billing: billing as never,
    llm,
    stateDir: path.join(workspace, '.vigyl'),
    mcpFactory: async () => client,
  });
  const proposals: DaemonProposal[] = [];
  daemon.onProposal((proposal) => proposals.push(proposal));
  await daemon.start();
  return { daemon, shell, toolCalls, proposals };
}

describe('unattended requests', () => {
  let running: VigylDaemon | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('refuses destructive work before and after parsing, asks for writes, runs reads', async () => {
    const next = { value: parsed('ls -la') };
    const h = await harness(next);
    running = h.daemon;
    const owner = { owner: 42, unattended: true };

    assert.equal((await h.daemon.handleCommand('delete the old logs', noProgress, owner)).status, 'rejected', 'refused before parsing');
    assert.equal((await h.daemon.handleCommand('/runbook list', noProgress, owner)).status, 'rejected', 'no slash commands');

    next.value = parsed('rm -rf build');
    const destructive = await h.daemon.handleCommand('tidy the build folder', noProgress, owner);
    assert.equal(destructive.status, 'rejected', 'refused after parsing');

    next.value = parsed('npm run report');
    const write = await h.daemon.handleCommand('make the report', noProgress, owner);
    assert.equal(write.status, 'approval_required', 'a write asks, even with no keyword rule');

    next.value = parsed('ls -la');
    assert.equal((await h.daemon.handleCommand('list the folder', noProgress, owner)).status, 'completed');
    assert.deepEqual(h.shell, ['ls -la'], 'only the read ran');

    next.value = parsed('npm run report');
    assert.equal((await h.daemon.handleCommand('make the report', noProgress, { owner: 42 })).status, 'completed', 'a typed request keeps the old rules');
  });
});

describe('/schedule and scheduled runs in the daemon', () => {
  let running: VigylDaemon | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('confirms through approve() and saves; only the creator can confirm', async () => {
    const h = await harness({ value: parsed('ls') });
    running = h.daemon;
    const first = await h.daemon.handleCommand('/schedule every weekday at 8am summarize overnight errors', noProgress, { owner: 42 });
    assert.equal(first.status, 'approval_required');
    if (first.status !== 'approval_required') return;
    assert.ok(first.description.startsWith('Schedule this? 0 8 * * 1-5 UTC'));
    assert.equal((await h.daemon.approve(first.approvalId, noProgress, { owner: 7 })).status, 'rejected');
    const saved = await h.daemon.approve(first.approvalId, noProgress, { owner: 42 });
    assert.equal(saved.status, 'tool_result');
    assert.equal(readSchedules(path.join(workspace, '.vigyl'))[0]?.owner, 42);
    const list = await h.daemon.handleCommand('/schedules', noProgress, { owner: 42 });
    assert.ok(list.status === 'tool_result' && list.text.includes('summarize overnight errors'));
  });

  it('a scheduled write waits in the normal store for the creator, then settles on approve()', async () => {
    const next = { value: parsed('npm run report') };
    const h = await harness(next);
    running = h.daemon;
    const now = Date.now();
    const schedule: Schedule = {
      id: 's-0000abcd',
      cron: '* * * * *',
      tz: 'UTC',
      intent: 'report',
      request: 'make the report',
      createdBy: '42',
      owner: 42,
      riskCeiling: 'write',
      createdAt: now - 3 * 60_000,
      enabled: true,
      lastTickAt: now - 2 * 60_000,
    };
    writeSchedules(path.join(workspace, '.vigyl'), [schedule]);
    await h.daemon.automationTick();
    const waiting = readSchedules(path.join(workspace, '.vigyl'))[0]?.lastRun;
    assert.equal(waiting?.status, 'waiting');
    const proposal = h.proposals.find((p) => p.approval !== undefined);
    assert.equal(proposal?.approval?.approvalId, waiting?.approvalId, 'the approval is forwarded with buttons');
    assert.deepEqual(h.shell, [], 'nothing ran yet');
    await h.daemon.approve(waiting?.approvalId ?? '', noProgress, { owner: 42 });
    assert.deepEqual(h.shell, ['npm run report']);
    assert.equal(readSchedules(path.join(workspace, '.vigyl'))[0]?.lastRun?.status, 'ok');
  });

  it('a scheduled destructive request is refused at run time and nothing runs', async () => {
    const h = await harness({ value: parsed('rm -rf /srv/cache') });
    running = h.daemon;
    const now = Date.now();
    writeSchedules(path.join(workspace, '.vigyl'), [{
      id: 's-0000abce', cron: '* * * * *', tz: 'UTC', intent: 'tidy', request: 'tidy the cache', createdBy: '42', owner: 42,
      riskCeiling: 'write', createdAt: now - 3 * 60_000, enabled: true, lastTickAt: now - 2 * 60_000,
    }]);
    await h.daemon.automationTick();
    assert.equal(readSchedules(path.join(workspace, '.vigyl'))[0]?.lastRun?.status, 'refused');
    assert.deepEqual(h.shell, []);
  });
});

describe('/workflow in the daemon', () => {
  let running: VigylDaemon | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('a write step asks; approve() continues the run; deny() stops another', async () => {
    const dir = workflowsDir(workspace);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'restart.json'), JSON.stringify({ name: 'restart', steps: [{ run: 'tool:k8s_restart', with: { deployment: 'api' } }] }), { mode: 0o600 });
    const h = await harness({ value: parsed('ls') });
    running = h.daemon;
    const started = await h.daemon.handleCommand('/workflow run restart', noProgress, { owner: 42 });
    assert.equal(started.status, 'tool_result');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const approval = h.proposals.find((p) => p.approval !== undefined)?.approval;
    assert.ok(approval);
    assert.deepEqual(h.toolCalls, []);
    assert.equal((await h.daemon.approve(approval?.approvalId ?? '', noProgress, { owner: 42 })).status, 'tool_result');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(h.toolCalls, ['k8s_restart']);

    await h.daemon.handleCommand('/workflow run restart', noProgress, { owner: 42 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = h.proposals.filter((p) => p.approval !== undefined)[1]?.approval;
    assert.ok(second);
    assert.equal(h.daemon.deny(second?.approvalId ?? '', { owner: 42 }), true);
    assert.deepEqual(h.toolCalls, ['k8s_restart']);
  });

  it('a workflow with a destructive step does not run', async () => {
    const dir = workflowsDir(workspace);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ name: 'bad', steps: [{ run: 'request', with: { text: 'wipe the staging database' } }] }), { mode: 0o600 });
    const h = await harness({ value: parsed('ls') });
    running = h.daemon;
    const result = await h.daemon.handleCommand('/workflow run bad', noProgress, { owner: 42 });
    assert.equal(result.status, 'rejected');
  });
});
