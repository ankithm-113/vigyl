import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AgentKeyStore } from './agent-identity';
import { AuditLog } from './audit-log';
import type { VigylConfig } from './config';
import { VigylDaemon, passportChain, suggestionRisk, type CommandResult } from './daemon';
import { ApprovalDecider } from './channels/policy';
import { INBOX_OPERATOR, buildInbox } from './inbox';
import { PassportStore, issuePassport } from './passports';
import type { ParsedCommand, Supervisor } from './supervisor';

// Feature 135 follow-up: schedules and workflows act as their own agents, and that never widens anything.
let workspace: string;

const PHONE = 'a'.repeat(24);

function makeConfig(extra: Record<string, unknown>): VigylConfig {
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
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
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
    second_opinion: { enabled: false, timeout_seconds: 30 },
    ...extra,
  } as VigylConfig;
}

function parsed(overrides: Partial<ParsedCommand>): ParsedCommand {
  return { action: 'exec', target: 'repo', command: 'echo removing', isDestructive: true, description: 'Remove the thing.', requiresApproval: true, ...overrides };
}

class QueueSupervisor {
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

function daemonWith(queue: ParsedCommand[], extra: Record<string, unknown> = {}): VigylDaemon {
  return new VigylDaemon(makeConfig(extra), { supervisor: new QueueSupervisor(queue) as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-automation-identity-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

type AutomationRun = (request: string, owner: string | undefined) => Promise<CommandResult>;
type WorkflowRun = (text: string, owner: string, delegates: readonly never[]) => Promise<CommandResult>;

/** The closures the daemon wired into its scheduler and workflow service: the real paths, not a copy. */
function scheduleRun(daemon: VigylDaemon): AutomationRun {
  return (daemon as unknown as { scheduler: { options: { run: AutomationRun } } }).scheduler.options.run;
}
function workflowRun(daemon: VigylDaemon): WorkflowRun {
  return (daemon as unknown as { workflows: { options: { runRequest: WorkflowRun } } }).workflows.options.runRequest;
}

function auditLog(): AuditLog {
  return new AuditLog({ stateDir: path.join(workspace, '.vigyl') });
}

function read(command: string): ParsedCommand {
  return parsed({ command, isDestructive: false, requiresApproval: false, description: 'Read.' });
}

function install(): ParsedCommand {
  return parsed({ command: 'touch notes.txt', isDestructive: false, requiresApproval: false, description: 'Make a file.' });
}

function passports(): { keys: AgentKeyStore; store: PassportStore } {
  const keys = new AgentKeyStore(workspace);
  return { keys, store: new PassportStore(workspace, () => [keys.issuer().publicKey]) };
}

describe('passportChain', () => {
  it('adds the path default only when another agent acts', () => {
    assert.deepEqual(passportChain('agent:executor', 'agent:executor'), []);
    assert.deepEqual(passportChain('agent:schedules', 'agent:executor'), ['agent:executor']);
    assert.deepEqual(passportChain('agent:workflows', 'agent:mcp-guy'), ['agent:mcp-guy']);
  });
});

describe('schedules and workflows act as their own agents', () => {
  it("a schedule's command is audited as agent:schedules, a workflow's as agent:workflows, a typed one as the executor", async () => {
    const daemon = daemonWith([read('ls'), read('pwd'), read('ls -a')]);
    await daemon.start();
    try {
      const scheduled = await scheduleRun(daemon)('list files', PHONE);
      assert.equal(scheduled.status, 'completed');
      assert.equal(auditLog().list({ type: 'command_run' }).at(-1)?.agent, 'agent:schedules');

      const stepped = await workflowRun(daemon)('where am i', PHONE, []);
      assert.equal(stepped.status, 'completed');
      assert.equal(auditLog().list({ type: 'command_run' }).at(-1)?.agent, 'agent:workflows');

      const typed = await daemon.handleCommand('list all', () => undefined, { owner: PHONE });
      assert.equal(typed.status, 'completed');
      assert.equal(auditLog().list({ type: 'command_run' }).at(-1)?.agent, 'agent:executor');
    } finally {
      await daemon.stop();
    }
  });

  it("the executor's passport still binds a schedule: the widest scheduler passport cannot lift it", async () => {
    const { keys, store } = passports();
    store.install(issuePassport({ agent: 'agent:executor', risks: ['read'], maxAutonomy: 'standard', days: 30 }, keys.issuer()));
    store.install(issuePassport({ agent: 'agent:schedules', risks: ['read', 'write', 'destructive'], maxAutonomy: 'standard', days: 30 }, keys.issuer()));
    const daemon = daemonWith([install(), install()]);
    await daemon.start();
    try {
      const write = await scheduleRun(daemon)('install', PHONE);
      assert.equal(write.status, 'rejected');
      assert.match(write.status === 'rejected' ? write.reason : '', /agent:executor/);
      const decision = auditLog().list({ type: 'policy_decision' }).at(-1);
      assert.equal(decision?.agent, 'agent:schedules', 'the entry names the scheduler');
      assert.equal(decision?.outcome, 'denied');

      const stepped = await workflowRun(daemon)('install', PHONE, []);
      assert.equal(stepped.status, 'rejected', 'and a workflow step too');
    } finally {
      await daemon.stop();
    }
  });

  it("the scheduler's own passport restricts it, while typed requests are untouched", async () => {
    const { keys, store } = passports();
    store.install(issuePassport({ agent: 'agent:schedules', risks: ['read'], maxAutonomy: 'standard', days: 30 }, keys.issuer()));
    const daemon = daemonWith([install(), install()]);
    await daemon.start();
    try {
      const scheduled = await scheduleRun(daemon)('install', PHONE);
      assert.equal(scheduled.status, 'rejected');
      assert.match(scheduled.status === 'rejected' ? scheduled.reason : '', /agent:schedules/);
      const typed = await daemon.handleCommand('install', () => undefined, { owner: PHONE });
      assert.equal(typed.status, 'completed');
    } finally {
      await daemon.stop();
    }
  });

  it('unattended still asks for a write and refuses destructive work, whatever the passport says', async () => {
    const { keys, store } = passports();
    store.install(issuePassport({ agent: 'agent:schedules', risks: ['read', 'write', 'destructive'], maxAutonomy: 'standard', days: 30 }, keys.issuer()));
    store.install(issuePassport({ agent: 'agent:executor', risks: ['read', 'write', 'destructive'], maxAutonomy: 'standard', days: 30 }, keys.issuer()));
    const daemon = daemonWith([install(), parsed({ command: 'rm -rf build', isDestructive: true, requiresApproval: true })]);
    await daemon.start();
    try {
      const write = await scheduleRun(daemon)('install', PHONE);
      assert.equal(write.status, 'approval_required', 'an unattended write still asks a person');
      const destructive = await scheduleRun(daemon)('clean the build', PHONE);
      assert.equal(destructive.status, 'rejected', 'unattended destructive work is refused');
    } finally {
      await daemon.stop();
    }
  });

  it("approving a schedule's request names the scheduler and rechecks the executor's passport", async () => {
    const { keys, store } = passports();
    const daemon = daemonWith([install(), install()]);
    await daemon.start();
    try {
      const first = await scheduleRun(daemon)('install', PHONE);
      assert.equal(first.status, 'approval_required');
      if (first.status !== 'approval_required') return;
      const progress: string[] = [];
      const done = await daemon.approve(first.approvalId, (line) => progress.push(line), { owner: PHONE });
      assert.equal(done.status, 'completed');
      assert.ok(progress.some((line) => line.includes('for agent:schedules')));
      assert.equal(auditLog().list({ type: 'approval_granted' }).at(-1)?.agent, 'agent:schedules');
      assert.equal(auditLog().list({ type: 'command_run' }).at(-1)?.agent, 'agent:schedules');

      // The executor is narrowed to read while the second one waits: the yes no longer runs it.
      const second = await scheduleRun(daemon)('install', PHONE);
      assert.equal(second.status, 'approval_required');
      if (second.status !== 'approval_required') return;
      store.install(issuePassport({ agent: 'agent:executor', risks: ['read'], maxAutonomy: 'standard', days: 30 }, keys.issuer()));
      const refused = await daemon.approve(second.approvalId, () => undefined, { owner: PHONE });
      assert.equal(refused.status, 'rejected');
    } finally {
      await daemon.stop();
    }
  });
});

describe('policy suggestions in the inbox and the chat rule', () => {
  it('a suggestion that only adds a deny rule ranks as a write; one that removes a rule stays destructive and no chat approves it', async () => {
    const daemon = daemonWith([]);
    await daemon.start();
    try {
      const store = (daemon as unknown as { suggestionApprovals: { create(subject: unknown, reasons: string[], owner: undefined, delegates: never[], approvers: () => boolean): { id: string } } }).suggestionApprovals;
      const tighten = store.create({ kind: 'add_deny', key: 'k1', decisions: 5, summary: 'deny rm in prod', rule: { id: 'learned-1', match: { command: 'rm' }, action: 'deny', message: 'no' } }, ['needs an admin'], undefined, [], () => true);
      const loosen = store.create({ kind: 'remove_rule', key: 'k2', ruleId: 'ask-deploys', decisions: 5, summary: 'stop asking for deploys' }, ['needs an admin'], undefined, [], () => true);
      assert.equal(daemon.approvalRisk(tighten.id), 'write');
      assert.equal(daemon.approvalRisk(loosen.id), 'destructive');
      const items = buildInbox(daemon.inboxSources(), INBOX_OPERATOR);
      const tightItem = items.find((item) => item.approvalId === tighten.id);
      const looseItem = items.find((item) => item.approvalId === loosen.id);
      assert.equal(tightItem?.risk, 'write');
      assert.equal(looseItem?.risk, 'destructive');
      assert.equal(tightItem?.kind, 'decision');

      const decider = new ApprovalDecider(daemon, { chatDestructiveApproval: false });
      const refused = await decider.decide({ approvalId: loosen.id, owner: PHONE, approve: true, capabilities: { buttons: true, threads: false, biometric: false }, channel: 'slack' });
      assert.equal(refused.kind, 'refused', 'a chat never approves a suggestion that loosens the policy');
      assert.equal(daemon.approvalRisk(loosen.id), 'destructive', 'still pending after the refusal');
    } finally {
      await daemon.stop();
    }
  });
});

describe('policy suggestion risk', () => {
  it('an added deny rule is a write; removing a rule is destructive', () => {
    assert.equal(suggestionRisk({ kind: 'add_deny', key: 'k', decisions: 5, summary: 's', rule: { id: 'r', match: { command: 'x' }, action: 'deny', message: 'm' } }), 'write');
    assert.equal(suggestionRisk({ kind: 'remove_rule', key: 'k', ruleId: 'r', decisions: 5, summary: 's' }), 'destructive');
  });
});
