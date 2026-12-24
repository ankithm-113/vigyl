import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';

import { DISCORD_APPROVE_PREFIX, DISCORD_DENY_PREFIX, DiscordChannel, discordOwnerKey } from './discord';
import { ChannelRegistry } from './registry';
import { FakeChannelDaemon, approvalResult, recordingFetch, waitFor, type RecordedRequest } from '../../tests/channel-fakes';

// Fake credentials are built at run time and look nothing like real ones.
const BOT_TOKEN = ['test', 'bot', 'credential', String(process.pid)].join('-');
const APP_ID = '1' + '0'.repeat(17);
const OWNER_ID = '2' + '0'.repeat(17);
const STRANGER_ID = '3' + '0'.repeat(17);
const CHANNEL_ID = '4' + '0'.repeat(17);
const API = 'https://discord.test/api/v10';

interface Sent {
  op: number;
  d: Record<string, unknown> | number | null;
}

/** A Gateway on 127.0.0.1 speaking enough of the protocol to test the client. */
class FakeGateway {
  readonly server: WebSocketServer;
  readonly received: Sent[] = [];
  connections = 0;
  ackHeartbeats = true;
  heartbeatInterval = 40;
  private seq = 0;
  private socket: WebSocket | undefined;

  constructor() {
    this.server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    this.server.on('connection', (socket) => {
      this.connections += 1;
      this.socket = socket;
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: this.heartbeatInterval } }));
      socket.on('message', (raw) => {
        const payload = JSON.parse(String(raw)) as Sent;
        this.received.push(payload);
        if (payload.op === 1 && this.ackHeartbeats) socket.send(JSON.stringify({ op: 11 }));
        if (payload.op === 2) this.dispatch('READY', { session_id: 'session-1', resume_gateway_url: this.url, user: { id: APP_ID } });
        if (payload.op === 6) this.dispatch('RESUMED', {});
      });
    });
  }

  get url(): string {
    const address = this.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    return 'ws://127.0.0.1:' + port + '/?v=10&encoding=json';
  }

  ops(op: number): Sent[] {
    return this.received.filter((p) => p.op === op);
  }

  dispatch(t: string, d: unknown): void {
    this.seq += 1;
    this.socket?.send(JSON.stringify({ op: 0, s: this.seq, t, d }));
  }

  send(payload: unknown): void {
    this.socket?.send(JSON.stringify(payload));
  }

  close(code: number): void {
    this.socket?.close(code);
  }

  async stop(): Promise<void> {
    for (const client of this.server.clients) client.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function command(userId: string, request: string, sub = 'run'): Record<string, unknown> {
  return {
    id: randomUUID(),
    application_id: APP_ID,
    type: 2,
    token: 'itoken-' + randomUUID(),
    channel_id: CHANNEL_ID,
    member: { user: { id: userId } },
    data: { name: 'vigyl', options: [{ type: 1, name: sub, options: sub === 'run' ? [{ name: 'request', type: 3, value: request }] : [] }] },
  };
}

function button(userId: string, customId: string): Record<string, unknown> {
  return {
    id: randomUUID(),
    application_id: APP_ID,
    type: 3,
    token: 'itoken-' + randomUUID(),
    channel_id: CHANNEL_ID,
    member: { user: { id: userId } },
    data: { custom_id: customId, component_type: 2 },
  };
}

function callbacks(requests: RecordedRequest[]): Array<{ type: number; data?: Record<string, unknown> }> {
  return requests
    .filter((r) => r.url.endsWith('/callback'))
    .map((r) => r.body as { type: number; data?: Record<string, unknown> });
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

async function setup(options: { chatDestructiveApproval?: boolean } = {}) {
  const gateway = new FakeGateway();
  await new Promise<void>((resolve) => gateway.server.once('listening', () => resolve()));
  const daemon = new FakeChannelDaemon();
  const registry = new ChannelRegistry(daemon, options);
  const rest = recordingFetch();
  const channel = new DiscordChannel(
    { botToken: BOT_TOKEN, applicationId: APP_ID, guildId: '', allowedUserIds: [OWNER_ID], allowedChannelIds: [] },
    registry.decider,
    { gatewayUrl: gateway.url, apiBase: API, fetch: rest.fetch, backoff: { initialMs: 10, maxMs: 50 }, random: () => 0 },
  );
  await registry.register(channel);
  await registry.startAll();
  cleanup.push(async () => {
    await registry.stopAll();
    await gateway.stop();
  });
  return { gateway, daemon, registry, rest, channel };
}

describe('Discord Gateway', () => {
  it('registers /vigyl, identifies with no intents, and heartbeats with the last sequence', async () => {
    const { gateway, rest, channel } = await setup();
    const put = rest.requests.find((r) => r.method === 'PUT');
    assert.equal(put?.url, API + '/applications/' + APP_ID + '/commands');
    assert.equal(put?.headers['Authorization'], 'Bot ' + BOT_TOKEN);
    const identify = gateway.ops(2)[0]?.d as Record<string, unknown>;
    assert.equal(identify['intents'], 0);
    assert.equal(identify['token'], BOT_TOKEN);
    await waitFor(() => gateway.ops(1).length >= 2, 3_000, 'two heartbeats');
    assert.equal(gateway.ops(1).at(-1)?.d, 1, 'the heartbeat carries the READY sequence');
    assert.equal(channel.connected, true);
  });

  it('resumes after a dropped connection, with the session id and sequence', async () => {
    const { gateway, channel } = await setup();
    gateway.close(4000);
    await waitFor(() => gateway.ops(6).length === 1, 3_000, 'a resume');
    const resume = gateway.ops(6)[0]?.d as Record<string, unknown>;
    assert.equal(resume['session_id'], 'session-1');
    assert.equal(resume['seq'], 1);
    assert.equal(gateway.ops(2).length, 1, 'no second identify');
    assert.equal(channel.stats.reconnects, 1);
  });

  it('identifies again after a non-resumable invalid session', async () => {
    const { gateway } = await setup();
    gateway.send({ op: 9, d: false });
    await waitFor(() => gateway.ops(2).length === 2, 3_000, 'a second identify');
    assert.equal(gateway.ops(6).length, 0);
  });

  it('reconnects and resumes when heartbeats stop being acknowledged', async () => {
    const { gateway } = await setup();
    gateway.ackHeartbeats = false;
    await waitFor(() => gateway.ops(6).length >= 1, 3_000, 'a resume after a zombie connection');
    assert.ok(gateway.connections >= 2);
  });

  it('gives up on a fatal close code during start', async () => {
    const gateway = new FakeGateway();
    await new Promise<void>((resolve) => gateway.server.once('listening', () => resolve()));
    gateway.server.on('connection', (socket) => socket.close(4004));
    const channel = new DiscordChannel(
      { botToken: BOT_TOKEN, applicationId: APP_ID, guildId: '', allowedUserIds: [OWNER_ID], allowedChannelIds: [] },
      new ChannelRegistry(new FakeChannelDaemon()).decider,
      { gatewayUrl: gateway.url, apiBase: API, fetch: recordingFetch().fetch, backoff: { initialMs: 10, maxMs: 50 } },
    );
    await assert.rejects(() => channel.start(), new RegExp('4004'));
    await channel.stop();
    await gateway.stop();
  });
});

describe('Discord interactions', () => {
  it('refuses a stranger with an ephemeral reply and runs nothing', async () => {
    const { gateway, daemon, rest, channel } = await setup();
    gateway.dispatch('INTERACTION_CREATE', command(STRANGER_ID, 'rm -rf /'));
    await waitFor(() => callbacks(rest.requests).length === 1, 3_000, 'a refusal');
    await channel.whenIdle();
    const reply = callbacks(rest.requests)[0];
    assert.equal(reply?.type, 4);
    assert.equal(reply?.data?.['flags'], 64);
    assert.equal(daemon.calls.length, 0);
  });

  it('runs an allow-listed request as discord:<id> and edits the deferred reply', async () => {
    const { gateway, daemon, rest, registry, channel } = await setup();
    gateway.dispatch('INTERACTION_CREATE', command(OWNER_ID, 'check disk usage'));
    await waitFor(() => daemon.of('handle').length === 1, 3_000, 'the command');
    await channel.whenIdle();
    await registry.whenIdle();
    assert.equal(callbacks(rest.requests)[0]?.type, 5);
    assert.deepEqual(daemon.of('handle')[0], { kind: 'handle', text: 'check disk usage', owner: discordOwnerKey(OWNER_ID) });
    const edit = rest.requests.find((r) => r.method === 'PATCH');
    assert.match(edit?.url ?? '', new RegExp('/webhooks/' + APP_ID + '/itoken-.+/messages/@original$'));
    assert.match(String((edit?.body as Record<string, unknown>)['content']), new RegExp('^Done'));
    assert.deepEqual((edit?.body as Record<string, unknown>)['allowed_mentions'], { parse: [] });
  });

  async function promptFor(isDestructive: boolean, chatDestructiveApproval = false) {
    const ctx = await setup({ chatDestructiveApproval });
    const approval = approvalResult(isDestructive ? { isDestructive: true, command: 'rm -rf build' } : {});
    ctx.daemon.queue.push(approval);
    ctx.gateway.dispatch('INTERACTION_CREATE', command(OWNER_ID, 'do it'));
    await waitFor(() => ctx.rest.requests.some((r) => r.method === 'PATCH'), 3_000, 'the approval prompt');
    const prompt = ctx.rest.requests.find((r) => r.method === 'PATCH')?.body as { components: Array<{ components: Array<{ custom_id: string }> }> };
    const ids = prompt.components[0]?.components.map((c) => c.custom_id) ?? [];
    return { ...ctx, approval, ids };
  }

  it('approves a write request from the button, as discord:<id>', async () => {
    const { gateway, daemon, rest, channel, approval, ids } = await promptFor(false);
    assert.deepEqual(ids, [DISCORD_APPROVE_PREFIX + approval.approvalId, DISCORD_DENY_PREFIX + approval.approvalId]);
    gateway.dispatch('INTERACTION_CREATE', button(OWNER_ID, DISCORD_APPROVE_PREFIX + approval.approvalId));
    await waitFor(() => daemon.of('approve').length === 1, 3_000, 'daemon.approve');
    await channel.whenIdle();
    assert.deepEqual(daemon.of('approve')[0], { kind: 'approve', approvalId: approval.approvalId, owner: 'discord:' + OWNER_ID });
    assert.ok(callbacks(rest.requests).some((c) => c.type === 7), 'the buttons are removed first');
    const followUp = rest.requests.filter((r) => r.method === 'POST' && new RegExp('/webhooks/' + APP_ID + '/').test(r.url));
    assert.match(String((followUp.at(-1)?.body as Record<string, unknown>)['content']), new RegExp('^Done'));
  });

  it('refuses a destructive approval in chat and leaves it pending', async () => {
    const { gateway, daemon, rest, channel, approval, ids } = await promptFor(true);
    assert.deepEqual(ids, [DISCORD_DENY_PREFIX + approval.approvalId], 'no Approve button is drawn');
    // A forged press of the Approve id is refused all the same.
    gateway.dispatch('INTERACTION_CREATE', button(OWNER_ID, DISCORD_APPROVE_PREFIX + approval.approvalId));
    await waitFor(() => callbacks(rest.requests).length === 2, 3_000, 'the refusal');
    await channel.whenIdle();
    const refusal = callbacks(rest.requests)[1];
    assert.equal(refusal?.data?.['flags'], 64);
    assert.match(String(refusal?.data?.['content']), new RegExp('approve it in the Vigyl app'));
    assert.equal(daemon.of('approve').length, 0);
    assert.equal(daemon.approvalRisk(approval.approvalId), 'destructive');

    gateway.dispatch('INTERACTION_CREATE', button(OWNER_ID, DISCORD_DENY_PREFIX + approval.approvalId));
    await waitFor(() => daemon.of('deny').length === 1, 3_000, 'daemon.deny');
    assert.equal(daemon.of('deny')[0]?.owner, 'discord:' + OWNER_ID);
  });

  it('approves a destructive request when chat_destructive_approval is on', async () => {
    const { gateway, daemon, approval, ids } = await promptFor(true, true);
    assert.equal(ids.length, 2);
    gateway.dispatch('INTERACTION_CREATE', button(OWNER_ID, DISCORD_APPROVE_PREFIX + approval.approvalId));
    await waitFor(() => daemon.of('approve').length === 1, 3_000, 'daemon.approve');
  });

  it('lets nobody but the requester press the buttons', async () => {
    const { gateway, daemon, rest, channel, approval } = await promptFor(false);
    // Allow-listed or not, a stranger is refused before the daemon is asked.
    gateway.dispatch('INTERACTION_CREATE', button(STRANGER_ID, DISCORD_APPROVE_PREFIX + approval.approvalId));
    await waitFor(() => callbacks(rest.requests).length === 2, 3_000, 'the refusal');
    await channel.whenIdle();
    assert.equal(daemon.of('approve').length, 0);
  });
});
