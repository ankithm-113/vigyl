import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { AlertFeed, VigylWebSocketServer, addDevice } from '@vigylx/daemon';
import { WorkspaceStorage, type KeyValueStore } from './storage';
import { VIGYLWSClient, type WebSocketConstructor } from './wsClient';
import { createConnectionController } from './connectionController';
import { createWorkspaceStore } from '../stores/workspaceStore';
import { createCommandStore } from '../stores/commandStore';
import { createConnectionStore } from '../stores/connectionStore';
import { createAlertStore } from '../stores/alertStore';

const nodeRandom = (n: number) => new Uint8Array(randomBytes(n));
const TIMEOUT = 15_000;

class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { this.values.set(key, value); }
  async deleteItemAsync(key: string) { this.values.delete(key); }
}

async function waitFor(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setup(t: TestContext, feed: AlertFeed | undefined) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-alerts-app-'));
  const device = await addDevice(root);
  const handled: string[] = [];
  const daemon: ConstructorParameters<typeof VigylWebSocketServer>[0] = {
    async handleCommand(text: string) { handled.push(text); return { status: 'completed', description: 'Done' }; },
    async approve() { return { status: 'completed' }; },
    deny: () => false,
    ...(feed ? { alerts: feed } : {}),
  };
  const server = new VigylWebSocketServer(daemon, { workspaceRoot: root, port: 0 });
  const port = await server.start();
  const storage = new WorkspaceStorage(new MemoryStore());
  const s = {
    workspaces: createWorkspaceStore(storage),
    commands: createCommandStore(),
    connection: createConnectionStore(),
    alerts: createAlertStore(),
  };
  const controller = createConnectionController({
    ...s,
    createClient: (workspace, getCredentials) =>
      new VIGYLWSClient(workspace, { getCredentials, randomBytes: nodeRandom, WebSocketImpl: WebSocket as unknown as WebSocketConstructor }),
  });
  t.after(async () => {
    controller.dispose();
    await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  await s.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port, deviceId: device.deviceId }, device.secret);
  await s.workspaces.getState().load();
  return { s, handled };
}

test('on connect the app fetches /alerts, then live alerts land in the store and raise the banner', { timeout: TIMEOUT }, async (t) => {
  const feed = new AlertFeed();
  feed.publish({ source: 'health', level: 'critical', title: 'Service down: api', text: 'api is not answering' });
  feed.publish({ source: 'log', level: 'warning', title: 'Log warnings: web', text: 'WARN slow' });
  const { s, handled } = await setup(t, feed);

  await waitFor(() => s.alerts.getState().alerts.length === 2, 'the fetched alerts');
  assert.deepEqual(s.alerts.getState().alerts.map(a => a.title).sort(), ['Log warnings: web', 'Service down: api']);
  assert.equal(s.alerts.getState().banner, null, 'history does not raise the banner');
  assert.deepEqual(s.commands.getState().commands, [], '/alerts is not in the command log');
  assert.deepEqual(handled, []);

  feed.publish({ source: 'escalation', level: 'critical', title: 'Escalated to PagerDuty', text: 'gave up' });
  await waitFor(() => s.alerts.getState().alerts.length === 3, 'the live alert');
  assert.equal(s.alerts.getState().alerts[0]?.title, 'Escalated to PagerDuty');
  assert.equal(s.alerts.getState().banner?.title, 'Escalated to PagerDuty');
});

test('a server that does not advertise alerts is never sent /alerts', { timeout: TIMEOUT }, async (t) => {
  const { s, handled } = await setup(t, undefined);
  await waitFor(() => s.connection.getState().status === 'connected', 'connected');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(handled, []);
  assert.deepEqual(s.alerts.getState().alerts, []);
});
