/**
 * Runbooks, catalog and triage inside the daemon: /runbook run through
 * handleCommand, its approvals through the daemon's own approve()/deny(),
 * shell steps through the Executor, and alerts that carry a severity and a
 * suggestion but never start a run.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { VigylConfig } from './config';
import { VigylDaemon } from './daemon';
import type { McpClientLike } from './mcp-guy';
import { REFUSAL_COMMAND, type Supervisor } from './supervisor';
import type { Executor } from './executor';
import type { LlmProvider } from './llm';
import { AuditLog } from './audit-log';
import { runbooksDir } from './runbooks';
import { catalogPath } from './catalog';
import type { LogAlert } from './log-watcher';
import type { RunbookSuggestion } from './runbook-service';

const NL = String.fromCharCode(10);
const BT = '`';
const noProgress = (): void => undefined;

let workspace = '';

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'vigyl-rbw-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeRunbook(file: string, lines: string[]): void {
  const dir = runbooksDir(workspace);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, file), lines.join(NL), { mode: 0o600 });
}

const POOL = [
  '---',
  'id: pg-pool',
  'triggers: ["too many connections"]',
  'owner: backend-team',
  'service: api',
  '---',
  '# Postgres pool exhausted',
  '1. [read] Count connections: ' + BT + 'pg_query {"sql":"SELECT count(*) FROM pg_stat_activity"}' + BT,
  '2. [write] Restart the API: ' + BT + 'k8s_restart {"deployment":"api"}' + BT,
  '3. [read] Check the disk: ' + BT + 'df -h' + BT,
  '4. [destructive] Terminate idle sessions: ' + BT + 'pg_query {"sql":"SELECT 1"}' + BT,
];

async function harness() {
  const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const shell: string[] = [];
  const counts = { recorded: 0 };
  const client: McpClientLike = {
    listTools: async () => ({
      tools: [
        { name: 'pg_query', description: 'read-only SQL', inputSchema: {}, annotations: { readOnlyHint: true } },
        { name: 'k8s_restart', description: 'restart a deployment', inputSchema: {}, annotations: { readOnlyHint: false } },
      ],
    }),
    callTool: async (request) => {
      toolCalls.push(request);
      return { content: [{ type: 'text', text: 'ok: ' + request.name }] };
    },
    close: async () => undefined,
  };
  const executor = {
    isRunning: false,
    execute: async (command: string) => {
      shell.push(command);
      return { command, cwd: workspace, exitCode: 0, output: 'disk fine', cleanOutput: 'disk fine', durationMs: 1, timedOut: false, truncated: false };
    },
    kill: () => undefined,
    on: () => undefined,
    off: () => undefined,
  };
  const supervisor = {
    parseCommand: async () => ({ action: 'status', target: '', command: REFUSAL_COMMAND, isDestructive: false, description: 'no', requiresApproval: false }),
    chooseTool: async () => ({ toolName: 'none', argsJson: '{}', description: '' }),
    generatePatch: async () => undefined,
  };
  const config = {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'sk-ant-test', model: 'claude-haiku-4-5' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [{ name: 'ops', command: 'unused' }],
    hitl: { require_for: [], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as unknown as VigylConfig;
  const billing = {
    init: async () => undefined,
    checkCommandAllowed: () => ({ allowed: true as const }),
    recordCommand: () => {
      counts.recorded++;
    },
  };
  const daemon = new VigylDaemon(config, {
    supervisor: supervisor as unknown as Supervisor,
    executor: executor as unknown as Executor,
    billing: billing as never,
    llm: {} as LlmProvider,
    stateDir: path.join(workspace, '.vigyl'),
    mcpFactory: async () => client,
  });
  await daemon.start();
  return { daemon, toolCalls, shell, counts };
}

function auditEntries() {
  return new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).entries().filter((e) => e.type === 'runbook_step');
}

describe('/runbook in the daemon', () => {
  let running: VigylDaemon | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('runs read steps, asks for each write step through approve(), and only the owner can answer', async () => {
    writeRunbook('pool.md', POOL);
    const h = await harness();
    running = h.daemon;

    const first = await h.daemon.handleCommand('/runbook run pg-pool', noProgress, { owner: 7 });
    assert.equal(first.status, 'approval_required');
    if (first.status !== 'approval_required') return;
    assert.equal(first.command, 'k8s_restart {"deployment":"api"}');
    assert.match(first.description, /Runbook pg-pool, step 2 of 4 [(]write[)]/);
    assert.deepEqual(h.toolCalls.map((c) => c.name), ['pg_query'], 'the read step ran, the write did not');
    assert.equal(h.counts.recorded, 1);
    assert.equal(h.daemon.status.pendingApprovals, 1);

    const stranger = await h.daemon.approve(first.approvalId, noProgress, { owner: 8 });
    assert.equal(stranger.status, 'rejected');
    assert.equal(h.toolCalls.length, 1);

    const second = await h.daemon.approve(first.approvalId, noProgress, { owner: 7 });
    assert.equal(second.status, 'approval_required', 'the destructive step asks again');
    if (second.status !== 'approval_required') return;
    assert.equal(second.isDestructive, true);
    assert.deepEqual(h.toolCalls.map((c) => c.name), ['pg_query', 'k8s_restart']);
    assert.deepEqual(h.shell, ['df -h'], 'the shell step went through the executor');

    const replay = await h.daemon.approve(first.approvalId, noProgress, { owner: 7 });
    assert.equal(replay.status, 'rejected', 'an approval is single-use');

    const done = await h.daemon.approve(second.approvalId, noProgress, { owner: 7 });
    assert.equal(done.status, 'tool_result');
    if (done.status !== 'tool_result') return;
    assert.equal(done.isError, false);
    assert.match(done.description, /done, 4 step/);
    assert.ok(done.text.includes('4. [destructive] Terminate idle sessions: ok'));
    assert.equal(h.counts.recorded, 1, 'approvals are not charged again');

    const steps = auditEntries();
    assert.deepEqual(steps.map((e) => [e.target, e.outcome]), [
      ['pg-pool#1', 'success'],
      ['pg-pool#2', 'pending'],
      ['pg-pool#2', 'success'],
      ['pg-pool#3', 'success'],
      ['pg-pool#4', 'pending'],
      ['pg-pool#4', 'success'],
    ]);
    assert.equal(new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).verify().ok, true, 'the chain still verifies');
  });

  it('a denial stops the run and nothing after it runs', async () => {
    writeRunbook('pool.md', POOL);
    const h = await harness();
    running = h.daemon;
    const first = await h.daemon.handleCommand('/runbook run pg-pool', noProgress, { owner: 7 });
    assert.equal(first.status, 'approval_required');
    if (first.status !== 'approval_required') return;
    assert.equal(h.daemon.deny(first.approvalId, { owner: 8 }), false);
    assert.equal(h.daemon.deny(first.approvalId, { owner: 7 }), true);
    assert.deepEqual(h.toolCalls.map((c) => c.name), ['pg_query']);
    assert.deepEqual(h.shell, []);
    assert.equal(auditEntries().at(-1)?.outcome, 'denied');
    assert.equal(h.daemon.status.pendingApprovals, 0);
  });

  it('--dry-run shows every effective risk, runs nothing and charges nothing; list and unknown ids', async () => {
    writeRunbook('pool.md', POOL);
    const h = await harness();
    running = h.daemon;
    const dry = await h.daemon.handleCommand('/runbook run pg-pool --dry-run', noProgress, { owner: 7 });
    assert.equal(dry.status, 'tool_result');
    if (dry.status !== 'tool_result') return;
    assert.match(dry.text, /effective risk: write -> asks a person first/);
    assert.match(dry.text, /effective risk: destructive -> asks a person first/);
    assert.equal(h.toolCalls.length + h.shell.length, 0);
    assert.equal(h.counts.recorded, 0);

    const list = await h.daemon.handleCommand('/runbook list', noProgress, { owner: 7 });
    assert.match(list.status === 'tool_result' ? list.text : '', /pg-pool: Postgres pool exhausted [(]4 steps, backend-team[)]/);
    const missing = await h.daemon.handleCommand('/runbook run nope', noProgress, { owner: 7 });
    assert.equal(missing.status, 'rejected');
  });

  it('a log alert carries its severity and a runbook suggestion, and runs nothing', async () => {
    writeRunbook('pool.md', POOL);
    fs.writeFileSync(
      catalogPath(workspace),
      JSON.stringify({
        services: [
          { name: 'api', tier: 1, depends_on: ['postgres'] },
          { name: 'web', tier: 1, depends_on: ['api'] },
          { name: 'admin', tier: 2, depends_on: ['api'] },
          { name: 'postgres', tier: 1 },
        ],
      }),
    );
    const h = await harness();
    running = h.daemon;
    const suggested: Array<{ chatIds: readonly number[]; suggestions: readonly RunbookSuggestion[] }> = [];
    h.daemon.onRunbookSuggestions((chatIds, suggestions) => suggested.push({ chatIds, suggestions }));
    const telegram: string[] = [];
    h.daemon.onHealthAlerts((_, alerts) => telegram.push(...alerts.map((a) => a.message)));
    h.daemon.enableMonitoring(42);

    const alert: LogAlert = { name: 'api', path: '/var/log/api.log', lines: ['FATAL: too many connections'], more: 0, message: 'api: FATAL: too many connections' };
    (h.daemon as unknown as { deliverLogAlerts(alerts: LogAlert[]): void }).deliverLogAlerts([alert]);

    const [published] = h.daemon.alerts.recent();
    assert.equal(published?.title, 'Log errors: api');
    assert.match(published?.text ?? '', /^Triage: SEV1, act now: error alert [(][+]3[)]; tier 1 service "api" [(][+]2[)]; 2 services depend on it [(][+]1[)]/);
    assert.match(published?.text ?? '', /Suggested runbook: pg-pool/);
    assert.match(telegram[0] ?? '', /[[]SEV1, act now/);
    assert.equal(suggested.length, 1);
    assert.deepEqual(suggested[0]?.chatIds, [42]);
    assert.equal(suggested[0]?.suggestions[0]?.id, 'pg-pool');
    assert.equal(h.toolCalls.length + h.shell.length, 0, 'a suggestion never runs anything');
    assert.equal(auditEntries().length, 0);
  });
});
