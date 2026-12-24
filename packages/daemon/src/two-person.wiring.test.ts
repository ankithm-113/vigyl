import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { VigylDaemon } from './daemon';
import type { VigylConfig } from './config';
import type { ParsedCommand, Supervisor } from './supervisor';
import { AuditLog } from './audit-log';
import { DESTRUCTIVE_CHAT_REFUSAL } from './channels/policy';

let workspace: string;

const ADMIN_A = 'a'.repeat(24);
const ADMIN_B = 'b'.repeat(24);
const MEMBER = 'c'.repeat(24);

function makeConfig(twoPerson: unknown): VigylConfig {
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
    ...(twoPerson === undefined ? {} : { two_person: twoPerson }),
  } as VigylConfig;
}

function parsed(overrides: Partial<ParsedCommand>): ParsedCommand {
  return {
    action: 'exec',
    target: 'repo',
    command: 'echo removing',
    isDestructive: true,
    description: 'Remove the thing.',
    requiresApproval: true,
    ...overrides,
  };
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

function writeTeam(): void {
  const dir = path.join(workspace, '.vigyl');
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString();
  const members = [
    { deviceId: ADMIN_A, name: 'Asha', role: 'admin', addedAt: at },
    { deviceId: ADMIN_B, name: 'Bo', role: 'admin', addedAt: at },
    { deviceId: MEMBER, name: 'Cy', role: 'member', addedAt: at },
  ];
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({ members, invites: [] }));
}

const RULES = { rules: [{ id: 'destructive-two', min_risk: 'destructive', approver_role: 'admin' }] };

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-two-person-')));
  writeTeam();
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function daemonWith(queue: ParsedCommand[], twoPerson: unknown = RULES): VigylDaemon {
  return new VigylDaemon(makeConfig(twoPerson), { supervisor: new QueueSupervisor(queue) as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
}

describe('two-person approvals in the daemon', () => {
  it('needs two distinct admins, refuses a destructive second yes from a chat, and audits both', async () => {
    const daemon = daemonWith([parsed({})]);
    await daemon.start();
    try {
      const request = await daemon.handleCommand('remove it', () => undefined, { owner: 'discord:9' });
      assert.equal(request.status, 'approval_required');
      if (request.status !== 'approval_required') return;
      assert.ok(request.reasons.some((reason) => reason.includes('two different approvers')));
      const id = request.approvalId;

      // The requester cannot be one of the two.
      const own = await daemon.approve(id, () => undefined, { owner: 'discord:9' });
      assert.equal(own.status, 'rejected');
      // A member does not pass the rule's role.
      const member = await daemon.approve(id, () => undefined, { owner: MEMBER });
      assert.equal(member.status, 'rejected');

      // First admin, from the app: recorded, still pending.
      const first = await daemon.approve(id, () => undefined, { owner: ADMIN_A });
      assert.equal(first.status, 'approval_required');
      assert.ok(first.status === 'approval_required' && first.reasons[0]!.startsWith('first approval recorded'));
      // The same admin again does not count.
      const again = await daemon.approve(id, () => undefined, { owner: ADMIN_A });
      assert.equal(again.status, 'rejected');

      // The second admin from a chat channel: the channel rule still applies to the second yes.
      const chat = await daemon.channels.decider.decide({
        approvalId: id,
        owner: ADMIN_B,
        approve: true,
        capabilities: { buttons: true, threads: false, biometric: false },
        channel: 'telegram',
      });
      assert.deepEqual(chat, { kind: 'refused', message: DESTRUCTIVE_CHAT_REFUSAL });
      assert.equal(daemon.approvalRisk(id), 'destructive', 'still pending after the refused chat yes');

      // The second admin from the app: it runs.
      const second = await daemon.approve(id, () => undefined, { owner: ADMIN_B });
      assert.equal(second.status, 'completed');
      assert.equal(daemon.approvalRisk(id), undefined, 'consumed');

      const entries = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).entries().filter((entry) => entry.type === 'approval_granted');
      const partial = entries.find((entry) => entry.outcome === 'pending' && entry.detail['twoPerson'] === 'first');
      assert.ok(partial);
      assert.equal(partial.actor, ADMIN_A);
      assert.equal(typeof partial.detail['approvalRef'], 'string');
      assert.equal(typeof partial.detail['at'], 'string');
      const done = entries.find((entry) => entry.outcome === 'success');
      assert.ok(done);
      assert.equal(done.actor, ADMIN_B);
      assert.deepEqual((done.detail['approvers'] as Array<{ by: string }>).map((vote) => vote.by), [ADMIN_A, ADMIN_B]);
      assert.equal(done.detail['approvalRef'], partial.detail['approvalRef']);
      const refused = entries.filter((entry) => entry.outcome === 'denied' && entry.detail['twoPerson'] === 'refused');
      assert.deepEqual(refused.map((entry) => entry.detail['failure']), ['requester', 'wrong_owner', 'same_approver']);
    } finally {
      await daemon.stop();
    }
  });

  it('leaves an approval no rule matches with one approver', async () => {
    const daemon = daemonWith([parsed({ command: 'echo pushed', isDestructive: false })]);
    await daemon.start();
    try {
      const request = await daemon.handleCommand('push', () => undefined, { owner: 'discord:9' });
      assert.equal(request.status, 'approval_required');
      if (request.status !== 'approval_required') return;
      assert.ok(!request.reasons.some((reason) => reason.includes('two different approvers')));
      const result = await daemon.approve(request.approvalId, () => undefined, { owner: 'discord:9' });
      assert.notEqual(result.status, 'approval_required');
      assert.equal(daemon.approvalRisk(request.approvalId), undefined);
    } finally {
      await daemon.stop();
    }
  });
});
