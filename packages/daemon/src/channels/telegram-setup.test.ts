/**
 * Telegram optional (telegram-setup.ts). With no bot token: no bot is built,
 * nothing polls, a command from the app runs, alerts reach the app, and an
 * approval for something with no chat goes to the app only. With a token:
 * registered as before, and a polling stop exits only when the app's
 * WebSocket server is not up; otherwise it alerts the app and retries.
 */
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { VigylDaemon } from '../daemon';
import type { VigylConfig } from '../config';
import type { AlertRecord } from '../alerts';
import type { ParsedCommand, Supervisor } from '../supervisor';
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  VigylWebSocketServer,
  sign,
  type AuthorizedDevice,
} from '../ws-server';
import { setupTelegram, type TelegramBot } from './telegram-setup';
import { waitFor } from '../../tests/channel-fakes';

const OWNER_PHONE: AuthorizedDevice = { deviceId: 'ownerphone01', secret: randomBytes(32).toString('hex'), label: 'owner phone' };

let workspace: string;

function makeConfig(botToken: string, chats: number[] = []): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: botToken, allowed_chat_ids: chats },
    provider: 'anthropic',
    anthropic: { api_key: ['sk', 'ant', 'test'].join('-'), model: 'claude-haiku-4-5' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [],
    ws: { enabled: true, port: 8472, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    escalation: { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } },
    metrics: { datadog: { enabled: false, cache_seconds: 60, queries: [] } },
    saml: { enabled: false, idp: {}, allowed_email_domains: [], admin_emails: [], required: false, session_hours: 8 },
    slack: { enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [], team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '' },
    hitl: { require_for: ['production', 'delete', 'push'], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 0, context_lines: 80 },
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

class QueueSupervisor {
  constructor(private readonly queue: ParsedCommand[]) {}
  async parseCommand(): Promise<ParsedCommand> {
    const next = this.queue.shift();
    if (next === undefined) throw new Error('no parse queued');
    return next;
  }
  async generatePatch(): Promise<undefined> {
    return undefined;
  }
}

function headersFor(device: AuthorizedDevice): Record<string, string> {
  const timestamp = String(Date.now());
  const nonce = randomBytes(12).toString('hex');
  return {
    [HEADER_DEVICE]: device.deviceId,
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: sign(device.secret, device.deviceId, timestamp, nonce),
  };
}

interface Phone {
  socket: import('ws').WebSocket;
  frames: Array<Record<string, unknown>>;
}

async function connectPhone(port: number, device: AuthorizedDevice): Promise<Phone> {
  const { WebSocket } = await import('ws');
  const socket = new WebSocket('ws://127.0.0.1:' + port, { headers: headersFor(device) });
  const frames: Array<Record<string, unknown>> = [];
  socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Record<string, unknown>));
  await waitFor(() => frames.some((frame) => frame['type'] === 'hello'), 3_000, 'hello');
  return { socket, frames };
}

function final(phone: Phone, id: string): Record<string, unknown> | undefined {
  return phone.frames.find((frame) => frame['id'] === id && (frame['type'] === 'success' || frame['type'] === 'error'));
}

/** A bot that never touches Telegram; the test drives its polling callbacks. */
function fakeBot(onRestart: () => void = () => undefined): TelegramBot & { restarts: number; started: number } {
  const bot = {
    restarts: 0,
    started: 0,
    start: async () => {
      bot.started += 1;
    },
    stop: async () => undefined,
    restartPolling: async () => {
      bot.restarts += 1;
      onRestart();
    },
    setCommandListener: () => undefined,
    useDecider: () => undefined,
    deliver: async () => undefined,
    deliverApproval: async () => false,
    mayApprove: () => true,
    approverChatIds: () => [7],
    requestApproval: () => new Promise<never>(() => undefined),
  };
  return bot as unknown as TelegramBot & { restarts: number; started: number };
}

let rejections: unknown[] = [];
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-telegram-setup-')));
  rejections = [];
  process.on('unhandledRejection', onRejection);
});

afterEach(() => {
  process.off('unhandledRejection', onRejection);
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('Telegram off (no bot token)', () => {
  it('builds no bot, and the daemon works through the app: a command, an alert and an approval', async () => {
    const config = makeConfig('');
    const supervisor = new QueueSupervisor([
      { action: 'exec', target: 'repo', command: 'echo hello-from-app', isDestructive: false, description: 'Say hello.', requiresApproval: false },
      { action: 'exec', target: 'repo', command: 'echo removed', isDestructive: true, description: 'Delete the build folder.', requiresApproval: true },
    ]);
    const daemon = new VigylDaemon(config, { supervisor: supervisor as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
    const server = new VigylWebSocketServer(daemon, {
      port: 0,
      host: '127.0.0.1',
      workspaceRoot: workspace,
      devices: new Map([[OWNER_PHONE.deviceId, OWNER_PHONE]]),
      team: { isMember: () => true, isAdmin: () => true, touch: () => undefined, members: () => [] } as never,
      keepaliveMs: 60_000,
    });
    let built = 0;
    const exits: string[] = [];
    const phones: Phone[] = [];
    await daemon.start();
    try {
      const port = await server.start();
      daemon.setAppApprovalRoute({
        approvers: () => server.appApprovers(),
        push: (result, requestedBy) => server.pushApproval(result, requestedBy),
      });
      const telegram = await setupTelegram(config, daemon, {
        appInterface: () => true,
        exit: (reason) => exits.push(reason),
        createBot: () => {
          built += 1;
          return fakeBot();
        },
      });
      assert.equal(telegram.enabled, false);
      assert.equal(built, 0, 'no bot is constructed');
      assert.equal(telegram.running(), false);
      assert.deepEqual(daemon.channels.list(), [], 'nothing registered, nothing polls');
      assert.deepEqual(telegram.approverChatIds(), [], 'no chat can approve anything');

      const phone = await connectPhone(port, OWNER_PHONE);
      phones.push(phone);

      // A command from the app.
      phone.socket.send(JSON.stringify({ id: 'c1', type: 'command', payload: { text: 'say hello' } }));
      await waitFor(() => final(phone, 'c1') !== undefined, 10_000, 'the command result');
      const answer = final(phone, 'c1')!;
      assert.equal(answer['type'], 'success', JSON.stringify(answer));
      assert.ok(JSON.stringify(answer).includes('hello-from-app'));

      // An alert reaches the app; nothing tries Telegram.
      assert.doesNotThrow(() => daemon.alerts.publish({ source: 'health', level: 'error', title: 'Disk full', text: 'root is at 99%' }));
      await waitFor(() => phone.frames.some((frame) => frame['type'] === 'alert'), 3_000, 'the alert frame');
      const alert = phone.frames.find((frame) => frame['type'] === 'alert')!['payload'] as Record<string, unknown>;
      assert.equal(alert['title'], 'Disk full');

      // An approval for something with no chat (an API key, say) goes to the app only.
      const first = await daemon.handleCommand('delete the build folder', () => undefined, { owner: 'api:k1', delegates: daemon.appApprovers() });
      assert.equal(first.status, 'approval_required');
      if (first.status !== 'approval_required') return;
      void telegram.askOwner(first, 'API key "ci" (k1)');
      await waitFor(
        () => phone.frames.some((frame) => frame['type'] === 'hitl_request' && (frame['payload'] as Record<string, unknown>)['approvalId'] === first.approvalId),
        3_000,
        'the push to the app',
      );
      phone.socket.send(JSON.stringify({ id: 'a1', type: 'approve', payload: { approvalId: first.approvalId } }));
      await waitFor(() => final(phone, 'a1') !== undefined, 10_000, 'the approval answer');
      assert.equal(final(phone, 'a1')!['type'], 'success', JSON.stringify(final(phone, 'a1')));

      assert.deepEqual(exits, []);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(rejections, [], 'no unhandled rejection');
      telegram.stop();
    } finally {
      for (const phone of phones) phone.socket.close();
      await server.stop();
      await daemon.stop();
    }
  });

  it('enabled: false with a token set is off as well', async () => {
    const config = makeConfig('1:x', [7]);
    config.telegram.enabled = false;
    const daemon = new VigylDaemon(config, { stateDir: path.join(workspace, '.vigyl') });
    let built = 0;
    const telegram = await setupTelegram(config, daemon, {
      appInterface: () => false,
      exit: () => undefined,
      createBot: () => {
        built += 1;
        return fakeBot();
      },
    });
    assert.equal(telegram.enabled, false);
    assert.equal(built, 0);
  });
});

describe('Telegram on: unchanged, and what a polling stop does', () => {
  async function onSetup(appUp: boolean, delays: number[] = [10, 20]) {
    const config = makeConfig('1:x', [7, -100]);
    const daemon = new VigylDaemon(config, { stateDir: path.join(workspace, '.vigyl') });
    // What daemon.start() does for channels (run.ts starts the daemon first), without the rest of it.
    await daemon.channels.startAll();
    const alerts: AlertRecord[] = [];
    daemon.alerts.on((alert) => alerts.push(alert));
    const exits: string[] = [];
    let onStopped: (reason: string) => void = () => undefined;
    let onStarted: () => void = () => undefined;
    const bot = fakeBot(() => undefined);
    const telegram = await setupTelegram(config, daemon, {
      appInterface: () => appUp,
      exit: (reason) => exits.push(reason),
      retryDelaysMs: delays,
      createBot: (_c, _d, stopped, started) => {
        onStopped = stopped;
        onStarted = started;
        return bot;
      },
    });
    return { daemon, telegram, bot, alerts, exits, stop: (reason: string) => onStopped(reason), started: () => onStarted() };
  }

  it('registers the bot as a channel and starts it, with its private chats as approvers', async () => {
    const { daemon, telegram, bot } = await onSetup(true);
    assert.equal(telegram.enabled, true);
    assert.equal(bot.started, 1);
    assert.deepEqual(daemon.channels.list(), [{ id: 'telegram', running: true }]);
    assert.equal(telegram.running(), true);
    assert.deepEqual(telegram.approverChatIds(), [7]);
    telegram.stop();
  });

  it('exits when polling stops and the app WebSocket server is not up (Telegram is the only way in)', async () => {
    const { telegram, bot, exits, alerts, stop } = await onSetup(false);
    stop('401: Unauthorized');
    assert.deepEqual(exits, ['401: Unauthorized']);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(bot.restarts, 0, 'no retry');
    assert.equal(alerts.length, 0);
    telegram.stop();
  });

  it('with the app up: keeps running, alerts the app once, retries with backoff, and says when it is back', async () => {
    const { telegram, bot, exits, alerts, stop, started } = await onSetup(true);
    stop('network down');
    assert.deepEqual(exits, [], 'the process keeps running');
    assert.equal(telegram.running(), false);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.title, 'Telegram polling stopped');
    assert.equal(alerts[0]?.level, 'error');
    await waitFor(() => bot.restarts === 1, 2_000, 'the first retry');

    // The retry fails too: logged, but the app is not told again.
    stop('network still down');
    await waitFor(() => bot.restarts === 2, 2_000, 'the second retry');
    assert.equal(alerts.length, 1, 'one alert per outage, not one per retry');

    started();
    assert.equal(telegram.running(), true);
    assert.equal(alerts.length, 2);
    assert.equal(alerts[1]?.title, 'Telegram is back');
    assert.equal(alerts[1]?.level, 'info');

    // A later outage starts the backoff (and the alert) over.
    stop('again');
    assert.equal(alerts.length, 3);
    await waitFor(() => bot.restarts === 3, 2_000, 'the retry after the second outage');
    telegram.stop();
  });

  it('stop() cancels a pending retry', async () => {
    const { telegram, bot, stop } = await onSetup(true, [30]);
    stop('network down');
    telegram.stop();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(bot.restarts, 0);
    // A stop reported during shutdown schedules nothing either.
    stop('shutting down');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(bot.restarts, 0);
  });
});
