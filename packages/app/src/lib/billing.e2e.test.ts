import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { VigylWebSocketServer, addDevice } from '@vigylx/daemon';
import { WorkspaceStorage, type KeyValueStore } from './storage';
import { VIGYLWSClient, type WebSocketConstructor } from './wsClient';
import { createConnectionController } from './connectionController';
import { createWorkspaceStore } from '../stores/workspaceStore';
import { createCommandStore } from '../stores/commandStore';
import { createConnectionStore } from '../stores/connectionStore';
import { createPaywallStore, paywallVisible } from '../stores/paywallStore';

// Month 4 Days 19-21, end to end: the app's client, controller and paywall
// store against the real daemon WebSocket server. The daemon core is a stub
// that refuses as BillingManager does, including a hostile one whose links
// would open javascript: in the browser.

const nodeRandom = (n: number) => new Uint8Array(randomBytes(n));
const TIMEOUT = 20_000;
const TEXT = 'Free tier limit reached (100 commands this month).';

class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { this.values.set(key, value); }
  async deleteItemAsync(key: string) { this.values.delete(key); }
}

async function waitFor(check: () => boolean, what: string, ms = 8_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function refusingDaemon(t: TestContext, upgradeUrl = 'https://vigyl.example/pricing') {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-billing-e2e-'));
  const device = await addDevice(root);
  const status = { plan: 'free' as const, used: 100, limit: 100, upgradeUrl, checkoutUrl: 'https://billing.example/checkout' };
  const server = new VigylWebSocketServer({
    async handleCommand() { return { status: 'limit_reached', message: TEXT, billing: status }; },
    async approve() { return { status: 'error', message: 'unused' }; },
    deny() { return false; },
    billingStatus: () => status,
  } as never, { workspaceRoot: root, port: 0 });
  const port = await server.start();
  t.after(async () => {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  return { device, port, status };
}

function phone(t: TestContext) {
  const storage = new WorkspaceStorage(new MemoryStore());
  const s = { workspaces: createWorkspaceStore(storage), commands: createCommandStore(), connection: createConnectionStore(), paywall: createPaywallStore() };
  const controller = createConnectionController({
    ...s,
    createClient: (workspace, getCredentials) =>
      new VIGYLWSClient(workspace, { getCredentials, randomBytes: nodeRandom, WebSocketImpl: WebSocket as unknown as WebSocketConstructor }),
  });
  t.after(() => controller.dispose());
  return { ...s, controller };
}

test('a refused command opens the paywall for that server and keeps the readable error', { timeout: TIMEOUT }, async (t) => {
  const daemon = await refusingDaemon(t);
  const p = phone(t);
  await p.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.device.deviceId }, daemon.device.secret);
  await p.workspaces.getState().load();
  await waitFor(() => p.connection.getState().status === 'connected', 'connected');

  const id = p.controller.send('npm test');
  await waitFor(() => p.commands.getState().commands.find((e) => e.id === id)?.status === 'error', 'the error');
  assert.equal(p.commands.getState().commands.find((e) => e.id === id)?.message, TEXT);

  const wall = p.paywall.getState();
  assert.equal(paywallVisible(wall), true);
  assert.equal(wall.workspaceId, 'office');
  assert.deepEqual(wall.status, { message: TEXT, ...daemon.status });

  // Soft: dismissed until the next refusal, which shows it again.
  p.paywall.getState().dismiss();
  assert.equal(paywallVisible(p.paywall.getState()), false);
  const again = p.controller.send('npm test');
  await waitFor(() => p.commands.getState().commands.find((e) => e.id === again)?.status === 'error', 'second error');
  assert.equal(paywallVisible(p.paywall.getState()), true);

  // /billing gives the same status on demand.
  assert.deepEqual(await p.controller.billing.billing(), daemon.status);
});

test('switching to another server clears the paywall', { timeout: TIMEOUT }, async (t) => {
  const first = await refusingDaemon(t);
  const second = await refusingDaemon(t);
  const p = phone(t);
  await p.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: first.port, deviceId: first.device.deviceId }, first.device.secret);
  await p.workspaces.getState().addWorkspace({ id: 'home', name: 'Home', host: '127.0.0.1', port: second.port, deviceId: second.device.deviceId }, second.device.secret);
  await p.workspaces.getState().load();
  p.workspaces.getState().setActive('office');
  await waitFor(() => p.connection.getState().status === 'connected' && p.connection.getState().workspaceId === 'office', 'office connected');
  const id = p.controller.send('npm test');
  await waitFor(() => p.commands.getState().commands.find((e) => e.id === id)?.status === 'error', 'the error');
  assert.equal(p.paywall.getState().workspaceId, 'office');

  p.workspaces.getState().setActive('home');
  assert.equal(p.paywall.getState().status, null, 'cleared the moment the server changes');
  await waitFor(() => p.connection.getState().workspaceId === 'home' && p.connection.getState().status === 'connected', 'home connected');
  assert.equal(p.paywall.getState().status, null);
});

test('a server offering a javascript: link never reaches the paywall', { timeout: TIMEOUT }, async (t) => {
  const daemon = await refusingDaemon(t, 'javascript:alert(document.cookie)');
  const p = phone(t);
  await p.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.device.deviceId }, daemon.device.secret);
  await p.workspaces.getState().load();
  await waitFor(() => p.connection.getState().status === 'connected', 'connected');
  const id = p.controller.send('npm test');
  await waitFor(() => p.commands.getState().commands.find((e) => e.id === id)?.status === 'error', 'the error');
  // The readable error still arrives; the structured event was dropped.
  assert.equal(p.paywall.getState().status, null);
  await assert.rejects(p.controller.billing.billing());
});
