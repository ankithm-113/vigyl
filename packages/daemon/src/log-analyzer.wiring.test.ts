/**
 * /analyze through the daemon and each remote interface (M7-5): the
 * WebSocket (authenticated device), Telegram (allowed chat only) and Slack
 * (allow-listed user only). Also the watcher's place in the daemon.
 */
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { VigylDaemon, type AnalysisOutcome } from './daemon';
import { HEADER_DEVICE, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, VigylWebSocketServer, addDevice, sign } from './ws-server';
import { TelegramInterface, renderAnalysisOutcome } from './bot';
import { SlackInterface, analyzeArgument, renderSlackAnalysis, type SlackDaemon, type SlackEnvelope, type SlackWebClientLike } from './slack';
import type { LlmProvider, StructuredRequest } from './llm';
import type { Supervisor } from './supervisor';
import type { VigylConfig } from './config';
import type { HealthAlert } from './health';

const NL = String.fromCharCode(10);

const REPLY = {
  summary: 'Database timeouts.',
  anomalies: [{ severity: 'high', description: 'Timeouts', lines: ['ERROR db timeout'] }],
  suggestions: [{ fix: 'Check Postgres', command: 'systemctl status postgresql' }],
};

function fakeLlm(): LlmProvider & { calls: Array<StructuredRequest<never>> } {
  const calls: Array<StructuredRequest<never>> = [];
  return {
    name: 'openai',
    model: 'fake',
    calls,
    async structured(req) {
      calls.push(req as unknown as StructuredRequest<never>);
      return { parsed: REPLY as never, stopReason: 'stop', totalTokens: 1 };
    },
  };
}

function config(workspace: string, extra: Partial<VigylConfig> = {}): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [42] },
    provider: 'openai',
    openai: { api_key: 'k' + randomBytes(16).toString('hex'), model: 'gpt-4o-mini' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [],
    ws: { enabled: true, port: 0, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    slack: { enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [], team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '' },
    hitl: { require_for: ['production'], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
    ...extra,
  } as VigylConfig;
}

function countingBilling(allowed = true) {
  const counts = { recorded: 0, refunded: 0 };
  return {
    counts,
    init: async () => undefined,
    checkCommandAllowed: () => (allowed ? { allowed: true as const } : { allowed: false as const, message: 'Free tier limit reached (100 commands this month).' }),
    recordCommand: () => {
      counts.recorded += 1;
    },
    refundCommand: () => {
      counts.refunded += 1;
    },
    getUsageSummary: () => ({ plan: 'free' as const, used: 100, limit: 100, month: '2026-12', resetsInDays: 8 }),
  };
}

const supervisor = {
  parseCommand: async () => {
    throw new Error('the supervisor must not be called for /analyze');
  },
  chooseTool: async () => {
    throw new Error('the router must not be called for /analyze');
  },
  generatePatch: async () => undefined,
} as unknown as Supervisor;

async function makeWorkspace(): Promise<string> {
  const workspace = fs.realpathSync.native(await fsp.mkdtemp(path.join(tmpdir(), 'vigyl-analyze-wire-')));
  await fsp.mkdir(path.join(workspace, 'logs'));
  await fsp.writeFile(path.join(workspace, 'logs', 'app.log'), ['2026-12-23T10:00:00Z INFO up', '2026-12-23T10:00:01Z ERROR db timeout'].join(NL) + NL);
  return workspace;
}

// ---------------------------------------------------------------------------

describe('daemon.analyze', () => {
  let workspace = '';
  before(async () => {
    workspace = await makeWorkspace();
  });
  after(async () => {
    await fsp.rm(workspace, { recursive: true, force: true });
  });

  it('analyses a workspace file, counts one command, records history as an analysis, runs nothing', async () => {
    const llm = fakeLlm();
    const billing = countingBilling();
    const daemon = new VigylDaemon(config(workspace), { supervisor, billing, llm, stateDir: path.join(workspace, '.state') });
    await daemon.start();
    const progress: string[] = [];
    const outcome = await daemon.analyze('logs/app.log', { owner: 'dev-1', onProgress: (line) => progress.push(line) });
    assert.equal(outcome.status, 'analysis');
    assert.ok(outcome.status === 'analysis' && outcome.text.includes('Command (not run): systemctl status postgresql'));
    assert.equal(llm.calls.length, 1);
    assert.deepEqual(billing.counts, { recorded: 1, refunded: 0 });
    assert.deepEqual(progress, ['Reading the logs...', 'Analysing 2 lines...']);
    const [entry] = daemon.commandHistory('dev-1');
    assert.equal(entry?.kind, 'analysis');
    assert.equal(entry?.userMessage, '/analyze logs/app.log');
    assert.equal(entry?.status, 'completed');
    assert.equal(entry?.command, undefined, 'an analysis is never something /repeat replays');
    assert.equal(daemon.repeatable('dev-1'), undefined);
    assert.equal(daemon.stats.commandsRun, 0);
    await daemon.stop();
  });

  it('refuses a path outside the workspace and analyze.paths, uncharged', async () => {
    const llm = fakeLlm();
    const billing = countingBilling();
    const daemon = new VigylDaemon(config(workspace), { supervisor, billing, llm, stateDir: path.join(workspace, '.state2') });
    await daemon.start();
    const outcome = await daemon.analyze('/etc/passwd', { owner: 'dev-1' });
    assert.deepEqual({ status: outcome.status, code: outcome.status === 'refused' ? outcome.code : '' }, { status: 'refused', code: 'not_allowed' });
    assert.equal(llm.calls.length, 0);
    assert.deepEqual(billing.counts, { recorded: 0, refunded: 0 });
    assert.equal(daemon.commandHistory('dev-1')[0]?.status, 'rejected');
    await daemon.stop();
  });

  it('reads under an analyze.paths entry', async () => {
    const extra = fs.realpathSync.native(await fsp.mkdtemp(path.join(tmpdir(), 'vigyl-analyze-extra-')));
    await fsp.writeFile(path.join(extra, 'svc.log'), 'ERROR x' + NL);
    const daemon = new VigylDaemon(
      config(workspace, { analyze: { paths: [extra], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } } }),
      { supervisor, billing: countingBilling(), llm: fakeLlm(), stateDir: path.join(workspace, '.state3') },
    );
    await daemon.start();
    assert.equal((await daemon.analyze(path.join(extra, 'svc.log'))).status, 'analysis');
    await daemon.stop();
    await fsp.rm(extra, { recursive: true, force: true });
  });

  it('over the free limit: limit_reached with billing facts, nothing sent to the model', async () => {
    const llm = fakeLlm();
    const daemon = new VigylDaemon(config(workspace), { supervisor, billing: countingBilling(false), llm, stateDir: path.join(workspace, '.state4') });
    await daemon.start();
    const outcome = await daemon.analyze('logs/app.log', { owner: 'dev-1' });
    assert.equal(outcome.status, 'refused');
    assert.ok(outcome.status === 'refused' && outcome.code === 'limit_reached' && outcome.billing?.plan === 'free');
    assert.equal(llm.calls.length, 0);
    assert.equal(daemon.commandHistory('dev-1')[0]?.status, 'limit_reached');
    await daemon.stop();
  });

  it('has no watcher unless the config turns it on', async () => {
    const daemon = new VigylDaemon(config(workspace), { supervisor, billing: countingBilling(), llm: fakeLlm(), stateDir: path.join(workspace, '.state5') });
    assert.equal((daemon as unknown as { logWatcher?: unknown }).logWatcher, undefined);
  });

  it('delivers watcher alerts where health alerts go, to chats that opted in', async () => {
    const file = path.join(workspace, 'logs', 'watched.log');
    await fsp.writeFile(file, 'INFO old' + NL);
    const daemon = new VigylDaemon(
      config(workspace, { analyze: { paths: [], watch: { enabled: true, files: [{ path: file, name: 'api', level: 'error' }], max_alerts_per_minute: 3 } } }),
      { supervisor, billing: countingBilling(), llm: fakeLlm(), stateDir: path.join(workspace, '.state6') },
    );
    const delivered: Array<{ chatIds: readonly number[]; alerts: readonly HealthAlert[] }> = [];
    daemon.onHealthAlerts((chatIds, alerts) => delivered.push({ chatIds, alerts }));
    const slackLines: string[] = [];
    daemon.onLogAlert((alert) => slackLines.push(alert.message));
    await daemon.start();
    daemon.enableMonitoring(42);
    await fsp.appendFile(file, 'ERROR api crashed' + NL);
    const watcher = (daemon as unknown as { logWatcher: { poll(): Promise<unknown[]> } }).logWatcher;
    await watcher.poll();
    assert.equal(delivered.length, 1);
    assert.deepEqual(delivered[0]?.chatIds, [42]);
    assert.equal(delivered[0]?.alerts[0]?.metric, 'log:api');
    assert.ok(delivered[0]?.alerts[0]?.message.includes('ERROR api crashed'));
    assert.equal(slackLines.length, 1);
    await daemon.stop();
  });
});

// ---------------------------------------------------------------------------

describe('/analyze over the WebSocket', () => {
  type Frame = { id: string; type: string; payload: { message?: string; data?: Record<string, unknown> } };
  let workspace = '';
  let daemon: VigylDaemon;
  let server: VigylWebSocketServer;
  let port = 0;
  let llm: ReturnType<typeof fakeLlm>;
  let billing: ReturnType<typeof countingBilling>;
  let device: { deviceId: string; secret: string };
  let WS: typeof import('ws').WebSocket;
  let handled = 0;

  before(async () => {
    ({ WebSocket: WS } = await import('ws'));
    workspace = await makeWorkspace();
    device = await addDevice(workspace, 'phone');
    llm = fakeLlm();
    billing = countingBilling();
    daemon = new VigylDaemon(config(workspace), { supervisor, billing, llm, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    const original = daemon.handleCommand.bind(daemon);
    daemon.handleCommand = (async (...args: Parameters<VigylDaemon['handleCommand']>) => {
      handled += 1;
      return original(...args);
    }) as VigylDaemon['handleCommand'];
    server = new VigylWebSocketServer(daemon, { port: 0, workspaceRoot: workspace, keepaliveMs: 60_000 });
    port = await server.start();
  });

  after(async () => {
    await server.stop();
    await daemon.stop();
    await fsp.rm(workspace, { recursive: true, force: true });
  });

  function connect(who: { deviceId: string; secret: string }): import('ws').WebSocket {
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('hex');
    return new WS('ws://127.0.0.1:' + port, {
      headers: {
        [HEADER_DEVICE]: who.deviceId,
        [HEADER_TIMESTAMP]: timestamp,
        [HEADER_NONCE]: nonce,
        [HEADER_SIGNATURE]: sign(who.secret, who.deviceId, timestamp, nonce),
      },
    });
  }

  async function ask(text: string): Promise<Frame[]> {
    const socket = connect(device);
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    socket.send(JSON.stringify({ id: 'a1', type: 'command', payload: { text } }));
    const end = Date.now() + 5000;
    while (!frames.some((f) => f.id === 'a1' && (f.type === 'success' || f.type === 'error'))) {
      if (Date.now() > end) throw new Error('no reply');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    socket.close();
    return frames.filter((f) => f.id === 'a1');
  }

  it('answers a known device with the analysis, outside the command runner', async () => {
    const frames = await ask('/analyze logs/app.log');
    const reply = frames[frames.length - 1]!;
    assert.equal(reply.type, 'success');
    assert.equal(reply.payload.data?.['status'], 'analysis');
    assert.equal(reply.payload.data?.['errorCount'], 1);
    assert.ok(reply.payload.message?.startsWith('Log analysis: file:'));
    assert.ok(frames.some((f) => f.type === 'progress'));
    assert.equal(handled, 0, 'handleCommand was not used');
    assert.equal(llm.calls.length, 1);
    assert.equal(daemon.commandHistory(device.deviceId)[0]?.kind, 'analysis');
  });

  it('refuses a path outside the allow-list with a code, nothing sent to the model', async () => {
    const before = llm.calls.length;
    const frames = await ask('/analyze ../../etc/passwd');
    const reply = frames[frames.length - 1]!;
    assert.equal(reply.type, 'error');
    assert.deepEqual(reply.payload.data, { status: 'refused', code: 'not_allowed' });
    assert.equal(llm.calls.length, before);
  });

  it('refuses a bad service name before anything runs', async () => {
    const frames = await ask('/analyze $(id)');
    assert.deepEqual(frames[frames.length - 1]?.payload.data, { status: 'refused', code: 'bad_service' });
  });

  it('gives an unknown device nothing: the connection is refused', async () => {
    const before = llm.calls.length;
    const stranger = { deviceId: 'stranger-' + randomBytes(4).toString('hex'), secret: 'b'.repeat(64) };
    const socket = connect(stranger);
    const frames: string[] = [];
    socket.on('message', (data) => frames.push(String(data)));
    socket.on('open', () => {
      try {
        socket.send(JSON.stringify({ id: 'x', type: 'command', payload: { text: '/analyze logs/app.log' } }));
      } catch {
        // already closed
      }
    });
    const outcome = await new Promise<string>((resolve) => {
      socket.on('close', (code) => resolve('close ' + code));
      socket.on('error', () => resolve('error'));
    });
    assert.ok(outcome === 'close 4001' || outcome === 'error', outcome);
    assert.deepEqual(frames, []);
    assert.equal(llm.calls.length, before);
  });
});

// ---------------------------------------------------------------------------

describe('/analyze on Telegram', () => {
  function telegram(): {
    bot: { handleUpdate(update: unknown): Promise<void> };
    sent: Array<{ chatId: unknown; text: string }>;
    asked: Array<{ argument: string; owner: unknown }>;
  } {
    const asked: Array<{ argument: string; owner: unknown }> = [];
    const fakeDaemon = {
      onHealthAlerts: () => undefined,
      analyze: async (argument: string, options: { owner?: unknown }): Promise<AnalysisOutcome> => {
        asked.push({ argument, owner: options.owner });
        return { status: 'refused', code: 'not_allowed', message: 'outside <the> workspace' };
      },
    };
    const iface = new TelegramInterface(config(tmpdir(), { telegram: { bot_token: '1:x', allowed_chat_ids: [42] } }), fakeDaemon as unknown as VigylDaemon);
    const bot = (iface as unknown as { bot: import('grammy').Bot }).bot;
    bot.botInfo = { id: 1, is_bot: true, first_name: 'Vigyl', username: 'vigyl_test_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never;
    const sent: Array<{ chatId: unknown; text: string }> = [];
    bot.api.config.use(async (_prev, method, payload) => {
      const body = payload as { chat_id?: unknown; text?: string };
      if (method === 'sendMessage') sent.push({ chatId: body.chat_id, text: body.text ?? '' });
      return { ok: true, result: { message_id: 1, date: 0, chat: { id: body.chat_id, type: 'private' }, text: body.text } } as never;
    });
    return { bot, sent, asked };
  }

  function update(chatId: number, text: string): unknown {
    const command = text.split(' ')[0] ?? '';
    return {
      update_id: Math.floor(Math.random() * 1e9),
      message: {
        message_id: 7,
        date: 0,
        chat: { id: chatId, type: 'private', first_name: 'a' },
        from: { id: chatId, is_bot: false, first_name: 'a' },
        text,
        entities: [{ type: 'bot_command', offset: 0, length: command.length }],
      },
    };
  }

  it('answers the allowed chat, owned by that chat, escaped', async () => {
    const { bot, sent, asked } = telegram();
    await bot.handleUpdate(update(42, '/analyze nginx'));
    assert.deepEqual(asked, [{ argument: 'nginx', owner: 42 }]);
    assert.ok(sent.some((m) => m.text.includes('outside &lt;the&gt; workspace')));
  });

  it('ignores another chat: the daemon is never asked', async () => {
    const { bot, sent, asked } = telegram();
    await bot.handleUpdate(update(999, '/analyze /etc/passwd'));
    assert.deepEqual(asked, []);
    assert.ok(sent.every((m) => m.chatId === 999 && m.text.includes('Not authorized')));
  });

  it('renders an analysis as escaped plain text', () => {
    assert.equal(renderAnalysisOutcome({ status: 'analysis', text: 'a <b> & c', result: {} as never }), 'a &lt;b&gt; &amp; c');
  });
});

// ---------------------------------------------------------------------------

describe('/analyze on Slack', () => {
  function slackSetup(): { slack: SlackInterface; asked: Array<{ argument: string; owner: unknown }>; posts: string[]; handled: string[] } {
    const asked: Array<{ argument: string; owner: unknown }> = [];
    const handled: string[] = [];
    const posts: string[] = [];
    const web: SlackWebClientLike = {
      auth: { test: async () => ({ ok: true, user_id: 'UBOT', team_id: 'T1' }) },
      chat: {
        postMessage: async (args) => {
          posts.push(JSON.stringify(args));
          return { ok: true, ts: '9.' + posts.length };
        },
        update: async (args) => {
          posts.push(JSON.stringify(args));
          return {};
        },
        postEphemeral: async () => ({}),
      },
    };
    const daemon = {
      handleCommand: async (text: string) => {
        handled.push(text);
        return { status: 'error', reason: 'not used' };
      },
      approve: async () => ({ status: 'rejected', reason: 'x' }),
      deny: () => false,
      analyze: async (argument: string, options: { owner?: unknown }): Promise<AnalysisOutcome> => {
        asked.push({ argument, owner: options.owner });
        return {
          status: 'analysis',
          text: 'Log analysis: service:nginx' + NL + 'Command (not run): `rm -rf /`',
          result: {} as never,
        };
      },
    } as unknown as SlackDaemon;
    const slack = new SlackInterface(
      { botToken: '', appToken: '', allowedUserIds: ['U1'], allowedChannelIds: [], teamId: '', triggerPrefix: '!vigyl', notifyChannelId: '' },
      daemon,
      { web, progressIntervalMs: 5 },
    );
    return { slack, asked, posts, handled };
  }

  let counter = 0;
  function envelope(user: string, text: string): SlackEnvelope {
    counter += 1;
    return {
      type: 'events_api',
      envelope_id: 'e' + counter,
      ack: async () => undefined,
      body: { team_id: 'T1', event_id: 'Ev' + counter, event: { type: 'message', user, channel: 'C1', channel_type: 'channel', ts: '1.' + counter, text } },
    };
  }

  it('finds only an explicit /analyze as the first word', () => {
    assert.equal(analyzeArgument('/analyze nginx'), 'nginx');
    assert.equal(analyzeArgument('/ANALYZE  logs/app.log '), 'logs/app.log');
    assert.equal(analyzeArgument('please analyze the nginx logs'), undefined);
    assert.equal(analyzeArgument('/analyzer x'), undefined);
  });

  it('answers an allowed user with the analysis, not through handleCommand', async () => {
    const { slack, asked, posts, handled } = slackSetup();
    await slack.handleEnvelope(envelope('U1', '!vigyl /analyze nginx'));
    assert.deepEqual(asked, [{ argument: 'nginx', owner: 'slack:T1:U1' }]);
    assert.deepEqual(handled, []);
    assert.ok(posts.some((p) => p.includes('Log analysis')));
  });

  it('ignores a user who is not on the allow-list', async () => {
    const { slack, asked, posts, handled } = slackSetup();
    await slack.handleEnvelope(envelope('U9', '!vigyl /analyze nginx'));
    assert.deepEqual(asked, []);
    assert.deepEqual(handled, []);
    assert.deepEqual(posts, []);
  });

  it('renders the analysis inside a fence-proof code block', () => {
    const rendered = renderSlackAnalysis({ status: 'analysis', text: 'cmd: ```x``` <@U1>', result: {} as never });
    const text = JSON.stringify(rendered.blocks);
    assert.equal(text.includes('<@U1>'), false);
    assert.ok(text.includes('&lt;@U1&gt;'));
  });
});
