/**
 * On-call over a live WebSocket with a real daemon: /oncall for members and
 * admins, and approvals routed to the device on call (and nobody else).
 */
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  VigylWebSocketServer,
  addDevice,
  listDevices,
  sign,
  type AuthorizedDevice,
} from './ws-server';
import { VigylDaemon } from './daemon';
import { TeamManager } from './team';
import { OnCallStore } from './oncall';
import { Supervisor } from './supervisor';
import type { LlmProvider } from './llm';
import type { VigylConfig } from './config';

type Frame = { id: string; type: string; payload: Record<string, unknown> & { message?: string; data?: Record<string, unknown> } };

const HOUR = 60 * 60 * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();

let workspace: string;
let stateDir: string;
let daemon: VigylDaemon;
let server: VigylWebSocketServer;
let team: TeamManager;
let schedule: OnCallStore;
let port: number;
let alice: AuthorizedDevice; // requester, member
let bob: AuthorizedDevice; // on call, member
let carol: AuthorizedDevice; // third device, admin
let dave: AuthorizedDevice;
const sockets: Array<import('ws').WebSocket> = [];

const PARSE = {
  action: 'deploy',
  target: 'production',
  command: 'node ok.js production',
  isDestructive: true,
  description: 'Deploy to production.',
  requiresApproval: true,
};

function supervisor(): Supervisor {
  const provider: LlmProvider = {
    name: 'anthropic',
    model: 'test-model',
    async structured() {
      return { parsed: { ...PARSE }, stopReason: 'end_turn', totalTokens: 1 } as never;
    },
  };
  return new Supervisor({ provider: 'anthropic', api_key: 'sk-ant-test', model: 'test-model' }, { provider });
}

function config(): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '1:x', allowed_chat_ids: [1] },
    provider: 'anthropic',
    anthropic: { api_key: 'sk-ant-test', model: 'test-model' },
    mcp_servers: [],
    ws: { enabled: true, port: 0, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: false, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    escalation: { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } },
    metrics: { datadog: { enabled: true, cache_seconds: 60, queries: [{ name: 'CPU', query: 'avg:system.cpu.user{*}', unit: '%', lower_is_worse: false }] } },
    saml: { enabled: false, idp: {}, allowed_email_domains: [], admin_emails: [], required: false, session_hours: 8 },
    slack: {
      enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [],
      team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '',
    },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    hitl: { require_for: ['production'], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 1, context_lines: 80 },
    monitor: {
      enabled: false, interval_seconds: 300, cooldown_seconds: 3600,
      cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [],
      anomaly: { enabled: false, window_samples: 100, min_samples: 20, warn_sigma: 3, critical_sigma: 4, consecutive: 2, cooldown_minutes: 30 },
    },
    audit: { retention_days: 365 },
    incidents: { default_severity: 'SEV3', timeline_lead_minutes: 30, memory: { embeddings: false }, status_updates: { slack_webhook_url: '', webhook_url: '', next_update_minutes: 30 } },
    status_page: { title: 'Service status', history_days: 90, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  } as VigylConfig;
}

/** Make named devices, sync them (all admins), then demote the members. */
function setRoles(roles: Record<string, 'admin' | 'member'>): void {
  const file = path.join(stateDir, 'team.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as { members: Array<{ deviceId: string; role: string }> };
  for (const member of state.members) member.role = roles[member.deviceId] ?? member.role;
  fs.writeFileSync(file, JSON.stringify(state));
}

beforeEach(async () => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-oncall-ws-')));
  stateDir = path.join(workspace, '.vigyl');
  fs.writeFileSync(path.join(workspace, 'ok.js'), 'console.log("deployed");');
  alice = await addDevice(workspace, 'Alice');
  bob = await addDevice(workspace, 'Bob');
  carol = await addDevice(workspace, 'Carol');
  team = new TeamManager({ stateDir, seatLimit: () => 10 });
  team.sync(listDevices(workspace));
  setRoles({ [alice.deviceId]: 'member', [bob.deviceId]: 'member' });
  // Paired after the team sync: an authorised device that is not a team member.
  dave = await addDevice(workspace, 'Dave');
  schedule = new OnCallStore({ stateDir, team });
  daemon = new VigylDaemon(config(), { supervisor: supervisor(), stateDir });
  await daemon.start();
  server = new VigylWebSocketServer(daemon, { port: 0, workspaceRoot: workspace, team, onCall: schedule, keepaliveMs: 60_000 });
  port = await server.start();
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await server.stop();
  await daemon.stop();
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function open(device: AuthorizedDevice): Promise<{ socket: import('ws').WebSocket; frames: Frame[] }> {
  const { WebSocket } = await import('ws');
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
  sockets.push(socket);
  const frames: Frame[] = [];
  socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  await waitFor(frames, (f) => f.type === 'hello');
  return { socket, frames };
}

async function waitFor(frames: Frame[], match: (frame: Frame) => boolean, ms = 5000): Promise<Frame> {
  const end = Date.now() + ms;
  for (;;) {
    const found = frames.find(match);
    if (found) return found;
    if (Date.now() > end) throw new Error('timed out; saw ' + JSON.stringify(frames.map((f) => f.type)));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function send(conn: { socket: import('ws').WebSocket; frames: Frame[] }, type: string, payload: Record<string, unknown>, until: string[] = ['success', 'error', 'hitl_request']): Promise<Frame> {
  const id = 'm-' + randomBytes(4).toString('hex');
  conn.socket.send(JSON.stringify({ id, type, payload }));
  return waitFor(conn.frames, (f) => f.id === id && until.includes(f.type));
}

const quiet = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150));

function putBobOnCall(): void {
  const result = schedule.add(bob.deviceId, iso(Date.now() - HOUR), iso(Date.now() + HOUR), 'owner');
  assert.equal(result.ok, true);
}

describe('/oncall over the WebSocket', () => {
  it('a member reads the schedule without the member list; an admin gets it', async () => {
    putBobOnCall();
    const member = await send(await open(alice), 'command', { text: '/oncall' });
    assert.equal(member.type, 'success');
    assert.equal(member.payload.data?.['status'], 'oncall');
    assert.equal(member.payload.data?.['isAdmin'], false);
    assert.deepEqual(member.payload.data?.['members'], []);
    const current = member.payload.data?.['current'] as Record<string, unknown>;
    assert.equal(current['name'], 'Bob');
    assert.equal(current['you'], false);

    const admin = await send(await open(carol), 'command', { text: '/oncall' });
    assert.equal(admin.payload.data?.['isAdmin'], true);
    assert.equal((admin.payload.data?.['members'] as unknown[]).length, 3);
  });

  it('refuses add and remove from a member, allows them from an admin', async () => {
    const start = iso(Date.now() + 2 * HOUR);
    const end = iso(Date.now() + 3 * HOUR);
    const a = await open(alice);
    const refused = await send(a, 'command', { text: `/oncall add ${bob.deviceId} ${start} ${end}` });
    assert.equal(refused.type, 'error');
    assert.deepEqual(refused.payload.data, { status: 'refused' });
    assert.equal(schedule.shifts().length, 0);

    const c = await send(await open(carol), 'command', { text: `/oncall add ${bob.deviceId} ${start} ${end}` });
    assert.equal(c.type, 'success');
    const upcoming = c.payload.data?.['upcoming'] as Array<Record<string, unknown>>;
    assert.equal(upcoming.length, 1);
    const shiftId = String(upcoming[0]?.['id']);
    assert.equal(schedule.shifts()[0]?.createdBy, carol.deviceId);

    const memberRemove = await send(a, 'command', { text: `/oncall remove ${shiftId}` });
    assert.equal(memberRemove.type, 'error');
    assert.equal(schedule.shifts().length, 1);
    const adminRemove = await send(await open(carol), 'command', { text: `/oncall remove ${shiftId}` });
    assert.equal(adminRemove.type, 'success');
    assert.equal(schedule.shifts().length, 0);
  });

  it('reports a rule refusal from an admin as refused', async () => {
    const c = await open(carol);
    const past = await send(c, 'command', { text: `/oncall add ${bob.deviceId} ${iso(Date.now() - 2 * HOUR)} ${iso(Date.now() - HOUR)}` });
    assert.equal(past.type, 'error');
    assert.deepEqual(past.payload.data, { status: 'refused' });
    const usage = await send(c, 'command', { text: '/oncall frobnicate' });
    assert.equal(usage.type, 'error');
  });

  it('never reaches the command runner or its history', async () => {
    await send(await open(alice), 'command', { text: '/oncall' });
    assert.equal(daemon.commandHistory(alice.deviceId).length, 0);
  });
});

describe('approvals routed to the device on call', () => {
  it('the on-call device gets the frame and can approve; a third device cannot; the requester is then too late', async () => {
    putBobOnCall();
    const a = await open(alice);
    const b = await open(bob);
    const c = await open(carol);

    const request = await send(a, 'command', { text: 'deploy to production' });
    assert.equal(request.type, 'hitl_request');
    assert.equal(request.payload['onCall'], undefined);
    assert.equal(request.payload['requestedBy'], undefined);
    const approvalId = String(request.payload['approvalId']);

    const forwarded = await waitFor(b.frames, (f) => f.type === 'hitl_request');
    assert.equal(forwarded.payload['approvalId'], approvalId);
    assert.equal(forwarded.payload['onCall'], true);
    assert.equal(forwarded.payload['requestedBy'], 'Alice');
    assert.equal(forwarded.payload['command'], 'node ok.js production');
    assert.equal(forwarded.id, request.id);
    await quiet();
    assert.equal(c.frames.some((f) => f.type === 'hitl_request'), false, 'never broadcast');

    const stolen = await send(c, 'approve', { approvalId });
    assert.equal(stolen.type, 'error');
    assert.match(String(stolen.payload.message), /belongs to someone else/);

    const approved = await send(b, 'approve', { approvalId }, ['success', 'error']);
    assert.equal(approved.type, 'success');
    assert.equal((approved.payload.data as Record<string, unknown>)['status'], 'completed');

    const late = await send(a, 'approve', { approvalId });
    assert.equal(late.type, 'error');
    assert.match(String(late.payload.message), /no longer valid/);
  });

  it('the requester can still approve, and then the on-call device cannot', async () => {
    putBobOnCall();
    const a = await open(alice);
    const b = await open(bob);
    const request = await send(a, 'command', { text: 'deploy to production' });
    const approvalId = String(request.payload['approvalId']);
    const approved = await send(a, 'approve', { approvalId });
    assert.equal(approved.type, 'success');
    const late = await send(b, 'approve', { approvalId });
    assert.equal(late.type, 'error');
  });

  it('the on-call device can deny it', async () => {
    putBobOnCall();
    const a = await open(alice);
    const b = await open(bob);
    const request = await send(a, 'command', { text: 'deploy to production' });
    const approvalId = String(request.payload['approvalId']);
    const denied = await send(b, 'deny', { approvalId });
    assert.equal(denied.type, 'success');
    const late = await send(a, 'approve', { approvalId });
    assert.equal(late.type, 'error');
  });

  it('a device removed from the team after the request cannot claim it', async () => {
    putBobOnCall();
    const a = await open(alice);
    const b = await open(bob);
    const request = await send(a, 'command', { text: 'deploy to production' });
    const approvalId = String(request.payload['approvalId']);
    await waitFor(b.frames, (f) => f.type === 'hitl_request');
    team.removeMember(bob.deviceId);
    const refused = await send(b, 'approve', { approvalId });
    assert.equal(refused.type, 'error');
    assert.match(String(refused.payload.message), /belongs to someone else/);
    assert.equal(schedule.current(), undefined, 'the removed member lost the shift too');
    const approved = await send(a, 'approve', { approvalId });
    assert.equal(approved.type, 'success');
  });

  it('a paired device that is not on the team keeps its approvals to itself', async () => {
    putBobOnCall();
    assert.equal(team.isMember(dave.deviceId), false);
    const d = await open(dave);
    const b = await open(bob);
    const request = await send(d, 'command', { text: 'deploy to production' });
    assert.equal(request.type, 'hitl_request');
    const approvalId = String(request.payload['approvalId']);
    await quiet();
    assert.equal(b.frames.some((f) => f.type === 'hitl_request'), false, 'not forwarded to the device on call');
    const refused = await send(b, 'approve', { approvalId });
    assert.equal(refused.type, 'error');
    assert.match(String(refused.payload.message), /belongs to someone else/);
    const approved = await send(d, 'approve', { approvalId });
    assert.equal(approved.type, 'success');
  });

  it('with nobody on call, behaves exactly as before', async () => {
    const a = await open(alice);
    const b = await open(bob);
    const request = await send(a, 'command', { text: 'deploy to production' });
    assert.equal(request.type, 'hitl_request');
    const approvalId = String(request.payload['approvalId']);
    await quiet();
    assert.equal(b.frames.some((f) => f.type === 'hitl_request'), false);
    const refused = await send(b, 'approve', { approvalId });
    assert.equal(refused.type, 'error');
    const approved = await send(a, 'approve', { approvalId });
    assert.equal(approved.type, 'success');
  });

  it('the on-call device asking for itself gets one plain frame', async () => {
    putBobOnCall();
    const b = await open(bob);
    const request = await send(b, 'command', { text: 'deploy to production' });
    assert.equal(request.type, 'hitl_request');
    assert.equal(request.payload['onCall'], undefined);
    await quiet();
    assert.equal(b.frames.filter((f) => f.type === 'hitl_request').length, 1);
  });
});
