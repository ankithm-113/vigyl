/**
 * Part 3, features 149 and 153 through the daemon: team-scoped /remember and
 * /memory, the short-term /note layer, and /impact-of.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';

import type { VigylConfig } from './config';
import { VigylDaemon } from './daemon';
import { Executor } from './executor';
import type { ParsedCommand, Supervisor, ToolChoice } from './supervisor';

const noop = (): void => undefined;
let workspace: string;
let daemon: VigylDaemon | undefined;

class FakeSupervisor {
  readonly parses: ParsedCommand[] = [];
  readonly contexts: Array<{ memory?: string }> = [];
  async parseCommand(_message: string, context: { memory?: string }): Promise<ParsedCommand> {
    this.contexts.push(context);
    const next = this.parses.shift();
    if (next === undefined) throw new Error('no parse queued');
    return next;
  }
  async chooseTool(): Promise<ToolChoice> {
    return { toolName: 'none', argsJson: '{}', description: '' };
  }
  async generatePatch(): Promise<undefined> {
    return undefined;
  }
}

function parsed(command: string): ParsedCommand {
  return { action: 'restart', target: 'api', command, isDestructive: false, description: 'Run it.', requiresApproval: false };
}

async function start(t: TestContext) {
  const cfg = {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [42, 43, 44] },
    provider: 'anthropic',
    anthropic: { api_key: 'unused-in-tests', model: 'test-model' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    hitl: { require_for: [], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
    memory: { enabled: true, learn: true, teams: [{ id: 'payments', members: ['42'] }, { id: 'search', members: ['43'] }] },
  } as unknown as VigylConfig;
  const s = new FakeSupervisor();
  const executor = new Executor(cfg);
  t.mock.method(executor, 'execute', async (command: string) => ({
    command, cwd: workspace, exitCode: 0, output: 'ok', cleanOutput: 'ok', durationMs: 1, timedOut: false, truncated: false,
  }));
  const d = new VigylDaemon(cfg, {
    supervisor: s as unknown as Supervisor,
    executor,
    billing: { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: () => undefined, refundCommand: () => undefined },
    stateDir: path.join(workspace, '.vigyl'),
  });
  await d.start();
  daemon = d;
  return { d, s };
}

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-kb-wiring-')));
});

afterEach(async () => {
  if (daemon !== undefined) await daemon.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('feature 149: team-scoped memory through the daemon', () => {
  it('a team member\'s fact is seen by the team only, and reaches only their Supervisor context', async (t) => {
    const { d, s } = await start(t);
    const added = await d.handleCommand('/remember the billing api runs under pm2 as billing', noop, { owner: 42 });
    assert.equal(added.status, 'tool_result');
    const mine = await d.handleCommand('/memory', noop, { owner: 42 });
    assert.ok(mine.status === 'tool_result' && mine.text.includes('pm2 as billing'));
    const theirs = await d.handleCommand('/memory', noop, { owner: 43 });
    assert.ok(theirs.status === 'tool_result' && !theirs.text.includes('pm2 as billing'));
    const stranger = await d.handleCommand('/memory', noop, { owner: 44 });
    assert.ok(stranger.status === 'tool_result' && !stranger.text.includes('pm2 as billing'), 'outside every team: a private scope');
    const id = added.status === 'tool_result' ? (added.text.split(' ')[2] ?? '').replace(':', '') : '';
    assert.equal((await d.handleCommand('/forget ' + id, noop, { owner: 43 })).status, 'rejected', 'another team cannot delete it');
    s.parses.push(parsed('pm2 restart billing'));
    await d.handleCommand('restart billing', noop, { owner: 43 });
    assert.equal(s.contexts[0]?.memory, undefined);
    s.parses.push(parsed('pm2 restart billing'));
    await d.handleCommand('restart billing', noop, { owner: 42 });
    assert.ok(s.contexts[1]?.memory?.includes('pm2 as billing'));
  });

  it('/note keeps a short-term note for the session; relevant ones reach the Supervisor; /note clear drops them', async (t) => {
    const { d, s } = await start(t);
    const noted = await d.handleCommand('/note the billing pool was raised to 40 an hour ago', noop, { owner: 42 });
    assert.ok(noted.status === 'tool_result' && noted.text.startsWith('Noted as s-'));
    const listed = await d.handleCommand('/notes', noop, { owner: 42 });
    assert.ok(listed.status === 'tool_result' && listed.text.includes('[short]'));
    s.parses.push(parsed('psql -c "show pool"'));
    await d.handleCommand('check the billing pool', noop, { owner: 42 });
    assert.ok(s.contexts[0]?.memory?.includes('raised to 40'));
    s.parses.push(parsed('ls'));
    await d.handleCommand('where am I', noop, { owner: 42 });
    assert.equal(s.contexts[1]?.memory, undefined, 'an unrelated request gets the prompt it always got');
    const cleared = await d.handleCommand('/note clear', noop, { owner: 42 });
    assert.ok(cleared.status === 'tool_result' && cleared.text.includes('Dropped 1'));
    assert.equal((await d.handleCommand('/note anything', noop, { owner: 42, unattended: true })).status, 'rejected');
  });
});

describe('feature 153: /impact-of', () => {
  it('answers from the catalog with the evidence path', async (t) => {
    fs.mkdirSync(path.join(workspace, '.vigyl'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.vigyl', 'catalog.json'), JSON.stringify({ services: [
      { name: 'api', tier: 1, mcp: { database: 'orders' } },
      { name: 'web', tier: 1, owner: '@acme/web', depends_on: ['api'] },
    ] }));
    const { d } = await start(t);
    const result = await d.handleCommand('/impact-of database:orders', noop, { owner: 42 });
    assert.equal(result.status, 'tool_result');
    assert.ok(result.status === 'tool_result' && result.text.includes('service:web  tier 1  owner @acme/web'));
    assert.ok(result.status === 'tool_result' && result.text.includes('[catalog: api.mcp.database]'));
    assert.equal((await d.handleCommand('/impact-of', noop, { owner: 42 })).status, 'rejected');
    assert.equal((await d.handleCommand('/impact_of nowhere', noop, { owner: 42 })).status, 'rejected');
  });
});
