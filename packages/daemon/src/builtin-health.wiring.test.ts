/**
 * Built-in health inside the daemon (part 2, features 73-78): the commands
 * answer through handleCommand without the supervisor or the shell, and
 * /ports stop files `kill <pid>` as a DESTRUCTIVE approval that only runs
 * once approved.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { BuiltinHealthConfigSchema } from './builtin-health';
import { VigylDaemon } from './daemon';
import type { VigylConfig } from './config';
import type { Executor } from './executor';
import type { LlmProvider } from './llm';
import type { CommandRunner } from './log-analyzer';
import type { Supervisor } from './supervisor';

const NL = String.fromCharCode(10);
const Q = String.fromCharCode(34);
const noProgress = (): void => undefined;
let workspace = '';
let daemon: VigylDaemon | undefined;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-bh-wiring-')));
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

const SS = [
  'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
  'LISTEN 0      128          0.0.0.0:4444       0.0.0.0:*     users:((' + Q + 'nc' + Q + ',pid=31337,fd=3))',
].join(NL);

async function harness(modelAnswer: unknown = {}) {
  const shell: string[] = [];
  let parses = 0;
  const refunds = { count: 0 };
  const executor = {
    isRunning: false,
    execute: async (command: string) => {
      shell.push(command);
      return { command, cwd: workspace, exitCode: 0, output: '', cleanOutput: '', durationMs: 1, timedOut: false, truncated: false };
    },
    kill: () => undefined,
    on: () => undefined,
    off: () => undefined,
  };
  const supervisor = {
    parseCommand: async () => {
      parses += 1;
      throw new Error('the model must not be asked to parse');
    },
    chooseTool: async () => ({ toolName: 'none', argsJson: '{}', description: '' }),
    generatePatch: async () => undefined,
  };
  const llm: LlmProvider = {
    name: 'openai',
    model: 'fake',
    async structured() {
      return { parsed: modelAnswer as never, stopReason: 'stop', totalTokens: 1 };
    },
  };
  const runner: CommandRunner = async (file) => (file === 'ss' ? { kind: 'ok', stdout: SS } : { kind: 'missing' });
  const config = {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'unused', model: 'claude-haiku-4-5' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    hitl: { require_for: [], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    daemon: { log_level: 'error', log_retention_days: 7 },
    builtin_health: BuiltinHealthConfigSchema.parse({ log_search: { units: ['nginx'] } }),
  } as unknown as VigylConfig;
  const billing = {
    init: async () => undefined,
    checkCommandAllowed: () => ({ allowed: true as const }),
    recordCommand: () => undefined,
    refundCommand: () => {
      refunds.count += 1;
    },
  };
  daemon = new VigylDaemon(config, {
    supervisor: supervisor as unknown as Supervisor,
    executor: executor as unknown as Executor,
    billing: billing as never,
    llm,
    stateDir: path.join(workspace, '.vigyl'),
    health: { runner, platform: 'linux' },
  });
  await daemon.start();
  return { daemon, shell, refunds, parses: () => parses };
}

describe('built-in health in the daemon', () => {
  it('answers /ports from the listeners without the model or the shell', async () => {
    const h = await harness();
    const result = await h.daemon.handleCommand('/ports', noProgress, { owner: 7 });
    assert.equal(result.status, 'tool_result');
    assert.match(result.status === 'tool_result' ? result.text : '', new RegExp('4444 .*31337 +nc'));
    assert.equal(h.parses(), 0);
    assert.deepEqual(h.shell, []);
  });

  it('files /ports stop <pid> as a destructive approval, and kills only once approved', async () => {
    const h = await harness();
    const result = await h.daemon.handleCommand('/ports stop 31337', noProgress, { owner: 7 });
    assert.equal(result.status, 'approval_required');
    if (result.status !== 'approval_required') return;
    assert.equal(result.command, 'kill 31337');
    assert.equal(result.isDestructive, true);
    assert.deepEqual(h.shell, [], 'nothing ran before approval');
    assert.equal(h.parses(), 0);

    // Another chat cannot approve it.
    const stranger = await h.daemon.approve(result.approvalId, noProgress, { owner: 8 });
    assert.notEqual(stranger.status, 'completed');
    assert.deepEqual(h.shell, []);

    const approved = await h.daemon.approve(result.approvalId, noProgress, { owner: 7 });
    assert.equal(approved.status, 'completed');
    assert.deepEqual(h.shell, ['kill 31337']);
  });

  it('refuses a pid that is not a listener, or text that is not a pid, before any approval', async () => {
    const h = await harness();
    for (const text of ['/ports stop 4242', '/ports stop 31337; rm -rf /', '/ports stop $(id)', '/ports stop']) {
      const result = await h.daemon.handleCommand(text, noProgress, { owner: 7 });
      assert.equal(result.status, 'rejected', text);
    }
    assert.equal(h.daemon.status.pendingApprovals, 0);
    assert.deepEqual(h.shell, []);
  });

  it('never stops a process from a schedule or workflow', async () => {
    const h = await harness();
    const result = await h.daemon.handleCommand('/ports stop 31337', noProgress, { owner: 7, unattended: true });
    assert.equal(result.status, 'rejected');
    assert.equal(h.daemon.status.pendingApprovals, 0);
  });

  it('refunds a log search whose query the model got wrong', async () => {
    const h = await harness({ source: 'unit:nginx', since_minutes: 60, level: 'any', contains: ['; rm -rf /'] });
    const result = await h.daemon.handleCommand('/logs search errors in nginx', noProgress, { owner: 7 });
    assert.equal(result.status, 'tool_result');
    assert.equal(result.status === 'tool_result' && result.isError, true);
    assert.match(result.status === 'tool_result' ? result.text : '', new RegExp('The query was refused'));
    assert.equal(h.refunds.count, 1);
    assert.deepEqual(h.shell, []);
  });
});
