import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AgentKeyStore } from './agent-identity';
import { AuditLog } from './audit-log';
import type { VigylConfig } from './config';
import { VigylDaemon } from './daemon';
import { PassportStore, issuePassport } from './passports';
import type { ParsedCommand, Supervisor } from './supervisor';
import { TotpStore, base32Decode, totpCode } from './totp';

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
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-agent-wiring-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('step-up in the daemon', () => {
  it('a destructive approval needs a TOTP code from the approving device, once', async () => {
    const daemon = daemonWith([parsed({})], { step_up: { rules: [{ id: 'destructive', min_risk: 'destructive', factor: 'totp' }] } });
    await daemon.start();
    try {
      const request = await daemon.handleCommand('remove it', () => undefined, { owner: PHONE });
      assert.equal(request.status, 'approval_required');
      if (request.status !== 'approval_required') return;
      assert.deepEqual(request.stepUp, { factor: 'totp', rule: 'destructive' });
      assert.ok(request.reasons.some((reason) => reason.includes('step-up rule "destructive"')));

      // The app's approve without a code (or before enrolment) is refused and the approval waits.
      const bare = await daemon.approve(request.approvalId, () => undefined, { owner: PHONE });
      assert.equal(bare.status, 'rejected');
      assert.match(bare.status === 'rejected' ? bare.reason : '', /step-up/);

      const { secret } = new TotpStore(workspace).enroll(PHONE);
      const code = totpCode(base32Decode(secret), Date.now());
      const progress: string[] = [];
      const done = await daemon.approve(request.approvalId, (line) => progress.push(line), { owner: PHONE, stepUp: { totp: code } });
      assert.equal(done.status, 'completed');
      assert.ok(progress.some((line) => line.includes('approved by ' + PHONE + ' for agent:executor')));

      const granted = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).list({ type: 'approval_granted' }).at(-1);
      assert.equal(granted?.agent, 'agent:executor');
      assert.equal(granted?.actor, PHONE);
      assert.equal(granted?.detail['stepUp'], 'totp');
      const ran = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).list({ type: 'command_run' }).at(-1);
      assert.equal(ran?.agent, 'agent:executor');
    } finally {
      await daemon.stop();
    }
  });
});

describe('passports in the daemon', () => {
  it("a revoked passport makes the executor read-only; a valid one cannot lift the HITL gate", async () => {
    const keys = new AgentKeyStore(workspace);
    const store = new PassportStore(workspace, () => [keys.issuer().publicKey]);
    store.install(issuePassport({ agent: 'agent:executor', risks: ['read', 'write', 'destructive'], maxAutonomy: 'standard', days: 30 }, keys.issuer()));
    const daemon = daemonWith([
      parsed({ command: 'echo removing' }),
      parsed({ command: 'npm install', isDestructive: false, requiresApproval: false }),
      parsed({ command: 'ls', isDestructive: false, requiresApproval: false }),
    ]);
    await daemon.start();
    try {
      // The widest passport still leaves the destructive command waiting for a person.
      const wide = await daemon.handleCommand('remove it', () => undefined, { owner: PHONE });
      assert.equal(wide.status, 'approval_required');

      store.revoke('agent:executor');
      const write = await daemon.handleCommand('install', () => undefined, { owner: PHONE });
      assert.equal(write.status, 'rejected');
      assert.match(write.status === 'rejected' ? write.reason : '', /agent:executor is read-only/);
      const read = await daemon.handleCommand('list', () => undefined, { owner: PHONE });
      assert.equal(read.status, 'completed');

      const decision = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).list({ type: 'policy_decision' }).at(-1);
      assert.equal(decision?.agent, 'agent:executor');
      assert.equal(decision?.outcome, 'denied');
    } finally {
      await daemon.stop();
    }
  });
});
