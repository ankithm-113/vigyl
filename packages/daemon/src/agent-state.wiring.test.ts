import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { AgentStateTracker, type AgentState } from './agent-state';
import { Executor, ExecutorBusyError } from './executor';
import { Monitor } from './monitor';
import { McpHub } from './mcp-guy';
import { Supervisor } from './supervisor';
import type { LlmProvider } from './llm';
import { VigylDaemon } from './daemon';
import { SelfHealingLoop } from './self-heal';
import { VigylWebSocketServer, addDevice, sign } from './ws-server';
import type { VigylConfig } from './config';

// Every agent reports through the tracker, and goes back to idle however its
// work ends. Then the whole path, live: daemon -> tracker -> WebSocket -> device.

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-agents-')));
  fs.writeFileSync(path.join(workspace, 'ok.js'), 'console.log("ok");');
  fs.writeFileSync(path.join(workspace, 'slow.js'), 'setTimeout(() => console.log("done"), 400);');
  fs.writeFileSync(path.join(workspace, 'fail.js'), 'throw new Error("boom");');
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function record(tracker: AgentStateTracker, agent: keyof AgentState): string[] {
  const seen: string[] = [];
  tracker.on('change', (state) => {
    if (seen[seen.length - 1] !== state[agent]) seen.push(state[agent]);
  });
  return seen;
}

const PARSED = {
  action: 'build',
  target: 'api',
  command: 'node ok.js',
  isDestructive: false,
  description: 'Build the API.',
  requiresApproval: false,
};

function provider(answer: () => unknown): LlmProvider {
  return {
    name: 'anthropic',
    model: 'test-model',
    async structured(req: { schemaName: string }) {
      // The confidence rating (feature 63) is its own call; it does not take a scripted answer.
      if (req.schemaName === 'confidence') return { parsed: { confidence: 1, why: 'scripted' }, stopReason: 'end_turn', totalTokens: 1 } as never;
      const parsed = answer();
      return { parsed, stopReason: 'end_turn', totalTokens: 1 } as never;
    },
  };
}

const SETTINGS = { provider: 'anthropic' as const, api_key: 'sk-ant-test', model: 'test-model' };

describe('each agent reports, and always returns to idle', () => {
  it('supervisor: parsing while the model works, idle after', async () => {
    const tracker = new AgentStateTracker();
    const supervisor = new Supervisor(SETTINGS, { provider: provider(() => PARSED) });
    supervisor.attachAgentState(tracker);
    const seen = record(tracker, 'supervisor');
    await supervisor.parseCommand('build the api', { workspaceRoot: workspace });
    assert.deepEqual(seen, ['parsing', 'idle']);
  });

  it('supervisor: back to idle when the model call throws', async () => {
    const tracker = new AgentStateTracker();
    const supervisor = new Supervisor(SETTINGS, {
      provider: provider(() => {
        throw new Error('rate limited');
      }),
    });
    supervisor.attachAgentState(tracker);
    await assert.rejects(supervisor.parseCommand('build the api', { workspaceRoot: workspace }));
    assert.equal(tracker.state.supervisor, 'idle');
    await assert.rejects(supervisor.chooseTool('count users', 'tools'));
    assert.equal(tracker.state.supervisor, 'idle');
  });

  it('executor: executing while the command runs, idle after', async () => {
    const tracker = new AgentStateTracker();
    const executor = new Executor({ workspace_root: workspace });
    executor.attachAgentState(tracker);
    const seen = record(tracker, 'machinePeer');
    const result = await executor.execute('node ok.js');
    assert.equal(result.exitCode, 0);
    assert.deepEqual(seen, ['executing', 'idle']);
  });

  it('executor: back to idle when the command is refused', async () => {
    const tracker = new AgentStateTracker();
    const executor = new Executor({ workspace_root: workspace });
    executor.attachAgentState(tracker);
    await assert.rejects(executor.execute('rm -rf /'));
    assert.equal(tracker.state.machinePeer, 'idle');
  });

  it('executor: a refused second command does not idle the one still running', async () => {
    const tracker = new AgentStateTracker();
    const executor = new Executor({ workspace_root: workspace });
    executor.attachAgentState(tracker);
    const first = executor.execute('node slow.js');
    await assert.rejects(executor.execute('node ok.js'), ExecutorBusyError);
    assert.equal(tracker.state.machinePeer, 'executing');
    await first;
    assert.equal(tracker.state.machinePeer, 'idle');
  });

  it('monitor: watching on output, classifying, then idle', () => {
    const tracker = new AgentStateTracker();
    const monitor = new Monitor();
    monitor.attachAgentState(tracker);
    const seen = record(tracker, 'monitor');
    monitor.feed('Error: boom' + String.fromCharCode(10));
    monitor.classify(1);
    assert.deepEqual(seen, ['watching', 'classifying', 'idle']);
  });

  it('MCP Guy: a tool that answers with isError goes to idle, a good answer shows done', async () => {
    // Tools report failure in the result rather than by rejecting.
    const tracker = new AgentStateTracker();
    const hub = new McpHub([]);
    hub.attachAgentState(tracker);
    const answers = [{ isError: true, content: [] }, { isError: false, content: [] }];
    const internals = hub as unknown as { clients: Map<string, unknown>; tools: unknown[] };
    internals.clients.set('fake', { callTool: async () => answers.shift() });
    internals.tools = [{ name: 'count_users', description: 'Count', serverId: 'fake', inputSchema: {}, readOnly: true, destructive: false }];

    await hub.callTool('count_users', {});
    assert.equal(tracker.state.mcpGuy, 'idle');
    await hub.callTool('count_users', {});
    assert.equal(tracker.state.mcpGuy, 'done');
    tracker.dispose();
  });

  it('MCP Guy: back to idle when the call fails', async () => {
    const tracker = new AgentStateTracker();
    const hub = new McpHub([]);
    hub.attachAgentState(tracker);
    const seen = record(tracker, 'mcpGuy');
    await assert.rejects(hub.callTool('no_such_tool', {}));
    assert.deepEqual(seen, ['calling', 'idle']);
  });
});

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
    slack: { enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [], team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    hitl: { require_for: ['production', 'delete', 'push'], timeout_seconds: 300 },
    self_heal: { enabled: true, max_retries: 1, context_lines: 80 },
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
  } as VigylConfig;
}

describe('the daemon, through the self-heal loop', () => {
  it('shows healing while a fix is sought, and idle when none is offered', async () => {
    const parses = [{ ...PARSED, command: 'node fail.js' }];
    const supervisor = new Supervisor(SETTINGS, {
      provider: provider(() => parses.shift() ?? { explanation: 'no idea', confidence: 0.1, filePath: '', newContent: '' }),
    });
    const daemon = new VigylDaemon(makeConfig(), { supervisor, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    try {
      const tracker = daemon.agentState as AgentStateTracker;
      const peer = record(tracker, 'machinePeer');
      await daemon.handleCommand('run the failing script', () => undefined);
      assert.ok(peer.includes('executing'));
      assert.ok(peer.includes('healing'), 'healing was shown: ' + peer.join(','));
      assert.deepEqual(tracker.state, { supervisor: 'idle', machinePeer: 'idle', monitor: 'idle', mcpGuy: 'idle' });
    } finally {
      await daemon.stop();
    }
  });
});

describe('live: agent_state over the WebSocket', () => {
  type Frame = { id: string; type: string; payload: Record<string, unknown> };

  function connect(port: number, device: { deviceId: string; secret: string }): Promise<{ socket: WebSocket; frames: Frame[] }> {
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('hex');
    const socket = new WebSocket('ws://127.0.0.1:' + port, {
      headers: {
        'x-vigyl-device': device.deviceId,
        'x-vigyl-timestamp': timestamp,
        'x-vigyl-nonce': nonce,
        'x-vigyl-signature': sign(device.secret, device.deviceId, timestamp, nonce),
      },
    });
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve({ socket, frames }));
      socket.once('error', reject);
    });
  }

  async function until(check: () => boolean, what: string, ms = 8_000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting for ' + what);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('sends the current state after hello, streams changes to every device, and lets go on stop', async () => {
    const supervisor = new Supervisor(SETTINGS, { provider: provider(() => PARSED) });
    const daemon = new VigylDaemon(makeConfig(), { supervisor, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    const device = await addDevice(workspace);
    const server = new VigylWebSocketServer(daemon, { workspaceRoot: workspace, port: 0 });
    const port = await server.start();
    const tracker = daemon.agentState as AgentStateTracker;
    const sockets: WebSocket[] = [];
    try {
      const a = await connect(port, device);
      const b = await connect(port, device);
      sockets.push(a.socket, b.socket);
      await until(() => a.frames.length >= 2 && b.frames.length >= 2, 'hello and initial state');

      assert.equal(a.frames[0]?.type, 'hello');
      assert.deepEqual(a.frames[1], {
        id: 'agent_state',
        type: 'agent_state',
        payload: { supervisor: 'idle', machinePeer: 'idle', monitor: 'idle', mcpGuy: 'idle' },
      });

      a.socket.send(JSON.stringify({ id: 'cmd-1', type: 'command', payload: { text: 'build the api' } }));
      await until(() => a.frames.some((f) => f.id === 'cmd-1' && f.type === 'success'), 'the command result');
      await until(() => {
        const last = a.frames.filter((f) => f.type === 'agent_state').at(-1);
        return last !== undefined && Object.values(last.payload).every((v) => v === 'idle');
      }, 'back to idle');

      // Order: the machine peer is back to idle BEFORE the command's result
      // arrives, so the pipeline never shows "executing" beside a finished
      // command.
      const resultAt = a.frames.findIndex((f) => f.id === 'cmd-1' && f.type === 'success');
      const executingAt = a.frames.findIndex((f) => f.type === 'agent_state' && (f.payload as unknown as AgentState).machinePeer === 'executing');
      const idleAgainAt = a.frames.findIndex((f, i) => i > executingAt && f.type === 'agent_state' && (f.payload as unknown as AgentState).machinePeer === 'idle');
      assert.ok(executingAt > 0 && executingAt < resultAt, 'executing was shown before the result');
      assert.ok(idleAgainAt > executingAt && idleAgainAt < resultAt, 'idle again before the result arrived');

      const states = (frames: Frame[]) => frames.filter((f) => f.type === 'agent_state').map((f) => f.payload as unknown as AgentState);
      const seenA = states(a.frames);
      assert.ok(seenA.some((s) => s.supervisor === 'parsing'), 'supervisor parsing was broadcast');
      assert.ok(seenA.some((s) => s.machinePeer === 'executing'), 'machine peer executing was broadcast');
      assert.ok(seenA.some((s) => s.monitor === 'watching'), 'monitor watching was broadcast');

      // The device that sent nothing sees the same pipeline.
      await until(() => states(b.frames).length === seenA.length, 'the second device to catch up');
      assert.deepEqual(states(b.frames), seenA);

      // A device that connects mid-run starts from the truth, not from idle.
      tracker.set({ machinePeer: 'executing' });
      const c = await connect(port, device);
      sockets.push(c.socket);
      await until(() => c.frames.length >= 2, 'late device initial state');
      assert.equal((c.frames[1]?.payload as unknown as AgentState).machinePeer, 'executing');
      tracker.set({ machinePeer: 'idle' });
    } finally {
      for (const socket of sockets) socket.close();
      await server.stop();
      assert.equal(tracker.listenerCount('change'), 0, 'the server stopped listening');
      await daemon.stop();
    }
  });
});

describe('ownership across the self-heal loop (Codex review)', () => {
  it('a second command refused as busy does not idle the first command monitor or machine peer', async () => {
    fs.writeFileSync(path.join(workspace, 'chatty.js'), 'console.log("start"); setTimeout(() => console.log("done"), 500);');
    const tracker = new AgentStateTracker();
    const executor = new Executor({ workspace_root: workspace });
    executor.attachAgentState(tracker);
    const supervisor = new Supervisor(SETTINGS, { provider: provider(() => undefined) });
    const loop = new SelfHealingLoop(executor, supervisor, makeConfig());
    loop.attachAgentState(tracker);

    const first = loop.runWithHealing('node chatty.js', () => undefined);
    const deadline = Date.now() + 5_000;
    while (tracker.state.monitor !== 'watching' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(tracker.state.monitor, 'watching');

    await assert.rejects(loop.runWithHealing('node ok.js', () => undefined), ExecutorBusyError);
    assert.equal(tracker.state.monitor, 'watching', 'the refused run must not idle the running one');
    assert.equal(tracker.state.machinePeer, 'executing');

    await first;
    assert.deepEqual(tracker.state, { supervisor: 'idle', machinePeer: 'idle', monitor: 'idle', mcpGuy: 'idle' });
  });
});
