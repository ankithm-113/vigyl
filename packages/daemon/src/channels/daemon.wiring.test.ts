import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { VigylDaemon } from '../daemon';
import type { VigylConfig } from '../config';
import type { ParsedCommand, Supervisor } from '../supervisor';
import type { ApprovalRequest, Channel, IncomingCommand, Result, Target } from './types';
import type { ApprovalStore } from '../hitl';
import type { McpTool } from '../mcp-guy';

let workspace: string;

function makeConfig(): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '1:x', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: ['sk', 'ant', 'test'].join('-'), model: 'claude-haiku-4-5' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [],
    ws: { enabled: false, port: 8472, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    escalation: { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } },
    metrics: { datadog: { enabled: false, cache_seconds: 60, queries: [] } },
    saml: { enabled: false, idp: {}, allowed_email_domains: [], admin_emails: [], required: false, session_hours: 8 },
    slack: { enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [], team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '' },
    hitl: { require_for: ['production', 'delete', 'push'], timeout_seconds: 300 },
    self_heal: { enabled: true, max_retries: 3, context_lines: 80 },
    monitor: {
      enabled: false,
      interval_seconds: 300,
      cooldown_seconds: 3600,
      cpu_percent: 90,
      memory_percent: 90,
      disk_percent: 85,
      services: [],
      anomaly: { enabled: false, window_samples: 100, min_samples: 20, warn_sigma: 3, critical_sigma: 4, consecutive: 2, cooldown_minutes: 30 },
    },
    audit: { retention_days: 365 },
    incidents: { default_severity: 'SEV3', timeline_lead_minutes: 30, memory: { embeddings: false }, status_updates: { slack_webhook_url: '', webhook_url: '', next_update_minutes: 30 } },
    status_page: { title: 'Service status', history_days: 90, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as VigylConfig;
}

function parsed(overrides: Partial<ParsedCommand>): ParsedCommand {
  return {
    action: 'exec',
    target: 'repo',
    command: 'git push origin main',
    isDestructive: false,
    description: 'Push.',
    requiresApproval: true,
    ...overrides,
  };
}

class OneShotSupervisor {
  constructor(private readonly queue: ParsedCommand[]) {}
  async parseCommand(): Promise<ParsedCommand> {
    const next = this.queue.shift();
    if (next === undefined) throw new Error('no parse queued');
    return next;
  }
  async generatePatch(): Promise<undefined> {
    return undefined;
  }
}

class LifecycleChannel implements Channel {
  readonly id = 'probe';
  readonly capabilities = { buttons: true, threads: false, biometric: false };
  events: string[] = [];
  async start(): Promise<void> {
    this.events.push('start');
  }
  async stop(): Promise<void> {
    this.events.push('stop');
  }
  onCommand(_cb: (cmd: IncomingCommand) => void): void {}
  async sendResult(_t: Target, _r: Result): Promise<void> {}
  async requestApproval(_t: Target, _r: ApprovalRequest): Promise<boolean> {
    return true;
  }
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-channels-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('VigylDaemon and channels', () => {
  it('starts registered channels with the daemon and stops them first', async () => {
    const daemon = new VigylDaemon(makeConfig(), { supervisor: new OneShotSupervisor([]) as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
    const channel = new LifecycleChannel();
    await daemon.channels.register(channel);
    assert.deepEqual(channel.events, []);
    await daemon.start();
    assert.deepEqual(channel.events, ['start']);
    await daemon.stop();
    assert.deepEqual(channel.events, ['start', 'stop']);
  });

  it('reads a pending approval risk from its stored subject', async () => {
    const supervisor = new OneShotSupervisor([
      parsed({}),
      parsed({ command: 'rm -rf build', description: 'Delete build.', isDestructive: false }),
      parsed({ command: 'node migrate.js', isDestructive: true }),
    ]);
    const daemon = new VigylDaemon(makeConfig(), { supervisor: supervisor as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    try {
      const risks: Array<string | undefined> = [];
      for (let i = 0; i < 3; i += 1) {
        const result = await daemon.handleCommand('x', () => undefined, { owner: 'discord:1' });
        assert.equal(result.status, 'approval_required');
        risks.push(result.status === 'approval_required' ? daemon.approvalRisk(result.approvalId) : 'none');
      }
      assert.deepEqual(risks, ['write', 'destructive', 'destructive']);
      assert.equal(daemon.approvalRisk('not-pending'), undefined);
    } finally {
      await daemon.stop();
    }
  });

  // Each store approve() claims, read from its own subject. The stores are the
  // daemon's real ones; a subject is put in directly, as the feature would.
  it('reads the risk of every approval store approve() claims', async () => {
    const daemon = new VigylDaemon(makeConfig(), { supervisor: new OneShotSupervisor([]) as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
    const writeTool = (name: string): McpTool => ({ name, description: '', inputSchema: {}, serverId: 'kubernetes', readOnly: false, destructive: false }) as McpTool;
    const known = new Set(['k8s_scale', 'github_rerun_job', 'github_create_pull_request']);
    const inner = daemon as unknown as {
      mcp: { findTool: (name: string) => McpTool | undefined };
      ciHealer: { approvals: ApprovalStore<unknown> };
      toolApprovals: ApprovalStore<unknown>;
      grantApprovals: ApprovalStore<unknown>;
      runbooks: { approvals: ApprovalStore<unknown> };
      scheduler: { drafts: ApprovalStore<unknown> };
      workflows: { approvals: ApprovalStore<unknown> };
    };
    inner.mcp.findTool = (name) => (known.has(name) ? writeTool(name) : undefined);
    const owner = 'discord:1';
    const risk = (store: ApprovalStore<unknown>, subject: unknown): string | undefined =>
      daemon.approvalRisk(store.create(subject, ['test'], owner).id);

    // CI heal: the plan's tool.
    const plan = (tool: string) => ({ id: 'p', kind: 'retry', provider: 'github', repo: 'o/r', sha: 'a'.repeat(40), key: 'k', category: 'flaky', tool, args: {}, summary: 's', files: [] });
    assert.equal(risk(inner.ciHealer.approvals, plan('github_rerun_job')), 'write');
    assert.equal(risk(inner.ciHealer.approvals, plan('github_delete_branch')), 'destructive');
    // A tool call (Kubernetes playbooks ask here too).
    const call = (tool: string) => ({ tool, serverId: 'kubernetes', args: {}, description: 'x' });
    assert.equal(risk(inner.toolApprovals, call('k8s_scale')), 'write');
    assert.equal(risk(inner.toolApprovals, call('k8s_delete_pod')), 'destructive');
    // A schedule draft: the request it will send.
    const draft = (request: string) => ({ definition: { cron: '0 9 * * *', tz: 'UTC', intent: 'x', request }, createdBy: owner });
    assert.equal(risk(inner.scheduler.drafts, draft('check disk usage')), 'write');
    assert.equal(risk(inner.scheduler.drafts, draft('delete the old logs')), 'destructive');
    // A workflow step: tool, request and missing steps.
    const workflow = (action: unknown, index = 1) => ({
      runId: 'r1',
      workflow: { name: 'w', trigger: { kind: 'manual' }, steps: [{ index: 1, run: 'step', action }] },
      index,
      results: [],
    });
    assert.equal(risk(inner.workflows.approvals, workflow({ kind: 'tool', name: 'k8s_scale', args: {} })), 'write');
    assert.equal(risk(inner.workflows.approvals, workflow({ kind: 'tool', name: 'k8s_terminate_node', args: {} })), 'destructive');
    assert.equal(risk(inner.workflows.approvals, workflow({ kind: 'request', text: 'restart the api' })), 'write');
    assert.equal(risk(inner.workflows.approvals, workflow({ kind: 'request', text: 'drop the users table' })), 'destructive');
    assert.equal(risk(inner.workflows.approvals, workflow({ kind: 'tool', name: 'k8s_scale', args: {} }, 9)), 'destructive', 'no such step');
    // A runbook step: its own action, and a tag can only raise it.
    const runbook = (action: unknown, tag = 'write', index = 0) => ({
      runbook: { id: 'rb', title: 'rb', triggers: [], steps: [{ n: 1, line: 1, tag, text: 'step', action }] },
      index,
      done: [],
    });
    assert.equal(risk(inner.runbooks.approvals, runbook({ kind: 'mcp', tool: 'k8s_scale', args: {} })), 'write');
    assert.equal(risk(inner.runbooks.approvals, runbook({ kind: 'mcp', tool: 'k8s_scale', args: {} }, 'destructive')), 'destructive');
    assert.equal(risk(inner.runbooks.approvals, runbook({ kind: 'shell', command: 'systemctl restart api' })), 'write');
    assert.equal(risk(inner.runbooks.approvals, runbook({ kind: 'shell', command: 'kubectl delete pod api' })), 'destructive');
    assert.equal(risk(inner.runbooks.approvals, runbook({ kind: 'mcp', tool: 'not_connected', args: {} })), 'destructive');
    assert.equal(risk(inner.runbooks.approvals, runbook({ kind: 'shell', command: 'uptime' }, 'write', 5)), 'destructive', 'no such step');
    // A grant request: what its scope opens.
    const grant = (scope: string) => ({ user: '1', scope, minutes: 30, reason: 'outage' });
    assert.equal(risk(inner.grantApprovals, grant('prod:write')), 'write');
    assert.equal(risk(inner.grantApprovals, grant('tool:k8s_scale')), 'write');
    assert.equal(risk(inner.grantApprovals, grant('tool:k8s_delete_pod')), 'destructive');
    assert.equal(risk(inner.grantApprovals, grant('command:deploy')), 'write');
    assert.equal(risk(inner.grantApprovals, grant('command:stop')), 'destructive');
    // Unknown means destructive to every caller (undefined here).
    assert.equal(daemon.approvalRisk('nothing-like-it'), undefined);
  });
});
