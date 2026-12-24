import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { VigylDaemon } from './daemon';
import type { VigylConfig } from './config';
import type { ParsedCommand, Supervisor } from './supervisor';

let workspace: string;

const ADMIN_A = 'a'.repeat(24);
const ADMIN_B = 'b'.repeat(24);
const MEMBER = 'c'.repeat(24);

function makeConfig(extra: Record<string, unknown> = {}): VigylConfig {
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
    ...extra,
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


beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-team-process-')));
  writeTeam();
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const STATE = (): string => path.join(workspace, '.vigyl');

function daemonWith(queue: ParsedCommand[], extra: Record<string, unknown> = {}): VigylDaemon {
  return new VigylDaemon(makeConfig(extra), { supervisor: new QueueSupervisor(queue) as unknown as Supervisor, stateDir: STATE() });
}

/** An uptime SLO whose 30-day budget is `badMinutes` of a 99.9% objective (43.2 bad minutes is all of it). */
function writeSlo(badMinutes: number): void {
  fs.writeFileSync(path.join(STATE(), 'slos.json'), JSON.stringify({ slos: [{ service: 'api', objective: 99.9, window: '30d', sli: { source: 'uptime' } }] }));
  const now = Date.now();
  const lines: string[] = [];
  // One sample a minute for 30 days.
  for (let m = 30 * 24 * 60 - 1; m >= 0; m--) lines.push(JSON.stringify({ t: now - m * 60_000, up: m >= badMinutes }));
  fs.mkdirSync(path.join(STATE(), 'slo'), { recursive: true });
  fs.writeFileSync(path.join(STATE(), 'slo', 'api.jsonl'), lines.join(String.fromCharCode(10)) + String.fromCharCode(10));
}

const DEPLOY = parsed({ action: 'deploy', command: 'echo deploying api', isDestructive: false, requiresApproval: false, description: 'Deploy the api.' });

describe('the error budget and deploys', () => {
  it('adds "error budget low" to a deploy when under 25%, and a healthy budget adds nothing', async () => {
    writeSlo(40);
    const daemon = daemonWith([DEPLOY, { ...DEPLOY }]);
    await daemon.start();
    try {
      await daemon.teamProcess.refreshSlos();
      const low = await daemon.handleCommand('deploy the api', () => undefined, { owner: 'discord:9' });
      assert.equal(low.status, 'approval_required');
      assert.ok(low.status === 'approval_required' && low.reasons.some((reason) => reason.startsWith('error budget low: api has')));

      writeSlo(0);
      await daemon.teamProcess.refreshSlos();
      const fine = await daemon.handleCommand('deploy the api', () => undefined, { owner: 'discord:9' });
      assert.notEqual(fine.status, 'approval_required');
      assert.notEqual(fine.status, 'rejected');
    } finally {
      await daemon.stop();
    }
  });

  it('refuses a deploy only with block_when_exhausted and an exhausted budget', async () => {
    writeSlo(60);
    const daemon = daemonWith([DEPLOY], { slo: { low_budget_percent: 25, block_when_exhausted: true, sample_seconds: 60 } });
    await daemon.start();
    try {
      await daemon.teamProcess.refreshSlos();
      const refused = await daemon.handleCommand('deploy the api', () => undefined, { owner: 'discord:9' });
      assert.equal(refused.status, 'rejected');
      assert.ok(refused.status === 'rejected' && refused.reason.includes('error budget is exhausted'));
    } finally {
      await daemon.stop();
    }
  });
});

describe('team-process commands through the daemon', () => {
  it('opens a war room, claims a task and answers /scorecard and /slo without the model', async () => {
    const daemon = daemonWith([]);
    await daemon.start();
    try {
      const opened = await daemon.handleCommand('/incident open SEV2 checkout errors', () => undefined, { owner: ADMIN_A });
      assert.equal(opened.status, 'tool_result');
      const id = opened.status === 'tool_result' ? (opened.text.match(new RegExp('inc-[0-9]{8}-[0-9a-f]{6}')) ?? [''])[0] : '';
      assert.ok(id !== '');
      const frames: unknown[] = [];
      daemon.warRooms.on((view) => frames.push(view));
      const room = await daemon.handleCommand('/warroom ' + id, () => undefined, { owner: ADMIN_A });
      assert.ok(room.status === 'tool_result' && room.text.includes('War room ' + id));
      const claim = await daemon.handleCommand('/warroom claim check the payment provider', () => undefined, { owner: ADMIN_B });
      assert.ok(claim.status === 'tool_result' && claim.text.includes('check the payment provider - Bo'));
      await daemon.handleCommand('/incident status ' + id + ' identified', () => undefined, { owner: ADMIN_A });
      assert.ok(frames.length >= 3, 'open, claim and the incident change were pushed');
      const card = await daemon.handleCommand('/scorecard ' + id, () => undefined, { owner: ADMIN_A });
      assert.ok(card.status === 'tool_result' && card.text.includes('time to acknowledge'));
      const slo = await daemon.handleCommand('/slo', () => undefined, { owner: ADMIN_A });
      assert.ok(slo.status === 'tool_result' && slo.text.includes('No SLOs'));
      const impact = await daemon.handleCommand('/impact ' + id, () => undefined, { owner: ADMIN_A });
      assert.ok(impact.status === 'tool_result' && impact.text.includes('not enough data'));
    } finally {
      await daemon.stop();
    }
  });

  it('sends a handover only after its approval, through daemon.approve', async () => {
    const dir = STATE();
    const start = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const end = new Date(Date.now() - 60_000).toISOString();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const at = new Date().toISOString();
    fs.writeFileSync(path.join(dir, 'oncall.json'), JSON.stringify({
      shifts: [
        { id: 'sh_aaaaaaaaaaaa', deviceId: ADMIN_A, start, end, createdBy: 'owner', createdAt: at },
        { id: 'sh_bbbbbbbbbbbb', deviceId: MEMBER, start: end, end: later, createdBy: 'owner', createdAt: at },
      ],
    }));
    const daemon = daemonWith([]);
    await daemon.start();
    try {
      const drafted = await daemon.teamProcess.handovers.tick();
      assert.equal(drafted.length, 1, 'the shift that just ended');
      const id = drafted[0]!.id;
      const send = await daemon.handleCommand('/handover send ' + id, () => undefined, { owner: ADMIN_A });
      assert.equal(send.status, 'approval_required');
      if (send.status !== 'approval_required') return;
      assert.equal(daemon.approvalRisk(send.approvalId), 'write');
      // Cy, a member taking over, cannot read it yet.
      const early = await daemon.handleCommand('/handover show ' + id, () => undefined, { owner: MEMBER });
      assert.ok(early.status === 'tool_result' && early.isError);
      const done = await daemon.approve(send.approvalId, () => undefined, { owner: ADMIN_A });
      assert.ok(done.status === 'tool_result' && !done.isError && done.text.includes('Sent to Cy'));
      const read = await daemon.handleCommand('/handover show ' + id, () => undefined, { owner: MEMBER });
      assert.ok(read.status === 'tool_result' && !read.isError);
    } finally {
      await daemon.stop();
    }
  });
});
