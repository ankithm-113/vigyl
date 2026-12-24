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
import { ACTION_APPROVE, ACTION_DENY, approvalData, createActionRouter } from './notificationActions';
import { createWorkspaceStore } from '../stores/workspaceStore';
import { createCommandStore } from '../stores/commandStore';
import { createConnectionStore } from '../stores/connectionStore';
import { createAlertStore } from '../stores/alertStore';

// Month 14 (Wear OS): a notification's Deny goes through the app's own deny
// path, over the device's authenticated connection, to a real daemon. Approve
// from a notification never reaches the daemon at all.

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

async function setup(t: TestContext, options: { wrongSecret?: boolean; feed?: AlertFeed } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-m14-actions-'));
  const device = await addDevice(root);
  const denied: string[] = [];
  const approved: string[] = [];
  const handled: string[] = [];
  const server = new VigylWebSocketServer({
    async handleCommand(text: string) {
      handled.push(text);
      if (text === 'clean up the build folder') {
        return {
          status: 'approval_required',
          approvalId: 'approval-' + Math.random().toString(16).slice(2),
          command: 'rm -rf build',
          description: 'Delete the build folder.',
          reasons: ['matches rule: rm -rf'],
          expiresAt: Date.now() + 5 * 60_000,
        };
      }
      return { status: 'completed', description: 'Done' };
    },
    async approve(id: string) { approved.push(id); return { status: 'completed' }; },
    deny(id: string) { denied.push(id); return true; },
    ...(options.feed ? { alerts: options.feed } : {}),
  }, { workspaceRoot: root, port: 0 });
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
  const secret = options.wrongSecret ? 'not-the-secret' : device.secret;
  await s.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port, deviceId: device.deviceId }, secret);
  await s.workspaces.getState().load();

  const focused: string[] = [];
  const router = createActionRouter({
    findApproval: (approvalId) => {
      const entry = s.commands.getState().commands.find(e =>
        e.status === 'awaiting_approval' && e.approval?.approvalId === approvalId && e.approval.decision === undefined);
      return entry ? { entryId: entry.id } : null;
    },
    connected: () => s.connection.getState().connected,
    deny: (entryId, approvalId) => {
      try {
        controller.deny(entryId, approvalId);
        return true;
      } catch {
        return false;
      }
    },
    focusApproval: (approvalId, confirm) => { focused.push(approvalId + (confirm ? ' confirm' : '')); },
    refresh: () => { controller.refreshAlerts(); },
  });
  return { s, controller, router, denied, approved, handled, focused };
}

const tap = (action: string, approvalId: string, id = 'n-' + action) =>
  ({ actionIdentifier: action, notification: { date: 1, request: { identifier: id, content: { data: approvalData(approvalId) } } } });

test('Deny from the notification denies on the daemon through the authenticated connection', { timeout: TIMEOUT }, async (t) => {
  const { s, controller, router, denied, approved } = await setup(t);
  await waitFor(() => s.connection.getState().status === 'connected', 'connected');
  const id = controller.send('clean up the build folder');
  await waitFor(() => s.commands.getState().commands.find(e => e.id === id)?.status === 'awaiting_approval', 'approval');
  const approvalId = s.commands.getState().commands.find(e => e.id === id)!.approval!.approvalId;

  assert.equal(router.handle(tap(ACTION_DENY, approvalId)), 'denied');
  await waitFor(() => s.commands.getState().commands.find(e => e.id === id)?.status === 'denied', 'denied');
  await waitFor(() => denied.length === 1, 'the daemon deny');
  assert.deepEqual(denied, [approvalId]);
  assert.deepEqual(approved, []);
});

test('Approve from the notification sends nothing to the daemon', { timeout: TIMEOUT }, async (t) => {
  const { s, controller, router, denied, approved, focused } = await setup(t);
  await waitFor(() => s.connection.getState().status === 'connected', 'connected');
  const id = controller.send('clean up the build folder');
  await waitFor(() => s.commands.getState().commands.find(e => e.id === id)?.status === 'awaiting_approval', 'approval');
  const approvalId = s.commands.getState().commands.find(e => e.id === id)!.approval!.approvalId;

  assert.equal(router.handle(tap(ACTION_APPROVE, approvalId)), 'opened_for_confirmation');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(focused, [approvalId + ' confirm']);
  assert.deepEqual(approved, []);
  assert.deepEqual(denied, []);
  assert.equal(s.commands.getState().commands.find(e => e.id === id)?.status, 'awaiting_approval');
});

test('a device the daemon refuses cannot deny from a notification', { timeout: TIMEOUT }, async (t) => {
  const { s, router, denied } = await setup(t, { wrongSecret: true });
  await waitFor(() => s.connection.getState().status === 'unauthorized', 'unauthorized');
  assert.equal(router.handle(tap(ACTION_DENY, 'approval-from-elsewhere')), 'deny_queued');
  assert.equal(router.retry(), 0);
  assert.deepEqual(denied, []);
});

test('refresh status asks a server with alerts for them again, read-only', { timeout: TIMEOUT }, async (t) => {
  const feed = new AlertFeed();
  feed.publish({ source: 'health', level: 'critical', title: 'Service down: api', text: 'api is not answering' });
  const { s, controller, handled } = await setup(t, { feed });
  await waitFor(() => s.alerts.getState().alerts.length === 1, 'the fetched alerts');
  // Forget what the phone had, as after a long sleep; refresh brings it back.
  s.alerts.getState().setWorkspace(null);
  s.alerts.getState().setWorkspace('office');
  assert.equal(controller.refreshAlerts(), true);
  await waitFor(() => s.alerts.getState().alerts.length === 1, 'the refreshed alerts');
  assert.deepEqual(handled, [], '/alerts never reaches the command handler');
  assert.deepEqual(s.commands.getState().commands, []);
  controller.dispose();
  assert.equal(controller.refreshAlerts(), false);
});

test('refresh is refused by a server that does not offer alerts', { timeout: TIMEOUT }, async (t) => {
  const { s, controller } = await setup(t);
  await waitFor(() => s.connection.getState().status === 'connected', 'connected');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(controller.refreshAlerts(), false);
});
