/**
 * Part 2 (features 67-72) against the real daemon WebSocket server: the
 * low_bandwidth hint and /logs, the offline queue sent in order on reconnect
 * (with an approval in the middle answered through the normal path), the
 * incident list, and the approval notification's server and reasons.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { VigylWebSocketServer, addDevice, formatIncidentLine, formatTimeline } from '@vigylx/daemon';
import { WorkspaceStorage, type KeyValueStore } from './storage';
import { VIGYLWSClient, type WebSocketConstructor } from './wsClient';
import { createConnectionController } from './connectionController';
import { createOfflineQueue, type FlushDeps } from './offlineQueue';
import { waitForCommandEnd } from './queueDispatch';
import type { NotifyEvent } from './notifyEvents';
import { createWorkspaceStore } from '../stores/workspaceStore';
import { createCommandStore } from '../stores/commandStore';
import { createConnectionStore } from '../stores/connectionStore';

const nodeRandom = (n: number) => new Uint8Array(randomBytes(n));
const TIMEOUT = 20_000;
const NL = String.fromCharCode(10);
const LONG = Array.from({ length: 300 }, (_, i) => 'build step ' + (i + 1)).join(NL) + NL;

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

type IncidentArg = Parameters<typeof formatIncidentLine>[0];

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-mobile-app-'));
  const device = await addDevice(root);
  const handled: string[] = [];
  const approved: string[] = [];
  const incident = {
    id: 'inc-20261224-3fa2c1', title: 'Checkout returns 502', severity: 'SEV1', status: 'investigating',
    startedAt: '2026-12-24T10:05:00.000Z', service: 'checkout', owner: 'phone', events: [],
  } as unknown as IncidentArg;
  const daemon: ConstructorParameters<typeof VigylWebSocketServer>[0] = {
    async handleCommand(text: string) {
      handled.push(text);
      if (text === '/incident list') {
        return { status: 'tool_result', tool: 'incident', description: 'Incidents', text: formatIncidentLine(incident), isError: false };
      }
      if (text.startsWith('/incident timeline ')) {
        const entries = [{ id: 'e1', at: '2026-12-24T10:05:00.000Z', source: 'incident', kind: 'opened', text: 'Opened SEV1' }];
        return { status: 'tool_result', tool: 'incident', description: 'Timeline', text: formatTimeline(entries as Parameters<typeof formatTimeline>[0]), isError: false };
      }
      if (text === 'clean up the build folder') {
        return {
          status: 'approval_required', approvalId: 'approval-' + handled.length, command: 'rm -rf build',
          description: 'Delete the build folder.', reasons: ['matches rule: rm -rf'], expiresAt: Date.now() + 60_000,
        };
      }
      return { status: 'completed', description: 'Finished ' + text, output: LONG };
    },
    async approve(id: string) {
      approved.push(id);
      return { status: 'completed', description: 'Build folder removed.' };
    },
    deny: () => true,
  };
  const server = new VigylWebSocketServer(daemon, { workspaceRoot: root, port: 0 });
  const port = await server.start();
  const storage = new WorkspaceStorage(new MemoryStore());
  const notified: NotifyEvent[] = [];
  const s = { workspaces: createWorkspaceStore(storage), commands: createCommandStore(), connection: createConnectionStore() };
  const controller = createConnectionController({
    ...s,
    notify: (event) => { notified.push(event); },
    createClient: (workspace, getCredentials) =>
      new VIGYLWSClient(workspace, { getCredentials, randomBytes: nodeRandom, WebSocketImpl: WebSocket as unknown as WebSocketConstructor }),
  });
  t.after(async () => {
    controller.dispose();
    await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  const connect = async () => {
    await s.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port, deviceId: device.deviceId }, device.secret);
    await s.workspaces.getState().load();
    await waitFor(() => s.connection.getState().status === 'connected' && controller.features().length > 0, 'connected');
  };
  return { s, controller, handled, approved, notified, connect };
}

test('low bandwidth: a summarized result, then the full log on request; off, the whole output', { timeout: TIMEOUT }, async (t) => {
  const { s, controller, connect } = await setup(t);
  await connect();
  assert.ok(controller.features().includes('low_bandwidth'));

  const small = controller.send('build it', { lowBandwidth: true });
  await waitFor(() => s.commands.getState().commands.find(c => c.id === small)?.status === 'success', 'the summarized result');
  let entry = s.commands.getState().commands.find(c => c.id === small)!;
  assert.deepEqual(entry.summarized, { totalLines: 300, omittedLines: 290 });
  assert.equal(entry.output.length, 11);
  assert.equal(entry.output[0], 'build step 1');
  assert.equal(entry.output[10], 'build step 300');

  assert.equal(await controller.fullLogs(small), true);
  entry = s.commands.getState().commands.find(c => c.id === small)!;
  assert.equal(entry.summarized, undefined);
  assert.equal(entry.output.length, 300);
  assert.deepEqual(entry.fullLog, { truncated: false });

  const full = controller.send('build it');
  await waitFor(() => s.commands.getState().commands.find(c => c.id === full)?.status === 'success', 'the full result');
  entry = s.commands.getState().commands.find(c => c.id === full)!;
  assert.equal(entry.summarized, undefined);
  assert.equal(entry.output.length, 300);
  assert.equal(await controller.fullLogs('not-a-summarized-id'), false);
});

test('the offline queue sends in order on reconnect; the approval in the middle is answered through the normal path', { timeout: TIMEOUT }, async (t) => {
  const { s, controller, handled, approved, connect } = await setup(t);
  let n = 0;
  const queue = createOfflineQueue({ makeId: () => 'q' + ++n });
  // Typed while offline.
  for (const text of ['run the tests', 'clean up the build folder', 'show disk usage']) assert.ok(queue.enqueue('office', text).ok);
  assert.equal(queue.enqueue('office', 'approve').ok, false);

  await connect();
  const deps: FlushDeps = {
    connected: () => s.connection.getState().connected,
    confirmStale: async () => true,
    dispatch: async (item) => {
      let id: string;
      try {
        id = controller.send(item.text);
      } catch {
        return 'not_sent';
      }
      return waitForCommandEnd(s.commands, id, { serverNow: () => s.connection.getState().serverNow() });
    },
  };
  const flushing = queue.flush('office', deps);
  await waitFor(() => s.commands.getState().commands.some(c => c.status === 'awaiting_approval'), 'the approval');
  // A FRESH approval, created by the daemon after the queued command was sent.
  const waiting = s.commands.getState().commands.find(c => c.status === 'awaiting_approval')!;
  assert.equal(waiting.approval?.command, 'rm -rf build');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(handled, ['run the tests', 'clean up the build folder'], 'the rest waits for the decision');
  assert.deepEqual(approved, []);

  // The user approves in the app (after the biometric prompt, in HITLModal).
  controller.approve(waiting.id, waiting.approval!.approvalId);
  assert.deepEqual(await flushing, { sent: 3, stopped: 'empty' });
  assert.deepEqual(handled, ['run the tests', 'clean up the build folder', 'show disk usage']);
  assert.equal(approved.length, 1);
});

test('incidents and their timeline are read for incident mode; the approval notification names the server and reasons', { timeout: TIMEOUT }, async (t) => {
  const { s, controller, notified, connect } = await setup(t);
  await connect();
  const list = await controller.incidents();
  assert.deepEqual(list, [{
    id: 'inc-20261224-3fa2c1', severity: 'SEV1', status: 'investigating', startedAt: '2026-12-24 10:05', service: 'checkout', title: 'Checkout returns 502',
  }]);
  const timeline = await controller.incidentTimeline('inc-20261224-3fa2c1');
  assert.deepEqual(timeline, [{ at: '2026-12-24 10:05:00', source: 'incident', kind: 'opened', text: 'Opened SEV1' }]);
  assert.equal(await controller.incidentTimeline('../x'), null);
  // Panel requests: not in the command log.
  assert.deepEqual(s.commands.getState().commands, []);

  controller.send('clean up the build folder');
  await waitFor(() => notified.some(e => e.kind === 'approval'), 'the approval notification');
  const event = notified.find(e => e.kind === 'approval');
  assert.equal(event?.kind === 'approval' && event.server, 'Office');
  assert.deepEqual(event?.kind === 'approval' && event.reasons, ['matches rule: rm -rf']);
  assert.equal(event?.kind === 'approval' && event.command, 'rm -rf build');
});
