/**
 * Recordings and analytics wired into the daemon: every executor run of a
 * request is recorded under its owner, the result carries the last
 * recording's id, and approval audit entries carry the reference analytics
 * pairs on.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Supervisor } from './supervisor';
import type { LlmProvider } from './llm';
import { VigylDaemon } from './daemon';
import type { VigylConfig } from './config';
import { AuditLog, approvalRef } from './audit-log';
import { computeAnalytics } from './analytics';
import { RecordingStore, castText } from './recordings';

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-rec-wiring-')));
  fs.writeFileSync(path.join(workspace, 'fail.js'), 'const value = null;' + String.fromCharCode(10) + 'console.log(value.length);');
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const PARSE = {
  action: 'run',
  target: 'script',
  command: 'node fail.js',
  isDestructive: false,
  description: 'Run the script.',
  requiresApproval: false,
};

/** Answers the model's calls in order: first the parse, then patches. */
// Feature 63 rates each parse and patch with a second call, which takes the next answer.
const RATED = { confidence: 0.9, why: 'test rating' };

function scripted(answers: unknown[]): Supervisor {
  const provider: LlmProvider = {
    name: 'anthropic',
    model: 'test-model',
    async structured() {
      const parsed = answers.shift() ?? { canFix: false, filePath: '', contents: '', explanation: 'none' };
      return { parsed, stopReason: 'end_turn', totalTokens: 1 } as never;
    },
  };
  return new Supervisor({ provider: 'anthropic', api_key: 'test-key', model: 'test-model' }, { provider });
}

function makeConfig(): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '1:x', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'test-key', model: 'test-model' },
    mcp_servers: [],
    ws: { enabled: false, port: 8472, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    escalation: { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } },
    metrics: { datadog: { enabled: true, cache_seconds: 60, queries: [{ name: 'CPU', query: 'avg:system.cpu.user{*}', unit: '%', lower_is_worse: false }] } },
    saml: { enabled: false, idp: {}, allowed_email_domains: [], admin_emails: [], required: false, session_hours: 8 },
    slack: {
      enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [],
      team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '',
    },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    hitl: { require_for: ['production', 'delete', 'push'], timeout_seconds: 300 },
    self_heal: { enabled: true, max_retries: 1, context_lines: 80 },
    monitor: {
      enabled: false, interval_seconds: 300, cooldown_seconds: 3600,
      cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [],
      anomaly: { enabled: false, window_samples: 100, min_samples: 20, warn_sigma: 3, critical_sigma: 4, consecutive: 2, cooldown_minutes: 30 },
    },
    audit: { retention_days: 365 },
    incidents: { default_severity: 'SEV3', timeline_lead_minutes: 30, memory: { embeddings: false }, status_updates: { slack_webhook_url: '', webhook_url: '', next_update_minutes: 30 } },
    status_page: { title: 'Service status', history_days: 90, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as VigylConfig;
}

function withRecordings(config: VigylConfig, enabled: boolean): VigylConfig {
  return { ...config, recordings: { enabled, retention_days: 30, max_mb: 50, terminal: true } };
}

function store(): RecordingStore {
  return new RecordingStore({ stateDir: path.join(workspace, '.vigyl'), settings: { enabled: true, retention_days: 30, max_mb: 50, terminal: true } });
}

describe('recordings in the daemon', () => {
  it('records each attempt under the owner and returns the last recording id', async () => {
    const fix = { canFix: true, filePath: 'fail.js', contents: 'console.log("fixed");', explanation: 'stop throwing' };
    const daemon = new VigylDaemon(withRecordings(makeConfig(), true), { supervisor: scripted([PARSE, RATED, fix, RATED]), stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    let result;
    try {
      result = await daemon.handleCommand('run the failing script', () => undefined, { owner: 'dashboard:local' });
    } finally {
      await daemon.stop();
    }
    assert.equal(result.status, 'completed');
    assert.ok('recordingId' in result && typeof result.recordingId === 'string');
    const list = store().list();
    assert.equal(list.length, 2, 'one recording per attempt');
    assert.ok(list.every((meta) => meta.owner === 'dashboard:local' && meta.kind === 'command'));
    assert.equal(list[0]?.id, result.recordingId, 'the newest is the last attempt');
    const first = store().read(list[1]?.id ?? '');
    assert.ok(first);
    assert.match(castText(first), /TypeError/);
    assert.notEqual(list[1]?.exitCode, 0);
    assert.equal(list[0]?.exitCode, 0);
  });

  it('records nothing and adds no id when recordings are off', async () => {
    const daemon = new VigylDaemon(withRecordings(makeConfig(), false), { supervisor: scripted([PARSE]), stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    let result;
    try {
      result = await daemon.handleCommand('run the failing script', () => undefined, { owner: 'dashboard:local' });
    } finally {
      await daemon.stop();
    }
    assert.equal('recordingId' in result, false);
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'recordings')), false);
  });
});

describe('approval references in the audit log', () => {
  it('writes the same reference on the request and the decision, and analytics pairs them', async () => {
    const parse = { ...PARSE, requiresApproval: true, description: 'Run it after a yes.' };
    const daemon = new VigylDaemon(makeConfig(), { supervisor: scripted([parse]), stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    try {
      const asked = await daemon.handleCommand('run the failing script', () => undefined, { owner: '777' });
      assert.equal(asked.status, 'approval_required');
      const approvalId = asked.status === 'approval_required' ? asked.approvalId : '';
      await daemon.approve(approvalId, () => undefined, { owner: '777' });
      const entries = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).entries();
      const requested = entries.find((e) => e.type === 'approval_requested');
      const granted = entries.find((e) => e.type === 'approval_granted');
      assert.equal(requested?.detail['approvalRef'], approvalRef(approvalId));
      assert.equal(granted?.detail['approvalRef'], approvalRef(approvalId));
      assert.equal(JSON.stringify(entries).includes(approvalId), false, 'the live approval id itself is not written');
      const result = computeAnalytics({ audit: entries, incidents: [], now: Date.now() + 1000, label: (owner) => owner });
      assert.equal(result.approvalLatency.points, 1);
      assert.equal(result.approvalLatency.byChannel[0]?.channel, 'telegram');
    } finally {
      await daemon.stop();
    }
  });
});
