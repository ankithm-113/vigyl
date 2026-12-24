import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { VigylWebSocketServer, addDevice, sign } from './ws-server';
import type { BillingStatus } from './daemon';

// Month 4 Days 19-21, live: a real server on a real port. A command refused by
// the free tier must reach the app as a structured billing_limit (for the
// paywall) AND as the readable error it always was (Telegram, older apps).

type Frame = { id: string; type: string; payload: Record<string, unknown> };

const STATUS: BillingStatus = {
  plan: 'free', used: 100, limit: 100,
  upgradeUrl: 'https://vigyl.example/pricing',
  checkoutUrl: 'https://billing.example/checkout',
};
const TEXT = 'Free tier limit reached (100 commands this month).';

let workspace: string;
let server: VigylWebSocketServer | undefined;
const reached: string[] = [];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-billing-'));
  reached.length = 0;
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

function daemon(withStatus: boolean) {
  return {
    async handleCommand(text: string) {
      reached.push(text);
      if (text === 'blocked') return { status: 'limit_reached', message: TEXT, billing: STATUS };
      if (text === 'blocked, old daemon') return { status: 'limit_reached', message: TEXT };
      return { status: 'completed', description: 'ran ' + text };
    },
    async approve() { return { status: 'error', message: 'unused' }; },
    deny() { return false; },
    ...(withStatus ? { billingStatus: () => STATUS } : {}),
  };
}

async function start(withStatus = true): Promise<{ port: number; device: { deviceId: string; secret: string } }> {
  const device = await addDevice(workspace);
  server = new VigylWebSocketServer(daemon(withStatus) as never, { workspaceRoot: workspace, port: 0 });
  return { port: await server.start(), device };
}

async function frames(port: number, device: { deviceId: string; secret: string }, text: string): Promise<Frame[]> {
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
  const got: Frame[] = [];
  socket.on('message', (data) => got.push(JSON.parse(String(data)) as Frame));
  await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
  const id = 'req-' + randomBytes(4).toString('hex');
  socket.send(JSON.stringify({ id, type: 'command', payload: { text } }));
  const terminal = (f: Frame) => f.id === id && (f.type === 'success' || f.type === 'error');
  const end = Date.now() + 5000;
  while (!got.some(terminal)) {
    if (Date.now() > end) throw new Error('no reply to ' + text);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  socket.close();
  return got.filter((f) => f.id === id);
}

describe('live: billing limit over the WebSocket server', () => {
  it('a refused command sends billing_limit, then the readable error, under the same id', async () => {
    const { port, device } = await start();
    const got = await frames(port, device, 'blocked');
    assert.deepEqual(got.map((f) => f.type), ['billing_limit', 'error']);
    assert.deepEqual(got[0]?.payload, { message: TEXT, ...STATUS });
    assert.equal(got[1]?.payload['message'], TEXT);
    assert.equal((got[1]?.payload['data'] as { status: string }).status, 'limit_reached');
  });

  it('without structured status (an older daemon core) only the readable error goes out', async () => {
    const { port, device } = await start();
    const got = await frames(port, device, 'blocked, old daemon');
    assert.deepEqual(got.map((f) => f.type), ['error']);
  });

  it('an allowed command sends no billing_limit', async () => {
    const { port, device } = await start();
    assert.deepEqual((await frames(port, device, 'npm test')).map((f) => f.type), ['success']);
  });

  it('/billing answers with the status, outside the command runner', async () => {
    const { port, device } = await start();
    const got = await frames(port, device, '/billing');
    assert.equal(got[0]?.type, 'success');
    assert.deepEqual(got[0]?.payload['data'], { status: 'billing', ...STATUS });
    assert.deepEqual(reached, []);
  });

  it('/billing carries the MSP client branding as an optional field (Month 16)', async () => {
    const branding = { display_name: 'Acme Ops', accent_color: '#ff6600' };
    const device = await addDevice(workspace);
    server = new VigylWebSocketServer({ ...daemon(true), billingStatus: () => ({ ...STATUS, plan: 'team', branding }) } as never,
      { workspaceRoot: workspace, port: 0 });
    const got = await frames(await server.start(), device, '/billing');
    assert.deepEqual(got[0]?.payload['data'], { status: 'billing', ...STATUS, plan: 'team', branding });
    assert.deepEqual(reached, []);
  });

  it('/billing is refused when the daemon offers no status', async () => {
    const { port, device } = await start(false);
    const got = await frames(port, device, '/billing');
    assert.equal(got[0]?.type, 'error');
    assert.deepEqual(reached, []);
  });
});
