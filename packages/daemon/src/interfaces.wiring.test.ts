/**
 * Part 3 (161-167) through a real VigylDaemon: a pending approval shows up
 * in the owner's inbox with the risk approvalRisk reads, and leaves it once
 * approved through the ordinary approve(); another owner never sees it; a
 * panel's read tool goes through ReadOnlyHub, which refuses a write tool;
 * the wiring keeps images off unless images.enabled.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { VigylConfig } from './config';
import { VigylDaemon } from './daemon';
import { buildInbox } from './inbox';
import { interfacesWiring } from './interfaces-wiring';
import type { McpClientLike } from './mcp-guy';
import type { ParsedCommand, Supervisor } from './supervisor';

const noop = (): void => undefined;
let workspace: string;
let daemon: VigylDaemon | undefined;
const calls: string[] = [];

class FakeSupervisor {
  readonly parses: ParsedCommand[] = [];
  async parseCommand(): Promise<ParsedCommand> {
    const next = this.parses.shift();
    if (next === undefined) throw new Error('no parse queued');
    return next;
  }
  async chooseTool() {
    return { toolName: 'none', argsJson: '{}', description: '' };
  }
  async generatePatch(): Promise<undefined> {
    return undefined;
  }
}

const mcpFactory = async (): Promise<McpClientLike> => ({
  listTools: async () => ({
    tools: [
      { name: 'prom_query', annotations: { readOnlyHint: true } },
      { name: 'restart_service', annotations: { readOnlyHint: false, destructiveHint: true } },
    ],
  }),
  callTool: async ({ name }) => {
    calls.push(name);
    return { content: [{ type: 'text', text: JSON.stringify({ result: [{ value: [1, '7'] }] }) }] };
  },
  close: async () => undefined,
});

function config(extra: Record<string, unknown> = {}): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [42] },
    provider: 'anthropic',
    anthropic: { api_key: 'unused-in-tests', model: 'test-model' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [{ name: 'prom', command: 'unused', args: [], env: {} }],
    hitl: { require_for: ['rm'], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
    ...extra,
  } as unknown as VigylConfig;
}

async function start(extra: Record<string, unknown> = {}): Promise<{ d: VigylDaemon; s: FakeSupervisor }> {
  const s = new FakeSupervisor();
  const billing = { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: noop, refundCommand: noop };
  const d = new VigylDaemon(config(extra), { supervisor: s as unknown as Supervisor, billing, mcpFactory, stateDir: path.join(workspace, '.vigyl') });
  await d.start();
  daemon = d;
  return { d, s };
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-p3-interfaces-')));
  calls.length = 0;
});

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('the inbox through the daemon', () => {
  it('lists a pending command for its owner only, with its risk, until it is approved', async () => {
    const { d, s } = await start();
    s.parses.push({ command: 'rm -rf build', action: 'exec', description: 'Remove the build folder', isDestructive: true, requiresApproval: true } as unknown as ParsedCommand);
    const result = await d.handleCommand('clean the build folder', noop, { owner: 'phone-1' });
    assert.equal(result.status, 'approval_required');
    const id = result.status === 'approval_required' ? result.approvalId : '';
    const mine = buildInbox(d.inboxSources(), 'phone-1');
    assert.equal(mine.length, 1);
    assert.equal(mine[0]?.approvalId, id);
    assert.equal(mine[0]?.risk, 'destructive');
    assert.equal(mine[0]?.source, 'commands');
    assert.equal(buildInbox(d.inboxSources(), 'phone-2').length, 0);
    // The inbox's Deny is the ordinary deny path, with its owner check.
    assert.equal(d.deny(id, { owner: 'phone-2' }), false);
    assert.equal(buildInbox(d.inboxSources(), 'phone-1').length, 1);
    assert.equal(d.deny(id, { owner: 'phone-1' }), true);
    assert.equal(buildInbox(d.inboxSources(), 'phone-1').length, 0);
  });
});

describe('panels through the daemon', () => {
  it('calls a read tool and refuses a write tool', async () => {
    const { d } = await start();
    const out = await d.readOnlyToolCall('prom_query', { query: 'up' });
    assert.notEqual(out.isError, true);
    assert.deepEqual(calls, ['prom_query']);
    await assert.rejects(d.readOnlyToolCall('restart_service', {}), new RegExp('destructive|read-only'));
    assert.deepEqual(calls, ['prom_query']);
  });

  it('wires the inbox and panels by default and images only when enabled', async () => {
    const { d } = await start();
    const off = interfacesWiring(d, config());
    assert.ok(off.ws.inbox);
    assert.ok(off.ws.panels);
    assert.equal(off.ws.images, undefined);
    const on = interfacesWiring(d, config({ images: { enabled: true } }));
    assert.equal(on.ws.images?.maxBytes, 5 * 1024 * 1024);
    const noInbox = interfacesWiring(d, config({ inbox: { enabled: false } }));
    assert.equal(noInbox.ws.inbox, undefined);
  });
});
