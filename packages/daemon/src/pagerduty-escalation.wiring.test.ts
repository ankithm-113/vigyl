/**
 * The daemon's side of escalation: which outcomes page, and that the same
 * line reaches the chats with /monitor on and the Slack listener.
 */
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { REFUSAL_COMMAND, Supervisor } from './supervisor';
import type { LlmProvider } from './llm';
import { VigylDaemon, type Escalator } from './daemon';
import type { GiveUpEvent } from './pagerduty-escalation';
import type { VigylConfig } from './config';
import type { HealthAlert } from './health';

const NL = String.fromCharCode(10);
let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-escalation-')));
  fs.writeFileSync(path.join(workspace, 'ok.js'), 'console.log("ok");');
  fs.writeFileSync(path.join(workspace, 'fail.js'), 'const value = null;' + NL + 'console.log(value.length);');
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const parse = (command: string, extra: Record<string, unknown> = {}) => ({
  action: 'run',
  target: 'script',
  command,
  isDestructive: false,
  description: 'Run the script.',
  requiresApproval: false,
  ...extra,
});
const NO_FIX = { canFix: false, filePath: '', contents: '', explanation: 'none' };
const BAD_FIX = { canFix: true, filePath: 'fail.js', contents: 'const other = undefined;' + NL + 'console.log(other.size);', explanation: 'try' };

function scripted(answers: unknown[]): Supervisor {
  const provider: LlmProvider = {
    name: 'anthropic',
    model: 'test-model',
    async structured(req: { schemaName: string }) {
      // The confidence rating (feature 63) is its own call; it does not take a scripted answer.
      if (req.schemaName === 'confidence') return { parsed: { confidence: 1, why: 'scripted' }, stopReason: 'end_turn', totalTokens: 1 } as never;
      return { parsed: answers.shift() ?? NO_FIX, stopReason: 'end_turn', totalTokens: 1 } as never;
    },
  };
  return new Supervisor({ provider: 'anthropic', api_key: 'sk-ant-test', model: 'test-model' }, { provider });
}

function makeConfig(overrides: Partial<VigylConfig> = {}): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '1:x', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'sk-ant-test', model: 'test-model' },
    mcp_servers: [],
    ws: { enabled: false, port: 8472, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    escalation: { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } },
    metrics: { datadog: { enabled: true, cache_seconds: 60, queries: [{ name: 'CPU', query: 'avg:system.cpu.user{*}', unit: '%', lower_is_worse: false }] } },
    slack: {
      enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [],
      team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '',
    },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    hitl: { require_for: ['production'], timeout_seconds: 300 },
    self_heal: { enabled: true, max_retries: 1, context_lines: 80 },
    monitor: {
      enabled: false, interval_seconds: 300, cooldown_seconds: 3600,
      cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [],
    },
    daemon: { log_level: 'error', log_retention_days: 7 },
    ...overrides,
  } as VigylConfig;
}

function recorder(): Escalator & { events: GiveUpEvent[] } {
  const events: GiveUpEvent[] = [];
  return { events, escalate: async (event) => { events.push(event); return 'sent'; } };
}

async function runOnce(
  answers: unknown[],
  options: { escalator?: Escalator; config?: VigylConfig; billing?: unknown; then?: (daemon: VigylDaemon, result: unknown) => unknown } = {},
): Promise<unknown> {
  const daemon = new VigylDaemon(options.config ?? makeConfig(), {
    supervisor: scripted(answers),
    stateDir: path.join(workspace, '.vigyl'),
    ...(options.escalator ? { escalator: options.escalator } : {}),
    ...(options.billing ? { billing: options.billing as never } : {}),
  });
  await daemon.start();
  try {
    const result = await daemon.handleCommand('run the script', () => undefined, { owner: 7 });
    return options.then ? await options.then(daemon, result) : result;
  } finally {
    await daemon.stop();
  }
}

describe('escalation when self-heal gives up', () => {
  it('escalates when the retries ran out, with the command, the output and the attempts', async () => {
    const escalator = recorder();
    const result = (await runOnce([parse('node fail.js'), BAD_FIX], { escalator })) as { status: string; reason: string };
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'retries_exhausted');
    assert.equal(escalator.events.length, 1);
    assert.equal(escalator.events[0]?.command, 'node fail.js');
    assert.equal(escalator.events[0]?.attempts, 2);
    assert.match(escalator.events[0]?.lastError ?? '', /TypeError/);
  });

  it('escalates when no fix was offered', async () => {
    const escalator = recorder();
    const result = (await runOnce([parse('node fail.js'), NO_FIX], { escalator })) as { reason: string };
    assert.equal(result.reason, 'no_patch_offered');
    assert.equal(escalator.events.length, 1);
  });

  it('does not escalate a success', async () => {
    const escalator = recorder();
    await runOnce([parse('node ok.js')], { escalator });
    assert.equal(escalator.events.length, 0);
  });

  it('does not escalate when self-heal is off (it never tried)', async () => {
    const escalator = recorder();
    const config = makeConfig({ self_heal: { enabled: false, max_retries: 1, context_lines: 80 } });
    const result = (await runOnce([parse('node fail.js')], { escalator, config })) as { reason: string };
    assert.equal(result.reason, 'disabled');
    assert.equal(escalator.events.length, 0);
  });

  it('does not escalate a refusal', async () => {
    const escalator = recorder();
    const result = (await runOnce([parse(REFUSAL_COMMAND)], { escalator })) as { status: string };
    assert.equal(result.status, 'rejected');
    assert.equal(escalator.events.length, 0);
  });

  it('does not escalate a denied approval', async () => {
    const escalator = recorder();
    await runOnce([parse('node fail.js production', { requiresApproval: true })], {
      escalator,
      then: (daemon, result) => {
        const approval = result as { status: string; approvalId: string };
        assert.equal(approval.status, 'approval_required');
        assert.equal(daemon.deny(approval.approvalId, { owner: 7 }), true);
      },
    });
    assert.equal(escalator.events.length, 0);
  });

  it('does not escalate the free-tier limit', async () => {
    const escalator = recorder();
    const billing = {
      init: async () => undefined,
      checkCommandAllowed: () => ({ allowed: false as const, message: 'limit' }),
      recordCommand: () => undefined,
    };
    const result = (await runOnce([parse('node fail.js')], { escalator, billing })) as { status: string };
    assert.equal(result.status, 'limit_reached');
    assert.equal(escalator.events.length, 0);
  });

  it('sends the same line to the chats with /monitor on and to escalation listeners', async () => {
    const escalator = recorder();
    const alerts: Array<{ chatIds: readonly number[]; alerts: readonly HealthAlert[] }> = [];
    const lines: string[] = [];
    const daemon = new VigylDaemon(makeConfig(), { supervisor: scripted([parse('node fail.js'), NO_FIX]), stateDir: path.join(workspace, '.vigyl'), escalator });
    daemon.onHealthAlerts((chatIds, sent) => alerts.push({ chatIds, alerts: sent }));
    daemon.onEscalation((line) => lines.push(line));
    daemon.enableMonitoring(42);
    await daemon.start();
    try {
      await daemon.handleCommand('run the script', () => undefined, { owner: 42 });
    } finally {
      await daemon.stop();
    }
    assert.deepEqual(lines, ['Vigyl could not fix: node fail.js']);
    assert.equal(alerts.length, 1);
    assert.deepEqual(alerts[0]?.chatIds, [42]);
    assert.deepEqual(alerts[0]?.alerts, [{ metric: 'escalation', message: 'Vigyl could not fix: node fail.js' }]);
  });

  it('is off by default: nothing is fetched and no line is sent', async (t) => {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 202 }));
    const lines: string[] = [];
    const daemon = new VigylDaemon(makeConfig(), { supervisor: scripted([parse('node fail.js'), NO_FIX]), stateDir: path.join(workspace, '.vigyl') });
    daemon.onEscalation((line) => lines.push(line));
    await daemon.start();
    try {
      const result = (await daemon.handleCommand('run the script', () => undefined, { owner: 7 })) as { reason: string };
      assert.equal(result.reason, 'no_patch_offered');
    } finally {
      await daemon.stop();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fetchMock.mock.calls.filter((call) => String(call.arguments[0]).includes('pagerduty')).length, 0);
    assert.deepEqual(lines, []);
  });

  it('when enabled with a routing key, posts once to the fixed PagerDuty host', async (t) => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (String(url).includes('pagerduty')) calls.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(null, { status: 202 });
    });
    const key = randomBytes(16).toString('hex');
    const config = makeConfig({ escalation: { pagerduty: { enabled: true, max_per_hour: 10, routing_key: key } } });
    await runOnce([parse('node fail.js'), NO_FIX], { config });
    // The escalation is fire and forget; give it a turn of the loop.
    for (let i = 0; i < 50 && calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'https://events.pagerduty.com/v2/enqueue');
    assert.equal(calls[0]?.body['routing_key'], key);
    assert.match(String(calls[0]?.body['dedup_key']), new RegExp('^vigyl-srv_[0-9a-f]{16}-[0-9a-f]{16}$'));
  });
});
