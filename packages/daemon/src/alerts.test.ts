/**
 * Alerts for the phone app: the frame, redaction, the per-device cap, the
 * /alerts ring, and the three sources (log watcher, health, escalation)
 * reaching an authenticated device over the real server.
 */
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  ALERT_RING_SIZE,
  AlertFeed,
  DeviceAlertLimiter,
  MAX_ALERT_TEXT,
  MAX_ALERT_TITLE,
  cleanAlertString,
  makeAlert,
  type AlertEvent,
} from './alerts';
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  VigylWebSocketServer,
  addDevice,
  sign,
  type AuthorizedDevice,
  type WsDaemonLike,
} from './ws-server';
import { VigylDaemon, type Escalator } from './daemon';
import { Supervisor } from './supervisor';
import type { LlmProvider } from './llm';
import type { VigylConfig } from './config';
import type { GiveUpEvent } from './pagerduty-escalation';

const NL = String.fromCharCode(10);
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

/** Built at run time so no token-shaped literal sits in the source. */
function runtimeSecret(): string {
  return ['sk', 'proj', randomBytes(24).toString('hex')].join('-');
}

describe('alert text', () => {
  it('redacts a secret and strips control bytes, keeping newlines only in the text', () => {
    const secret = runtimeSecret();
    const text = cleanAlertString('ERROR key=' + secret + NL + ESC + '[31mred' + ESC + '[0m' + BEL, MAX_ALERT_TEXT, true);
    assert.equal(text.includes(secret), false);
    assert.ok(text.includes('sk-[REDACTED]'));
    assert.ok(text.includes(NL));
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      assert.ok(code === 10 || code >= 32, 'no control byte ' + code);
    }
    const title = cleanAlertString('one' + NL + 'two', MAX_ALERT_TITLE, false);
    assert.equal(title, 'one two');
  });

  it('clips the title to 80 and the text to 500', () => {
    const alert = makeAlert({ source: 'log', level: 'error', title: 'T'.repeat(300), text: 'x'.repeat(5000) });
    assert.ok(alert.title.length <= MAX_ALERT_TITLE);
    assert.ok(alert.text.length <= MAX_ALERT_TEXT);
    assert.ok(Number.isFinite(Date.parse(alert.at)));
  });

  it('refuses an unknown source or level', () => {
    assert.throws(() => makeAlert({ source: 'nope' as never, level: 'error', title: 't', text: 't' }));
    assert.throws(() => makeAlert({ source: 'log', level: 'loud' as never, title: 't', text: 't' }));
  });
});

describe('the ring', () => {
  it('keeps the last 50, newest first', () => {
    const feed = new AlertFeed();
    for (let i = 0; i < 70; i++) feed.publish({ source: 'health', level: 'warning', title: 'n' + i, text: '' });
    const recent = feed.recent();
    assert.equal(recent.length, ALERT_RING_SIZE);
    assert.equal(recent[0]?.title, 'n69');
    assert.equal(recent[49]?.title, 'n20');
  });
});

describe('the per-device cap', () => {
  it('sends 20 a minute, then one "N more alerts" summary at the end of the window', () => {
    let now = 1_000_000;
    const timers: Array<{ fn: () => void; at: number }> = [];
    const limiter = new DeviceAlertLimiter({
      now: () => now,
      setTimer: (fn, ms) => {
        timers.push({ fn, at: now + ms });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => undefined,
    });
    const got: AlertEvent[] = [];
    const other: AlertEvent[] = [];
    for (let i = 0; i < 25; i++) {
      const level = i === 22 ? 'critical' : 'warning';
      limiter.offer('phone', makeAlert({ source: 'log', level, title: 'a' + i, text: '' }), (e) => got.push(e));
    }
    limiter.offer('laptop', makeAlert({ source: 'log', level: 'info', title: 'b', text: '' }), (e) => other.push(e));
    assert.equal(got.length, 20);
    assert.equal(other.length, 1, 'the cap is per device');
    assert.equal(timers.length, 1, 'one summary timer');

    now = timers[0]!.at;
    timers[0]!.fn();
    assert.equal(got.length, 21);
    const summary = got[20]!;
    assert.equal(summary.type, 'alert');
    assert.equal(summary.payload.title, '5 more alerts');
    assert.equal(summary.payload.level, 'critical', 'the most severe held-back level');

    // A new window starts fresh.
    limiter.offer('phone', makeAlert({ source: 'log', level: 'error', title: 'c', text: '' }), (e) => got.push(e));
    assert.equal(got.length, 22);
    limiter.reset();
  });
});

// ---------------------------------------------------------------------------
// Live: the real daemon behind the real server
// ---------------------------------------------------------------------------

type Frame = { id: string; type: string; payload: Record<string, unknown> };

const parse = (command: string) => ({
  action: 'run',
  target: 'script',
  command,
  isDestructive: false,
  description: 'Run the script.',
  requiresApproval: false,
});
const NO_FIX = { canFix: false, filePath: '', contents: '', explanation: 'none' };

describe('alerts over a live connection', () => {
  let WS: typeof import('ws').WebSocket;
  let workspace = '';
  let server: VigylWebSocketServer | undefined;
  let daemon: VigylDaemon | undefined;
  const counts = { allowed: 0, recorded: 0, parses: 0, handled: 0 };
  const answers: unknown[] = [];
  const escalated: GiveUpEvent[] = [];

  before(async () => {
    ({ WebSocket: WS } = await import('ws'));
  });

  async function start(): Promise<{ port: number; owner: AuthorizedDevice; logFile: string }> {
    workspace = await fsp.realpath(await fsp.mkdtemp(path.join(tmpdir(), 'vigyl-alerts-')));
    await fsp.writeFile(path.join(workspace, 'fail.js'), 'const value = null;' + NL + 'console.log(value.length);');
    const logFile = path.join(workspace, 'app.log');
    await fsp.writeFile(logFile, 'INFO start' + NL);
    const owner = await addDevice(workspace, 'owner phone');
    const provider: LlmProvider = {
      name: 'anthropic',
      model: 'test-model',
      async structured() {
        counts.parses++;
        return { parsed: answers.shift() ?? NO_FIX, stopReason: 'end_turn', totalTokens: 1 } as never;
      },
    };
    const supervisor = new Supervisor({ provider: 'anthropic', api_key: 'k' + randomBytes(16).toString('hex'), model: 'test-model' }, { provider });
    const escalator: Escalator = { escalate: async (event) => { escalated.push(event); return 'sent'; } };
    const billing = {
      init: async () => undefined,
      checkCommandAllowed: () => {
        counts.allowed++;
        return { allowed: true as const };
      },
      recordCommand: () => {
        counts.recorded++;
      },
      getUsageSummary: () => ({ plan: 'free' as const, used: 0, limit: 100, month: '2026-12', resetsInDays: 9 }),
      seatLimit: () => 5,
    };
    const config = {
      workspace_root: workspace,
      telegram: { bot_token: '', allowed_chat_ids: [1] },
      provider: 'anthropic',
      anthropic: { api_key: 'k' + randomBytes(16).toString('hex'), model: 'test-model' },
      billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
      mcp_servers: [],
      ws: { enabled: true, port: 0, host: '127.0.0.1' },
      relay: { enabled: false, url: '' },
      dashboard: { enabled: false, port: 8473, terminal: false },
      webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
      analyze: { paths: [], watch: { enabled: true, files: [{ path: logFile, name: 'api', level: 'error' }], max_alerts_per_minute: 3 } },
      escalation: { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } },
      slack: { enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [], team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '' },
      hitl: { require_for: ['production'], timeout_seconds: 300 },
      self_heal: { enabled: true, max_retries: 1, context_lines: 80 },
      // Memory above 0% always breaches; CPU and disk never do.
      monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 101, memory_percent: 0, disk_percent: 101, services: [] },
      daemon: { log_level: 'error', log_retention_days: 7 },
    } as unknown as VigylConfig;
    daemon = new VigylDaemon(config, { supervisor, billing, escalator, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    const original = daemon.handleCommand.bind(daemon);
    daemon.handleCommand = (async (...args: Parameters<VigylDaemon['handleCommand']>) => {
      counts.handled++;
      return original(...args);
    }) as VigylDaemon['handleCommand'];
    server = new VigylWebSocketServer(daemon, { port: 0, workspaceRoot: workspace, keepaliveMs: 60_000 });
    return { port: await server.start(), owner, logFile };
  }

  async function stop(): Promise<void> {
    await server?.stop();
    await daemon?.stop();
    server = undefined;
    daemon = undefined;
    if (workspace !== '') await fsp.rm(workspace, { recursive: true, force: true });
    workspace = '';
  }

  after(stop);

  function open(port: number, device: { deviceId: string; secret: string }, signWith = device.secret): Promise<{ socket: import('ws').WebSocket; frames: Frame[]; raws: string[]; closed: Promise<number> }> {
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('hex');
    const socket = new WS('ws://127.0.0.1:' + port, {
      headers: {
        [HEADER_DEVICE]: device.deviceId,
        [HEADER_TIMESTAMP]: timestamp,
        [HEADER_NONCE]: nonce,
        [HEADER_SIGNATURE]: sign(signWith, device.deviceId, timestamp, nonce),
      },
    });
    const frames: Frame[] = [];
    const raws: string[] = [];
    socket.on('message', (data) => {
      raws.push(String(data));
      frames.push(JSON.parse(String(data)) as Frame);
    });
    const closed = new Promise<number>((resolve) => socket.on('close', resolve));
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve({ socket, frames, raws, closed }));
      socket.once('error', reject);
    });
  }

  async function until(check: () => boolean, what: string): Promise<void> {
    const end = Date.now() + 8000;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting for ' + what);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  const alerts = (frames: Frame[]) => frames.filter((f) => f.type === 'alert');

  it('reaches an authenticated device with the exact frame shape, and never an unauthenticated socket', async () => {
    const { port, owner, logFile } = await start();
    const good = await open(port, owner);
    await until(() => good.frames.some((f) => f.type === 'hello'), 'hello');
    const hello = good.frames.find((f) => f.type === 'hello')!;
    assert.ok((hello.payload['features'] as string[]).includes('alerts'));
    const bad = await open(port, owner, 'b'.repeat(64));
    assert.equal(await bad.closed, 4001);

    const secret = runtimeSecret();
    await fsp.appendFile(logFile, 'ERROR api crashed token ' + secret + ' ' + ESC + '[31m' + NL);
    await (daemon as unknown as { logWatcher: { poll(): Promise<unknown> } }).logWatcher.poll();
    await until(() => alerts(good.frames).length === 1, 'the alert');

    const frame = alerts(good.frames)[0]!;
    assert.deepEqual(Object.keys(frame).sort(), ['id', 'payload', 'type']);
    assert.deepEqual(Object.keys(frame.payload).sort(), ['at', 'level', 'source', 'text', 'title']);
    assert.equal(frame.payload['source'], 'log');
    assert.equal(frame.payload['level'], 'error');
    assert.equal(frame.payload['title'], 'Log errors: api');
    assert.ok(String(frame.payload['text']).includes('ERROR api crashed'));
    const raw = good.raws.find((r) => r.includes('"alert"'))!;
    assert.equal(raw.includes(secret), false, 'the secret is redacted before sending');
    assert.equal(raw.includes(ESC), false);
    assert.equal(bad.frames.length, 0, 'an unauthenticated socket gets nothing');
    good.socket.close();
    await stop();
  });

  it('stops sending to a device revoked while it is still connected', async () => {
    const { port, owner, logFile } = await start();
    const client = await open(port, owner);
    await until(() => client.frames.some((f) => f.type === 'hello'), 'hello');
    // Revoked: gone from the device map, though its socket has not closed yet.
    (server as unknown as { devices: Map<string, unknown> }).devices.delete(owner.deviceId);
    await fsp.appendFile(logFile, 'ERROR api crashed after the revoke' + NL);
    await (daemon as unknown as { logWatcher: { poll(): Promise<unknown> } }).logWatcher.poll();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(alerts(client.frames).length, 0, 'a revoked device gets no alerts');
    client.socket.close();
    await stop();
  });

  it('sends an escalation and a health alert as frames', async () => {
    const { port, owner } = await start();
    const client = await open(port, owner);
    await until(() => client.frames.some((f) => f.type === 'hello'), 'hello');

    answers.push(parse('node fail.js'), NO_FIX);
    await daemon!.handleCommand('run the script', () => undefined, { owner: 7 });
    await until(() => alerts(client.frames).some((f) => f.payload['source'] === 'escalation'), 'the escalation alert');
    const escalation = alerts(client.frames).find((f) => f.payload['source'] === 'escalation')!;
    assert.equal(escalation.payload['level'], 'critical');
    assert.ok(String(escalation.payload['text']).includes('node fail.js'));
    assert.equal(escalated.length, 1);

    // No Telegram chat sent /monitor on: the app still hears it.
    await daemon!.runHealthCheck();
    await until(() => alerts(client.frames).some((f) => f.payload['source'] === 'health'), 'the health alert');
    const health = alerts(client.frames).find((f) => f.payload['source'] === 'health')!;
    assert.equal(health.payload['level'], 'warning');
    assert.equal(health.payload['title'], 'Memory high');
    // The cooldown applies to the app too: a second check sends nothing new.
    const before = alerts(client.frames).length;
    await daemon!.runHealthCheck();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alerts(client.frames).length, before);
    client.socket.close();
    await stop();
  });

  it('caps one device at 20 alerts a minute over the live server', async () => {
    const { port, owner } = await start();
    const client = await open(port, owner);
    await until(() => client.frames.some((f) => f.type === 'hello'), 'hello');
    for (let i = 0; i < 25; i++) daemon!.alerts.publish({ source: 'log', level: 'error', title: 'burst ' + i, text: 'x' });
    await until(() => alerts(client.frames).length >= 20, '20 alerts');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alerts(client.frames).length, 20);
    assert.equal(daemon!.alerts.recent().length, 25, 'the ring still has all of them');
    client.socket.close();
    await stop();
  });

  it('/alerts returns the ring, at most 50, outside the command runner, history and billing', async () => {
    const { port, owner } = await start();
    for (let i = 0; i < 60; i++) daemon!.alerts.publish({ source: 'health', level: 'info', title: 'n' + i, text: 'x' });
    const before = { ...counts, history: daemon!.recentCommands().length };
    const client = await open(port, owner);
    await until(() => client.frames.some((f) => f.type === 'hello'), 'hello');
    client.socket.send(JSON.stringify({ id: 'req-1', type: 'command', payload: { text: ' /Alerts ' } }));
    await until(() => client.frames.some((f) => f.id === 'req-1'), 'the reply');
    const replies = client.frames.filter((f) => f.id === 'req-1');
    assert.equal(replies.length, 1, 'one reply, no progress');
    const reply = replies[0]!;
    assert.equal(reply.type, 'success');
    const data = reply.payload['data'] as { status: string; alerts: Array<Record<string, unknown>> };
    assert.equal(data.status, 'alerts');
    assert.equal(data.alerts.length, 50);
    assert.equal(data.alerts[0]?.['title'], 'n59');
    assert.deepEqual(Object.keys(data.alerts[0]!).sort(), ['at', 'id', 'level', 'source', 'text', 'title']);
    assert.deepEqual({ ...counts, history: daemon!.recentCommands().length }, before);
    assert.equal(counts.handled, before.handled, 'never reached the command runner');
    client.socket.close();
    await stop();
  });
});

describe('a server whose daemon has no alerts', () => {
  it('says so to /alerts and advertises no feature', async () => {
    const { WebSocket } = await import('ws');
    const device: AuthorizedDevice = { deviceId: 'phone-xyz789', secret: 'c'.repeat(64) };
    const handled: string[] = [];
    const fake: WsDaemonLike = {
      async handleCommand(text) { handled.push(text); return { status: 'completed', description: 'Done' }; },
      async approve() { return { status: 'completed' }; },
      deny: () => false,
    };
    const server = new VigylWebSocketServer(fake, { port: 0, workspaceRoot: tmpdir(), devices: new Map([[device.deviceId, device]]), keepaliveMs: 60_000 });
    const port = await server.start();
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('hex');
    const socket = new WebSocket('ws://127.0.0.1:' + port, {
      headers: {
        [HEADER_DEVICE]: device.deviceId,
        [HEADER_TIMESTAMP]: timestamp,
        [HEADER_NONCE]: nonce,
        [HEADER_SIGNATURE]: sign(device.secret, device.deviceId, timestamp, nonce),
      },
    });
    const frames: Frame[] = [];
    socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
    await new Promise((resolve) => socket.once('open', resolve));
    socket.send(JSON.stringify({ id: 'r', type: 'command', payload: { text: '/alerts' } }));
    const end = Date.now() + 5000;
    while (!frames.some((f) => f.id === 'r') && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
    const hello = frames.find((f) => f.type === 'hello')!;
    // Part 2 added the phone's features; 'alerts' is still absent without a feed.
    assert.ok(!(hello.payload['features'] as string[]).includes('alerts'));
    assert.equal(frames.find((f) => f.id === 'r')?.type, 'error');
    assert.deepEqual(handled, []);
    socket.close();
    await server.stop();
  });
});
