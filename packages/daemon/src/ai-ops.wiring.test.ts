/**
 * Part 3 features 184 and 186 through the daemon: an approved
 * inference_restart is refused while a person's incident is open unless the
 * call carries incident_override, and llm_apps reads its key from .env only.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { INVESTIGATOR_ACTOR } from './autonomy-service';
import { CONFIG_FILENAME, loadConfig, resetConfig, type VigylConfig } from './config';
import { VigylDaemon, type CommandResult } from './daemon';
import { setLogLevel } from './logger';
import type { McpClientLike } from './mcp-guy';
import type { Supervisor, ToolChoice } from './supervisor';

const noop = (): void => undefined;
let workspace: string;
let daemon: VigylDaemon | undefined;
const calls: Array<{ name: string; args: unknown }> = [];

class FakeSupervisor {
  readonly choices: ToolChoice[] = [];
  async parseCommand(): Promise<never> {
    throw new Error('no parse queued');
  }
  async chooseTool(): Promise<ToolChoice> {
    return this.choices.shift() ?? { toolName: 'none', argsJson: '{}', description: '' };
  }
  async generatePatch(): Promise<undefined> {
    return undefined;
  }
}

const mcpFactory = async (): Promise<McpClientLike> => ({
  listTools: async () => ({ tools: [{ name: 'inference_restart', annotations: { readOnlyHint: false, destructiveHint: false } }] }),
  callTool: async ({ name, arguments: args }) => {
    calls.push({ name, args });
    return { content: [{ type: 'text', text: 'restarted' }] };
  },
  close: async () => undefined,
});

function config(): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [42] },
    provider: 'anthropic',
    anthropic: { api_key: 'unused-in-tests', model: 'test-model' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [{ name: 'inference', command: 'unused', args: [], env: {} }],
    hitl: { require_for: [], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as unknown as VigylConfig;
}

async function start(): Promise<{ d: VigylDaemon; s: FakeSupervisor }> {
  const s = new FakeSupervisor();
  const billing = { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: noop, refundCommand: noop };
  const d = new VigylDaemon(config(), { supervisor: s as unknown as Supervisor, billing, mcpFactory, stateDir: path.join(workspace, '.vigyl') });
  await d.start();
  daemon = d;
  return { d, s };
}

/** Ask for a restart, approve it, and return what the approval ran. */
async function approvedRestart(d: VigylDaemon, s: FakeSupervisor, args: Record<string, unknown>): Promise<CommandResult> {
  s.choices.push({ toolName: 'inference_restart', argsJson: JSON.stringify({ backend: 'triton', model: 'resnet', ...args }), description: 'Restart the model.' });
  const asked = await d.handleCommand('is the resnet model ok', noop, { owner: 42 });
  assert.equal(asked.status, 'approval_required', JSON.stringify(asked));
  return d.approve(asked.status === 'approval_required' ? asked.approvalId : '', noop, { owner: 42 });
}

const text = (r: CommandResult): string => JSON.stringify(r);

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-aiops-wire-')));
  calls.length = 0;
});

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('inference_restart during an incident (feature 186)', () => {
  it('an approved restart is refused while an incident is open, and the tool is never called', async () => {
    const { d, s } = await start();
    d.incidents.open({ title: 'API down', owner: '42' });
    const result = await approvedRestart(d, s, {});
    assert.match(text(result), /incident.s. are open/);
    assert.equal(calls.length, 0);
  });

  it('with incident_override: true it is sent', async () => {
    const { d, s } = await start();
    d.incidents.open({ title: 'API down', owner: '42' });
    await approvedRestart(d, s, { incident_override: true, reason: 'the model is the cause' });
    assert.deepEqual(calls.map((c) => c.name), ['inference_restart']);
  });

  it('with no open incident it is sent', async () => {
    const { d, s } = await start();
    await approvedRestart(d, s, {});
    assert.deepEqual(calls.map((c) => c.name), ['inference_restart']);
  });

  it('an investigator note does not count as an open incident', async () => {
    const { d, s } = await start();
    d.incidents.open({ title: 'Investigator: odd latency', owner: INVESTIGATOR_ACTOR });
    await approvedRestart(d, s, {});
    assert.deepEqual(calls.map((c) => c.name), ['inference_restart']);
  });
});

describe('llm_apps key (feature 184)', () => {
  const VARS = ['VIGYL_CONFIG', 'VIGYL_WORKSPACE', 'TELEGRAM_BOT_TOKEN', 'VIGYL_ALLOWED_CHAT_IDS', 'OPENAI_API_KEY', 'VIGYL_PROVIDER', 'VIGYL_MODEL', 'VIGYL_LLM_APPS_KEY', 'AIOPS_TEST_APPS_KEY', 'AIOPS_TEST_ADMIN_KEY', 'OPENAI_ADMIN_KEY', 'ANTHROPIC_ADMIN_KEY'];
  let saved: Record<string, string | undefined> = {};
  let file = '';

  beforeEach(() => {
    saved = {};
    for (const v of VARS) { saved[v] = process.env[v]; delete process.env[v]; }
    file = path.join(workspace, CONFIG_FILENAME);
    resetConfig();
    setLogLevel('error');
  });
  afterEach(() => {
    for (const v of VARS) { if (saved[v] === undefined) delete process.env[v]; else process.env[v] = saved[v]; }
    resetConfig();
    setLogLevel('info');
  });

  const write = (llmApps: Record<string, unknown>) =>
    fs.writeFileSync(file, JSON.stringify({ workspace_root: workspace, telegram: { bot_token: 'test-bot-token', allowed_chat_ids: [42] }, openai: { api_key: 'test-openai-key' }, llm_apps: llmApps }));

  it('refuses the key in the config file', () => {
    write({ enabled: true, key_value: 'in-the-file' });
    assert.throws(() => loadConfig(file), /llm_apps.key_value must not be in/);
  });

  it('reads the key from the variable key_env names, and is empty without it', () => {
    write({ enabled: true, key_env: 'AIOPS_TEST_APPS_KEY' });
    process.env['AIOPS_TEST_APPS_KEY'] = 'test-apps-key';
    assert.equal(loadConfig(file).llm_apps?.key_value, 'test-apps-key');
    resetConfig();
    delete process.env['AIOPS_TEST_APPS_KEY'];
    assert.equal(loadConfig(file).llm_apps?.key_value, '');
  });

  it('refuses another service secret as the key variable', () => {
    write({ enabled: true, key_env: 'OPENAI_API_KEY' });
    assert.throws(() => loadConfig(file), /must not be OPENAI_API_KEY/);
  });

  it('the cost APIs are off by default, and their Admin keys come from .env only', () => {
    write({ enabled: true });
    const off = loadConfig(file).llm_apps?.usage_apis;
    assert.equal(off?.openai.enabled, false);
    assert.equal(off?.anthropic.enabled, false);
    resetConfig();

    write({ enabled: true, usage_apis: { anthropic: { enabled: true, admin_key_env: 'AIOPS_TEST_ADMIN_KEY' } } });
    process.env['AIOPS_TEST_ADMIN_KEY'] = 'test-admin-value';
    assert.equal(loadConfig(file).llm_apps?.usage_apis.anthropic.admin_key_value, 'test-admin-value');
    resetConfig();

    write({ enabled: true, usage_apis: { openai: { enabled: true, admin_key_value: 'in-the-file' } } });
    assert.throws(() => loadConfig(file), /usage_apis.openai.admin_key_value must not be in/);
    resetConfig();
    // Not the model key Vigyl uses, nor the key apps send to the receiver.
    write({ enabled: true, usage_apis: { openai: { enabled: true, admin_key_env: 'OPENAI_API_KEY' } } });
    assert.throws(() => loadConfig(file), /admin_key_env must not be OPENAI_API_KEY/);
    resetConfig();
    write({ enabled: true, key_env: 'AIOPS_TEST_APPS_KEY', usage_apis: { anthropic: { enabled: true, admin_key_env: 'AIOPS_TEST_APPS_KEY' } } });
    assert.throws(() => loadConfig(file), /admin_key_env must not be AIOPS_TEST_APPS_KEY/);
  });
});
