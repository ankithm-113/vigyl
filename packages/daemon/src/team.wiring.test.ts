import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { TeamManager } from './team';
import { REDEEM_PATH, VigylWebSocketServer, addDevice, listDevices, sign } from './ws-server';

// Month 4 Days 15-16, live: a real server on a real port, the real TeamManager,
// real HMAC credentials. The guide's invite could only be used over an
// authenticated connection a new teammate can never open, and never created a
// device; these tests prove the whole path a teammate takes.

type Frame = { id: string; type: string; payload: { message?: string; data?: Record<string, unknown> } };

let workspace: string;
let server: VigylWebSocketServer | undefined;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-team-'));
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

// The invite path never reaches the daemon; a command would.
const fakeDaemon = {
  handleCommand: async () => ({ status: 'completed', command: 'x', description: 'x', attempts: 1, exitCode: 0, output: '', patches: [] }),
  approve: async () => ({ status: 'error', message: 'unused' }),
  deny: async () => ({ status: 'error', message: 'unused' }),
  agentState: undefined,
};

async function startTeamServer(seats: number): Promise<{ port: number; team: TeamManager; owner: { deviceId: string; secret: string } }> {
  const owner = await addDevice(workspace, 'owner phone');
  const team = new TeamManager({ stateDir: path.join(workspace, '.vigyl'), seatLimit: () => seats });
  team.sync(listDevices(workspace).map((d) => d.deviceId));
  server = new VigylWebSocketServer(fakeDaemon as never, { workspaceRoot: workspace, port: 0, team });
  const port = await server.start();
  return { port, team, owner };
}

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

async function command(port: number, device: { deviceId: string; secret: string }, text: string): Promise<Frame> {
  const { socket, frames } = await connect(port, device);
  const id = 'req-' + randomBytes(4).toString('hex');
  socket.send(JSON.stringify({ id, type: 'command', payload: { text } }));
  const end = Date.now() + 5000;
  while (!frames.some((f) => f.id === id)) {
    if (Date.now() > end) throw new Error('no reply to ' + text);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  socket.close();
  return frames.find((f) => f.id === id)!;
}

function redeem(port: number, body: unknown, method = 'POST'): Promise<Response> {
  return fetch('http://127.0.0.1:' + port + REDEEM_PATH, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

describe('live: team invites over the WebSocket server', () => {
  it('an admin invites, a teammate redeems for real credentials, connects, and the token is spent', async () => {
    const { port, team, owner } = await startTeamServer(5);
    assert.equal(team.isAdmin(owner.deviceId), true, 'the bootstrapped primary device is an admin');

    const invite = await command(port, owner, '/invite');
    assert.equal(invite.type, 'success');
    const token = invite.payload.data?.['token'];
    assert.equal(typeof token, 'string');

    const response = await redeem(port, { token, name: 'Asha laptop' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const creds = await response.json() as { deviceId: string; secret: string };
    assert.match(creds.deviceId, /^[0-9a-f]{24}$/);
    assert.match(creds.secret, /^[0-9a-f]{64}$/);

    // The new device connects with HMAC credentials straight away (no restart),
    // as a member, not an admin.
    const { socket } = await connect(port, creds);
    socket.close();
    assert.equal(team.isMember(creds.deviceId), true);
    assert.equal(team.isAdmin(creds.deviceId), false);

    // Single use.
    const again = await redeem(port, { token, name: 'Someone else' });
    assert.equal(again.status, 400);

    // Neither the token nor the secret is on disk in team.json.
    const teamFile = fs.readFileSync(path.join(workspace, '.vigyl', 'team.json'), 'utf8');
    assert.ok(!teamFile.includes(String(token)));
    assert.ok(!teamFile.includes(creds.secret));
  });

  it('a member cannot invite, and the seat limit refuses an invite when full', async () => {
    const { port, owner } = await startTeamServer(2);
    const invite = await command(port, owner, '/invite');
    const response = await redeem(port, { token: invite.payload.data?.['token'], name: 'Member' });
    const member = await response.json() as { deviceId: string; secret: string };

    const refused = await command(port, member, '/invite');
    assert.equal(refused.type, 'error');
    assert.equal(refused.payload.data?.['status'], 'refused');

    // Two seats: the owner and the member. The admin's next invite is over the limit.
    const full = await command(port, owner, '/invite');
    assert.equal(full.type, 'error');
    assert.match(String(full.payload.message), /seat/i);
  });

  it('refuses a wrong token, limits attempts per address, and serves nothing else', async () => {
    const { port } = await startTeamServer(5);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await redeem(port, { token: 'vgi_' + 'x'.repeat(43), name: 'Guess' })).status);
    }
    assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429]);

    assert.equal((await redeem(port, null, 'GET')).status, 405);
    const other = await fetch('http://127.0.0.1:' + port + '/anything');
    assert.equal(other.status, 426);
  });

  it('rejects malformed and oversized bodies without creating a device', async () => {
    const { port } = await startTeamServer(5);
    const before = listDevices(workspace).length;
    assert.equal((await redeem(port, 'not json')).status, 400);
    assert.equal((await redeem(port, { token: 1, name: 2 })).status, 400);
    const big = await redeem(port, { token: 'vgi_x', name: 'y'.repeat(5000) }).catch(() => undefined);
    assert.ok(big === undefined || big.status === 400 || big.status === 500);
    assert.equal(listDevices(workspace).length, before);
  });

  it('is off when no TeamManager is configured', async () => {
    await addDevice(workspace, 'owner');
    server = new VigylWebSocketServer(fakeDaemon as never, { workspaceRoot: workspace, port: 0 });
    const port = await server.start();
    assert.equal((await redeem(port, { token: 'vgi_x', name: 'y' })).status, 404);
  });
});
