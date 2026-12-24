/**
 * Telegram as a Channel, end to end (Month 14, feature 33; Ankith's rule of
 * 2026-12-25): a destructive request asked for in Telegram is shown there with
 * Deny only, an Approve press for it is refused and left pending, and the
 * owner's paired app device (over the real WebSocket server, HMAC and all) is
 * the one that approves it. A teammate's device and an unknown owner cannot.
 */
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CALLBACK_APPROVE, CALLBACK_DENY, TelegramInterface } from '../bot';
import { VigylDaemon } from '../daemon';
import type { VigylConfig } from '../config';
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
import { DESTRUCTIVE_CHAT_REFUSAL } from './policy';
import { TelegramChannel } from './telegram';
import { waitFor } from '../../tests/channel-fakes';

const CHAT = 7;
const OWNER_PHONE: AuthorizedDevice = { deviceId: 'ownerphone01', secret: randomBytes(32).toString('hex'), label: 'owner phone' };
const MATE_PHONE: AuthorizedDevice = { deviceId: 'matephone001', secret: randomBytes(32).toString('hex'), label: 'teammate phone' };

let workspace: string;

function makeConfig(): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '1:x', allowed_chat_ids: [CHAT] },
    provider: 'anthropic',
    anthropic: { api_key: ['sk', 'ant', 'test'].join('-'), model: 'claude-haiku-4-5' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [],
    ws: { enabled: false, port: 8472, host: '127.0.0.1' },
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

/** The model says "not destructive"; the flag on the parse makes it destructive, and it only echoes. */
class OneShotSupervisor {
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

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

interface Inner {
  api: { config: { use: (t: unknown) => void } };
  botInfo: unknown;
  handleUpdate: (u: unknown) => Promise<void>;
}

/** A TelegramInterface whose every Telegram call is answered in-process (the bot tests' fake transport). */
function fakeTelegram(config: VigylConfig, daemon: VigylDaemon): { bot: TelegramInterface; calls: ApiCall[]; inner: Inner } {
  const calls: ApiCall[] = [];
  const bot = new TelegramInterface(config, daemon);
  const inner = (bot as unknown as { bot: Inner }).bot;
  inner.api.config.use(async (_prev: unknown, method: string, payload: Record<string, unknown>) => {
    calls.push({ method, payload });
    return { ok: true, result: method === 'sendMessage' ? { message_id: calls.length, date: 0, chat: { id: payload['chat_id'], type: 'private' } } : true };
  });
  inner.botInfo = { id: 1, is_bot: true, first_name: 'vigyl', username: 'vigyl_test_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false };
  // No long polling in a test: the registry's start/stop reach these.
  (bot as unknown as { start: () => Promise<void>; stop: () => Promise<void> }).start = async () => undefined;
  (bot as unknown as { start: () => Promise<void>; stop: () => Promise<void> }).stop = async () => undefined;
  return { bot, calls, inner };
}

let update = 0;
function textUpdate(text: string): unknown {
  update += 1;
  return {
    update_id: update,
    message: { message_id: update, date: 0, chat: { id: CHAT, type: 'private', first_name: 'owner' }, from: { id: CHAT, is_bot: false, first_name: 'owner' }, text },
  };
}
function pressUpdate(data: string): unknown {
  update += 1;
  return {
    update_id: update,
    callback_query: {
      id: 'q' + update,
      from: { id: CHAT, is_bot: false, first_name: 'owner' },
      chat_instance: 'c',
      data,
      message: { message_id: 1, date: 0, chat: { id: CHAT, type: 'private', first_name: 'owner' } },
    },
  };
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

function hitlFor(phone: Phone, approvalId: string): Record<string, unknown> | undefined {
  return phone.frames.find(
    (frame) => frame['type'] === 'hitl_request' && (frame['payload'] as Record<string, unknown>)['approvalId'] === approvalId,
  );
}

/** The answer to one request: its success or error frame, not its progress lines. */
function final(phone: Phone, id: string): Record<string, unknown> | undefined {
  return phone.frames.find((frame) => frame['id'] === id && (frame['type'] === 'success' || frame['type'] === 'error'));
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-telegram-channel-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('Telegram through the channel registry, with the app', () => {
  it('refuses a destructive approval in Telegram; the paired owner device approves it, a teammate device cannot', async () => {
    const config = makeConfig();
    const supervisor = new OneShotSupervisor([
      {
        action: 'exec',
        target: 'repo',
        command: 'echo removed',
        isDestructive: true,
        description: 'Delete the build folder.',
        requiresApproval: true,
      },
    ]);
    const daemon = new VigylDaemon(config, { supervisor: supervisor as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
    // The owner's phone is a team admin (run.ts syncs the owner's devices so); the teammate's is a member.
    const team = {
      isMember: (id: string) => id === OWNER_PHONE.deviceId || id === MATE_PHONE.deviceId,
      isAdmin: (id: string) => id === OWNER_PHONE.deviceId,
      touch: () => undefined,
      members: () => [],
    };
    const server = new VigylWebSocketServer(daemon, {
      port: 0,
      host: '127.0.0.1',
      workspaceRoot: workspace,
      devices: new Map([
        [OWNER_PHONE.deviceId, OWNER_PHONE],
        [MATE_PHONE.deviceId, MATE_PHONE],
      ]),
      team: team as never,
      keepaliveMs: 60_000,
    });
    const phones: Phone[] = [];
    await daemon.start();
    try {
      const port = await server.start();
      daemon.setAppApprovalRoute({
        approvers: () => server.appApprovers(),
        push: (result, requestedBy) => server.pushApproval(result, requestedBy),
      });
      const { bot, calls, inner } = fakeTelegram(config, daemon);
      await daemon.channels.register(new TelegramChannel(bot, daemon.channels.decider));
      assert.deepEqual(daemon.channels.list(), [{ id: 'telegram', running: true }]);

      const owner = await connectPhone(port, OWNER_PHONE);
      const mate = await connectPhone(port, MATE_PHONE);
      phones.push(owner, mate);

      // Asked in Telegram.
      await inner.handleUpdate(textUpdate('delete the build folder'));
      const prompt = calls.find((call) => call.method === 'sendMessage' && JSON.stringify(call.payload['reply_markup'] ?? '').includes(CALLBACK_DENY + ':'));
      assert.ok(prompt, 'the prompt was sent');
      assert.ok(String(prompt.payload['text']).includes(DESTRUCTIVE_CHAT_REFUSAL));
      const markup = JSON.stringify(prompt.payload['reply_markup']);
      assert.ok(!markup.includes(CALLBACK_APPROVE + ':'), 'Deny only');
      const approvalId = (new RegExp(CALLBACK_DENY + ':([0-9a-f-]+)').exec(markup) ?? [])[1] ?? '';
      assert.equal(daemon.approvalRisk(approvalId), 'destructive');

      // Pushed to the owner's phone only, as a request from Telegram.
      await waitFor(() => hitlFor(owner, approvalId) !== undefined, 3_000, 'the push to the owner phone');
      const pushed = hitlFor(owner, approvalId)!['payload'] as Record<string, unknown>;
      assert.equal(pushed['onCall'], true);
      assert.equal(pushed['requestedBy'], 'Telegram');
      assert.equal(pushed['command'], 'echo removed');
      assert.equal(hitlFor(mate, approvalId), undefined, 'never to a teammate');

      // A forged Approve in Telegram is refused and leaves it pending.
      await inner.handleUpdate(pressUpdate(CALLBACK_APPROVE + ':' + approvalId));
      assert.equal(daemon.approvalRisk(approvalId), 'destructive', 'still pending');
      assert.ok(calls.filter((call) => call.method === 'sendMessage').some((call) => String(call.payload['text']).includes(DESTRUCTIVE_CHAT_REFUSAL)));

      // Someone else's owner key, and the teammate's device over the WebSocket, cannot claim it.
      const stranger = await daemon.approve(approvalId, () => undefined, { owner: 'unpairedphone' });
      assert.equal(stranger.status, 'rejected');
      mate.socket.send(JSON.stringify({ id: 'm1', type: 'approve', payload: { approvalId } }));
      await waitFor(() => final(mate, 'm1') !== undefined, 3_000, 'the teammate answer');
      assert.equal(final(mate, 'm1')?.['type'], 'error');
      assert.equal(daemon.approvalRisk(approvalId), 'destructive', 'still pending after both');

      // A second connection of the owner's phone is shown it again (it was offline, say).
      const later = await connectPhone(port, OWNER_PHONE);
      phones.push(later);
      await waitFor(() => hitlFor(later, approvalId) !== undefined, 3_000, 'the replay');

      // The owner's phone approves it.
      owner.socket.send(JSON.stringify({ id: 'o1', type: 'approve', payload: { approvalId } }));
      await waitFor(() => final(owner, 'o1') !== undefined, 10_000, 'the owner answer');
      const answer = final(owner, 'o1')!;
      assert.equal(answer['type'], 'success', JSON.stringify(answer));
      assert.equal(daemon.approvalRisk(approvalId), undefined, 'used');

      // A phone connecting now is not shown it again.
      const after = await connectPhone(port, OWNER_PHONE);
      phones.push(after);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(hitlFor(after, approvalId), undefined);
    } finally {
      for (const phone of phones) phone.socket.close();
      await server.stop();
      await daemon.stop();
    }
  });

  it('approves a write request from Telegram, as before', async () => {
    const config = makeConfig();
    const supervisor = new OneShotSupervisor([
      { action: 'exec', target: 'repo', command: 'echo pushed', isDestructive: false, description: 'Push.', requiresApproval: true },
    ]);
    const daemon = new VigylDaemon(config, { supervisor: supervisor as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    try {
      const { bot, calls, inner } = fakeTelegram(config, daemon);
      await daemon.channels.register(new TelegramChannel(bot, daemon.channels.decider));
      await inner.handleUpdate(textUpdate('push it'));
      const prompt = calls.find((call) => call.method === 'sendMessage' && JSON.stringify(call.payload['reply_markup'] ?? '').includes(CALLBACK_APPROVE + ':'));
      assert.ok(prompt, 'Approve and Deny');
      const approvalId = (new RegExp(CALLBACK_APPROVE + ':([0-9a-f-]+)').exec(JSON.stringify(prompt.payload['reply_markup'])) ?? [])[1] ?? '';
      assert.equal(daemon.approvalRisk(approvalId), 'write');
      await inner.handleUpdate(pressUpdate(CALLBACK_APPROVE + ':' + approvalId));
      assert.equal(daemon.approvalRisk(approvalId), undefined, 'approved and used');
      assert.ok(calls.some((call) => call.method === 'sendMessage' && String(call.payload['text']).includes('Done')));
    } finally {
      await daemon.stop();
    }
  });
});
