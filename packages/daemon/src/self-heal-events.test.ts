import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Supervisor } from './supervisor';
import type { LlmProvider } from './llm';
import { VigylDaemon, type SelfHealEvent } from './daemon';
import { selfHealNotice } from './slack';
import type { VigylConfig } from './config';

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-heal-events-')));
  fs.writeFileSync(path.join(workspace, 'ok.js'), 'console.log("ok");');
  // A TypeError: the monitor classifies it with its file, so self-heal can patch it.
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
function scripted(answers: unknown[]): Supervisor {
  const provider: LlmProvider = {
    name: 'anthropic',
    model: 'test-model',
    async structured(req: { schemaName: string }) {
      // The confidence rating (feature 63) is its own call; it does not take a scripted answer.
      if (req.schemaName === 'confidence') return { parsed: { confidence: 1, why: 'scripted' }, stopReason: 'end_turn', totalTokens: 1 } as never;
      const parsed = answers.shift() ?? { canFix: false, filePath: '', contents: '', explanation: 'none' };
      return { parsed, stopReason: 'end_turn', totalTokens: 1 } as never;
    },
  };
  return new Supervisor({ provider: 'anthropic', api_key: 'sk-ant-test', model: 'test-model' }, { provider });
}

function makeConfig(): VigylConfig {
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

async function run(answers: unknown[], listeners: Array<(event: SelfHealEvent) => void>): Promise<void> {
  const daemon = new VigylDaemon(makeConfig(), { supervisor: scripted(answers), stateDir: path.join(workspace, '.vigyl') });
  for (const listener of listeners) daemon.onSelfHeal(listener);
  await daemon.start();
  try {
    await daemon.handleCommand('run the failing script', () => undefined);
  } finally {
    await daemon.stop();
  }
}

describe('self-heal events', () => {
  it('reports a fix, with the attempts and the patched file', async () => {
    const seen: SelfHealEvent[] = [];
    await run([PARSE, { canFix: true, filePath: 'fail.js', contents: 'console.log("fixed");', explanation: 'stop throwing' }],
      [(event) => seen.push(event)]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.success, true);
    assert.equal(seen[0]?.attempts, 2);
    assert.equal(seen[0]?.command, 'node fail.js');
    assert.deepEqual(seen[0]?.patchedFiles, ['fail.js']);
  });

  it('reports a patch that did not fix it', async () => {
    const seen: SelfHealEvent[] = [];
    await run([PARSE, { canFix: true, filePath: 'fail.js', contents: 'const other = undefined;' + String.fromCharCode(10) + 'console.log(other.size);', explanation: 'try' }],
      [(event) => seen.push(event)]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.success, false);
    assert.equal(seen[0]?.attempts, 2);
  });

  it('says nothing when no patch was written', async () => {
    const seen: SelfHealEvent[] = [];
    await run([PARSE], [(event) => seen.push(event)]);
    assert.equal(seen.length, 0);
  });

  it('a listener that throws does not break the command or the others', async () => {
    const seen: SelfHealEvent[] = [];
    await run([PARSE, { canFix: true, filePath: 'fail.js', contents: 'console.log("fixed");', explanation: 'fix' }], [
      () => {
        throw new Error('listener exploded');
      },
      (event) => seen.push(event),
    ]);
    assert.equal(seen.length, 1);
  });

  it('stops after unsubscribing', async () => {
    const seen: SelfHealEvent[] = [];
    const daemon = new VigylDaemon(makeConfig(), {
      supervisor: scripted([PARSE, { canFix: true, filePath: 'fail.js', contents: 'console.log("fixed");', explanation: 'fix' }]),
      stateDir: path.join(workspace, '.vigyl'),
    });
    const stop = daemon.onSelfHeal((event) => seen.push(event));
    stop();
    await daemon.start();
    try {
      await daemon.handleCommand('run the failing script', () => undefined);
    } finally {
      await daemon.stop();
    }
    assert.equal(seen.length, 0);
  });
});

describe('selfHealNotice', () => {
  it('names the command, the patches and the files on a fix', () => {
    const text = selfHealNotice({ command: 'npm run build', description: '', attempts: 2, success: true, patchedFiles: ['src/a.ts'] });
    assert.match(text, /fixed "npm run build" after 1 patch[.]/);
    assert.match(text, /Patched: src[/]a[.]ts[.]/);
  });

  it('says it needs you when it gave up, with the plural', () => {
    const text = selfHealNotice({ command: 'npm test', description: '', attempts: 4, success: false, patchedFiles: [] });
    assert.match(text, /could not fix "npm test" after 3 patches[.] It needs you[.]/);
    assert.doesNotMatch(text, /Patched:/);
  });
});
