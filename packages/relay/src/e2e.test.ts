import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  E2ESession,
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  RelayClient,
  VigylDaemon,
  VigylWebSocketServer,
  addDevice,
  billingCredentialSource,
  loadOrCreateRelayKey,
  parseE2EInit,
  sign,
  type AuthorizedDevice,
  type VigylConfig,
} from '@vigylx/daemon';
import { createServer as billingServer } from '@vigylx/billing-server';
import { loadConfig as billingConfig } from '@vigylx/billing-server/dist/config';
import { openDatabase } from '@vigylx/billing-server/dist/db';
import { deriveKey, hashKey } from '@vigylx/billing-server/dist/keys';
import { RelayServer } from './server';
import { closed, dial, drain, nextMessage, opened, signingKey, waitFor } from './test-helpers';

// The whole chain, nothing stubbed but the model: billing server issues the
// server credential for a real licence, the daemon (real VigylDaemon, real
// command runner, real approval store) dials out to the real relay, and a
// simulated phone joins through the relay with a client credential the daemon
// gave it, speaking the envelope protocol. The relay's every received byte is
// kept and searched for the command text.

type Event = { id: string; type: string; payload: { message?: string; approvalId?: string; data?: Record<string, unknown> } };

const marker = 'MARK' + randomBytes(8).toString('hex').toUpperCase();

function fakeSupervisor(script: Array<{ command: string; requiresApproval: boolean }>) {
  return {
    parseCommand: async () => {
      const next = script.shift();
      if (!next) throw new Error('no parse queued');
      return { action: 'run', target: 'shell', command: next.command, isDestructive: false, description: 'Run ' + next.command, requiresApproval: next.requiresApproval };
    },
    generatePatch: async () => undefined,
  };
}

/** A phone, as the app would be: handshake through the relay, then envelopes. */
class Phone {
  private session?: E2ESession;
  readonly events: Event[] = [];
  socket!: import('ws').WebSocket;

  constructor(private readonly device: AuthorizedDevice) {}

  async connect(url: string, credential: string): Promise<void> {
    this.socket = opened(await dial(url, { headers: { Authorization: 'Bearer ' + credential } }));
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('hex');
    const headers = {
      [HEADER_DEVICE]: this.device.deviceId,
      [HEADER_TIMESTAMP]: timestamp,
      [HEADER_NONCE]: nonce,
      [HEADER_SIGNATURE]: sign(this.device.secret, this.device.deviceId, timestamp, nonce),
    };
    const init = nextMessage(this.socket);
    this.socket.send(JSON.stringify({ type: 'auth', headers }));
    const serverNonce = parseE2EInit(await init);
    assert.ok(serverNonce, 'the daemon answered with its nonce');
    this.session = E2ESession.fromHandshake({
      secret: this.device.secret, deviceId: this.device.deviceId, timestamp, clientNonce: nonce, serverNonce,
    }, 'client');
    drain(this.socket, (data) => this.events.push(JSON.parse(this.session!.open(data)) as Event));
    await waitFor(() => this.events.some((e) => e.type === 'hello'), 'hello');
  }

  send(id: string, type: string, payload: Record<string, string>): void {
    this.socket.send(this.session!.seal(JSON.stringify({ id, type, payload })));
  }

  async reply(id: string, types = ['success', 'error', 'hitl_request']): Promise<Event> {
    await waitFor(() => this.events.some((e) => e.id === id && types.includes(e.type)), 'reply to ' + id, 20_000);
    return this.events.find((e) => e.id === id && types.includes(e.type))!;
  }
}

test('a command and an approval run end to end through the relay; the relay never sees them', { timeout: 60_000 }, async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-relay-e2e-')));
  const stateDir = path.join(root, '.vigyl');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Billing server with a paid licence.
  const env = {
    STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
    STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team', LICENSE_KEY_SECRET: 'a'.repeat(32),
    SMTP_HOST: 'smtp.example.test', SMTP_USER: 'test', SMTP_PASS: 'test', PUBLIC_URL: 'https://example.test/',
    RELAY_SIGNING_KEY: signingKey,
  };
  const config = billingConfig(env);
  const db = openDatabase(':memory:');
  const licenceKey = deriveKey(config.licenseKeySecret, 'sub_e2e');
  db.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until, active)
    VALUES (?, 'sub_e2e', 'e2e@example.test', 'pro', 1, ?, 1)`).run(hashKey(licenceKey), new Date(Date.now() + 86_400_000).toISOString());
  const billing = billingServer({ config, db, stripe: {} as never, mailer: { sendMail: async () => undefined }, clock: () => new Date() });
  billing.listen(0, '127.0.0.1');
  await once(billing, 'listening');
  t.after(async () => {
    billing.closeAllConnections();
    await new Promise<void>((resolve) => billing.close(() => resolve()));
    db.close();
  });
  const billingUrl = 'http://127.0.0.1:' + (billing.address() as { port: number }).port;

  // The relay, recording everything it receives.
  const received: Buffer[] = [];
  const relay = new RelayServer({ signingKey, host: '127.0.0.1', port: 0, log: () => undefined, inspect: (_from, data) => received.push(Buffer.from(data)) });
  const relayPort = await relay.listen();
  t.after(() => relay.close());

  // The daemon: real VigylDaemon with a scripted model, no LAN listener.
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'license.key'), licenceKey, { mode: 0o600 });
  const device = await addDevice(root, 'relay phone');
  const daemonConfig = {
    workspace_root: root,
    telegram: { bot_token: '', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'k' + randomBytes(16).toString('hex'), model: 'claude-haiku-4-5' },
    billing: { url: billingUrl, free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [],
    ws: { enabled: false, port: 0, host: '127.0.0.1' },
    relay: { enabled: true, url: 'ws://127.0.0.1:' + relayPort },
    dashboard: { enabled: false, port: 8473, terminal: false },
    hitl: { require_for: ['production'], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as unknown as VigylConfig;
  const supervisor = fakeSupervisor([
    { command: 'echo ' + marker + '-RAN', requiresApproval: false },
    { command: 'echo ' + marker + '-APPROVED', requiresApproval: true },
  ]);
  const daemon = new VigylDaemon(daemonConfig, {
    supervisor: supervisor as never,
    stateDir,
    billing: { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: () => undefined },
  });
  await daemon.start();
  t.after(() => daemon.stop());

  let client: RelayClient | undefined;
  const ws = new VigylWebSocketServer(daemon, {
    workspaceRoot: root, listen: false, keepaliveMs: 60_000,
    relay: { grantFor: (deviceId) => client?.grantFor(deviceId) },
  });
  await ws.start();
  t.after(() => ws.stop());
  const key = loadOrCreateRelayKey(stateDir);
  const serverId = 'srv_' + randomBytes(8).toString('hex');
  client = new RelayClient({
    url: 'ws://127.0.0.1:' + relayPort,
    stateDir,
    server: ws,
    key,
    credentials: billingCredentialSource({ billingUrl, stateDir, serverId, clientKey: key.publicKey }),
    minBackoffMs: 50,
    maxBackoffMs: 200,
  });
  t.after(() => client?.stop());
  client.start();
  await waitFor(() => client!.state.state === 'connected', 'daemon connected to the relay');

  // The phone gets its client credential from the daemon (the /relay command
  // over an authenticated connection); here taken straight from the source of it.
  const grant = client.grantFor(device.deviceId);
  assert.ok(grant);
  const phone = new Phone(device);
  await phone.connect('ws://127.0.0.1:' + relayPort + '/connect', grant.credential);

  // /relay through the relay itself hands back a fresh credential for this device.
  phone.send('g1', 'command', { text: '/relay' });
  const regrant = await phone.reply('g1');
  assert.equal(regrant.payload.data?.['status'], 'relay');
  assert.equal(regrant.payload.data?.['serverId'], grant.serverId);

  // 1. A command runs and its output comes back.
  phone.send('c1', 'command', { text: 'print the marker' });
  const ran = await phone.reply('c1');
  assert.equal(ran.type, 'success', JSON.stringify(ran));
  assert.ok(JSON.stringify(ran).includes(marker + '-RAN'), 'the phone decrypted the real output');

  // 2. One that needs approval: hitl_request, approve, it runs.
  phone.send('c2', 'command', { text: 'print it after approval' });
  const request = await phone.reply('c2');
  assert.equal(request.type, 'hitl_request');
  phone.send('a2', 'approve', { approvalId: String(request.payload.approvalId) });
  const approved = await phone.reply('a2');
  assert.equal(approved.type, 'success', JSON.stringify(approved));
  assert.ok(JSON.stringify(approved).includes(marker + '-APPROVED'));

  // The relay received plenty, and none of it is plaintext.
  const everything = Buffer.concat(received).toString('utf8');
  assert.ok(received.length >= 8, 'frames went through the relay');
  for (const needle of [marker, 'print the marker', 'approve', '"type":"command"', 'hitl_request', 'echo']) {
    assert.ok(!everything.includes(needle), 'relay saw ' + needle);
  }

  // A phone signing as a device the daemon does not know, holding this
  // device's relay credential, gets through the relay but not past the daemon.
  const stranger = { deviceId: 'stranger_' + randomBytes(4).toString('hex'), secret: randomBytes(32).toString('hex') };
  const socket = opened(await dial('ws://127.0.0.1:' + relayPort + '/connect', { headers: { Authorization: 'Bearer ' + grant.credential } }));
  const refused = closed(socket);
  const ts = String(Date.now());
  const n = randomBytes(16).toString('hex');
  socket.send(JSON.stringify({ type: 'auth', headers: {
    [HEADER_DEVICE]: stranger.deviceId, [HEADER_TIMESTAMP]: ts, [HEADER_NONCE]: n,
    [HEADER_SIGNATURE]: sign(stranger.secret, stranger.deviceId, ts, n),
  } }));
  assert.equal((await refused).code, 4001);
});
