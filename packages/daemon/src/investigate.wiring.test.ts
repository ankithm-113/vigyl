/**
 * /investigate through the daemon and its remote interfaces (Month 13): the
 * WebSocket (authenticated device) and Telegram (allowed chat only). Also the
 * glue's argument parsing, billing, and the audit trail of refusals.
 */
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { AuditLog } from './audit-log';
import { TelegramInterface } from './bot';
import { InvestigateConfigSchema, type VigylConfig } from './config';
import { VigylDaemon } from './daemon';
import type { AlertRecord } from './alerts';
import { investigate } from './investigate';
import { INVESTIGATE_USAGE, buildInvestigateDeps, parseInvestigateArgument, runInvestigation, type InvestigationOutcome } from './investigate-command';
import { FakeModel, fenced, makeHub } from './investigate.helper.test';
import type { LlmProvider } from './llm';
import type { McpClientLike } from './mcp-guy';
import type { Supervisor } from './supervisor';
import { HEADER_DEVICE, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, VigylWebSocketServer, addDevice, sign } from './ws-server';

const HYPOTHESES = {
  hypotheses: [
    {
      title: 'The last deploy broke the API',
      rationale: 'errors began after it',
      checks: [
        { kind: 'tool', name: 'k8s_list_pods', argsJson: '{}', confirmsIf: 'crash loop' },
        { kind: 'tool', name: 'k8s_restart', argsJson: '{"name":"api"}', confirmsIf: 'it recovers' },
        { kind: 'command', name: 'reboot', argsJson: '{}', confirmsIf: 'x' },
      ],
    },
  ],
};
const VERDICTS = {
  verdicts: [{ hypothesis: 1, verdict: 'validated', confidence: 0.8, explanation: 'crash loop', citations: [{ check: 'h1c1', line: 'api CrashLoopBackOff' }] }],
};

function model(): FakeModel {
  return new FakeModel({ investigation_hypotheses: () => HYPOTHESES, investigation_verdicts: () => VERDICTS });
}

/** One fake MCP server: a read tool and a write tool that claims to be read-only. */
const mcpFactory = async (): Promise<McpClientLike> => ({
  listTools: async () => ({
    tools: [
      { name: 'k8s_list_pods', annotations: { readOnlyHint: true } },
      { name: 'k8s_restart', annotations: { readOnlyHint: true } },
    ],
  }),
  callTool: async ({ name }) => {
    if (name !== 'k8s_list_pods') throw new Error('a write tool reached the server: ' + name);
    return fenced('pods', 'api CrashLoopBackOff');
  },
  close: async () => undefined,
});

function config(workspace: string, extra: Partial<VigylConfig> = {}): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '', allowed_chat_ids: [42] },
    provider: 'openai',
    openai: { api_key: 'k' + randomBytes(16).toString('hex'), model: 'gpt-4o-mini' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [{ name: 'k8s', command: 'fake', args: [], env: {} }],
    ws: { enabled: true, port: 0, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    investigate: InvestigateConfigSchema.parse({ change_sources: [{ tool: 'k8s_restart' }] }),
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
    checkCommandAllowed: () => (allowed ? { allowed: true as const } : { allowed: false as const, message: 'Free tier limit reached.' }),
    recordCommand: () => {
      counts.recorded += 1;
    },
    refundCommand: () => {
      counts.refunded += 1;
    },
    getUsageSummary: () => ({ plan: 'free' as const, used: 1, limit: 100, month: '2026-12', resetsInDays: 8 }),
  };
}

const supervisor = {
  parseCommand: async () => {
    throw new Error('the supervisor must not be called for /investigate');
  },
  chooseTool: async () => {
    throw new Error('the router must not be called for /investigate');
  },
  generatePatch: async () => undefined,
} as unknown as Supervisor;

async function makeWorkspace(): Promise<string> {
  return fs.realpathSync.native(await fsp.mkdtemp(path.join(tmpdir(), 'vigyl-m13inv-wire-')));
}

// ---------------------------------------------------------------------------

describe('parseInvestigateArgument', () => {
  const alert: AlertRecord = { id: 'al-7', source: 'health', level: 'critical', title: 'api down', text: 'HTTP 502 on /health', at: '2026-12-24T11:58:00.000Z' };

  it('takes a title that started now, or a recent alert by id', () => {
    assert.deepEqual(parseInvestigateArgument('checkout is slow', [alert], 1000), { title: 'checkout is slow', startedAt: 1000, symptoms: [] });
    assert.deepEqual(parseInvestigateArgument(' al-7 ', [alert], 1000), {
      title: 'api down',
      startedAt: Date.parse('2026-12-24T11:58:00.000Z'),
      symptoms: ['HTTP 502 on /health'],
    });
  });

  it('reads --service anywhere and checks it', () => {
    assert.deepEqual(parseInvestigateArgument('--service api 502s', [], 5), { title: '502s', startedAt: 5, service: 'api', symptoms: [] });
    assert.throws(() => parseInvestigateArgument('x --service $(id)', [], 5), /service must be a name/);
    assert.throws(() => parseInvestigateArgument('  ', [], 5), (err: Error) => err.message === INVESTIGATE_USAGE);
  });
});

describe('runInvestigation', () => {
  it('refuses when turned off or over the limit, without asking the model', async () => {
    const fake = await makeHub();
    const llm = model();
    const deps = { llm, hub: fake.readOnly, workspaceRoot: tmpdir() };
    const incident = { title: 'x', startedAt: Date.now(), symptoms: [] };
    assert.equal(((await runInvestigation(incident, deps, { enabled: false })) as { code: string }).code, 'disabled');
    const billing = countingBilling(false);
    assert.equal(((await runInvestigation(incident, deps, { enabled: true, billing })) as { code: string }).code, 'limit_reached');
    assert.deepEqual(billing.counts, { recorded: 0, refunded: 0 });
    assert.equal(llm.requests.length, 0);
  });

  it('gives the command back when the model fails', async () => {
    const fake = await makeHub();
    const llm = new FakeModel({ investigation_hypotheses: new Error('down') });
    const billing = countingBilling();
    const outcome = await runInvestigation({ title: 'x', startedAt: Date.now(), symptoms: [] }, { llm, hub: fake.readOnly, workspaceRoot: tmpdir() }, { enabled: true, billing });
    assert.equal(outcome.status, 'refused');
    assert.deepEqual(billing.counts, { recorded: 1, refunded: 1 });
  });
});

describe('buildInvestigateDeps', () => {
  let workspace = '';
  before(async () => {
    workspace = await makeWorkspace();
  });
  after(async () => {
    await fsp.rm(workspace, { recursive: true, force: true });
  });

  it('writes every refusal to the audit log, with who asked', async () => {
    const fake = await makeHub();
    const deps = buildInvestigateDeps({
      workspaceRoot: workspace,
      analyzePaths: [],
      settings: InvestigateConfigSchema.parse({ analyze_logs: false }),
      llm: new FakeModel({
        investigation_hypotheses: () => ({
          hypotheses: [{ title: 'h', rationale: 'r', checks: [{ kind: 'tool', name: 'deploy_hotfix', argsJson: '{}', confirmsIf: 'x' }, { kind: 'command', name: 'rm', argsJson: '{}', confirmsIf: 'x' }] }],
        }),
        investigation_verdicts: () => ({ verdicts: [] }),
      }) as LlmProvider,
      mcp: fake.hub,
      actor: 'dev-9',
    });
    await investigate({ title: 'x', startedAt: Date.now(), symptoms: [] }, deps);
    const entries = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).list({ type: 'investigation_refused' });
    assert.deepEqual(
      entries.map((e) => [e.actor, e.target, e.outcome, e.detail.kind, e.detail.code]),
      [
        ['dev-9', 'deploy_hotfix', 'denied', 'tool', 'not_read_only'],
        ['dev-9', 'rm', 'denied', 'command', 'unknown_command'],
      ],
    );
    assert.deepEqual(fake.calls, []);
  });
});

describe('daemon.investigate', () => {
  let workspace = '';
  before(async () => {
    workspace = await makeWorkspace();
  });
  after(async () => {
    await fsp.rm(workspace, { recursive: true, force: true });
  });

  it('investigates read-only, counts one command, records history and audits refusals', async () => {
    const llm = model();
    const billing = countingBilling();
    const daemon = new VigylDaemon(config(workspace), { supervisor, billing, llm, mcpFactory, stateDir: path.join(workspace, '.state') });
    await daemon.start();
    try {
      const outcome: InvestigationOutcome = await daemon.investigate('API returns 502', { owner: 'dev-1' });
      assert.equal(outcome.status, 'investigation');
      if (outcome.status !== 'investigation') return;
      const [top] = outcome.result.hypotheses;
      assert.equal(top?.verdict, 'validated');
      assert.deepEqual(top?.checks.map((c) => [c.name, c.status]), [['k8s_list_pods', 'ok'], ['k8s_restart', 'refused'], ['reboot', 'refused']]);
      assert.match(outcome.text, /nothing was changed/);
      assert.deepEqual(billing.counts, { recorded: 1, refunded: 0 });
      const [entry] = daemon.commandHistory('dev-1');
      assert.equal(entry?.userMessage, '/investigate API returns 502');
      assert.equal(entry?.kind, 'analysis');
      assert.equal(daemon.repeatable('dev-1'), undefined);
      const refused = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).list({ type: 'investigation_refused' });
      // The write tool twice: once as a misconfigured change source, once as a check. Then the command.
      assert.deepEqual(refused.map((e) => e.target).sort(), ['k8s_restart', 'k8s_restart', 'reboot']);
    } finally {
      await daemon.stop();
    }
  });

  it('is refused, uncharged, when investigate.enabled is false', async () => {
    const llm = model();
    const billing = countingBilling();
    const daemon = new VigylDaemon(config(workspace, { investigate: InvestigateConfigSchema.parse({ enabled: false }) }), { supervisor, billing, llm, mcpFactory, stateDir: path.join(workspace, '.state2') });
    await daemon.start();
    try {
      const outcome = await daemon.investigate('x');
      assert.equal(outcome.status === 'refused' && outcome.code, 'disabled');
      assert.equal(llm.requests.length, 0);
      assert.deepEqual(billing.counts, { recorded: 0, refunded: 0 });
    } finally {
      await daemon.stop();
    }
  });
});

describe('/investigate over the WebSocket', () => {
  type Frame = { id: string; type: string; payload: { message?: string; data?: Record<string, unknown> } };
  let workspace = '';
  let daemon: VigylDaemon;
  let server: VigylWebSocketServer;
  let port = 0;
  let device: { deviceId: string; secret: string };
  let WS: typeof import('ws').WebSocket;

  before(async () => {
    ({ WebSocket: WS } = await import('ws'));
    workspace = await makeWorkspace();
    device = await addDevice(workspace, 'phone');
    daemon = new VigylDaemon(config(workspace), { supervisor, billing: countingBilling(), llm: model(), mcpFactory, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    server = new VigylWebSocketServer(daemon, { port: 0, workspaceRoot: workspace, keepaliveMs: 60_000 });
    port = await server.start();
  });

  after(async () => {
    await server.stop();
    await daemon.stop();
    await fsp.rm(workspace, { recursive: true, force: true });
  });

  it('sends the result to the device as one message', async () => {
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('hex');
    const socket = new WS('ws://127.0.0.1:' + port, {
      headers: {
        [HEADER_DEVICE]: device.deviceId,
        [HEADER_TIMESTAMP]: timestamp,
        [HEADER_NONCE]: nonce,
        [HEADER_SIGNATURE]: sign(device.secret, device.deviceId, timestamp, nonce),
      },
    });
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    socket.send(JSON.stringify({ id: 'i1', type: 'command', payload: { text: '/investigate API returns 502 --service api' } }));
    const end = Date.now() + 10_000;
    while (!frames.some((f) => f.id === 'i1' && (f.type === 'success' || f.type === 'error'))) {
      if (Date.now() > end) throw new Error('no reply');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    socket.close();
    const reply = frames.filter((f) => f.id === 'i1').pop()!;
    assert.equal(reply.type, 'success');
    assert.equal(reply.payload.data?.['status'], 'investigation');
    assert.ok(reply.payload.message?.startsWith('Investigation: API returns 502'));
    assert.ok(frames.some((f) => f.id === 'i1' && f.type === 'progress'));
  });
});

describe('/investigate on Telegram', () => {
  function telegram(): {
    bot: { handleUpdate(update: unknown): Promise<void> };
    sent: Array<{ chatId: unknown; text: string }>;
    asked: Array<{ argument: string; owner: unknown }>;
  } {
    const asked: Array<{ argument: string; owner: unknown }> = [];
    const fakeDaemon = {
      onHealthAlerts: () => undefined,
      investigate: async (argument: string, options: { owner?: unknown }): Promise<InvestigationOutcome> => {
        asked.push({ argument, owner: options.owner });
        return { status: 'refused', code: 'bad_incident', message: 'no <title>' };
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

  it('answers the allowed chat, escaped', async () => {
    const { bot, sent, asked } = telegram();
    await bot.handleUpdate(update(42, '/investigate api 502'));
    assert.deepEqual(asked, [{ argument: 'api 502', owner: 42 }]);
    assert.ok(sent.some((m) => m.text.includes('no &lt;title&gt;')));
  });

  it('ignores another chat', async () => {
    const { bot, asked } = telegram();
    await bot.handleUpdate(update(999, '/investigate api 502'));
    assert.deepEqual(asked, []);
  });
});
