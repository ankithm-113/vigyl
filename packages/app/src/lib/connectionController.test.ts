import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'eventemitter3';
import { WebSocket } from 'ws';
import { AgentStateTracker, VigylWebSocketServer, addDevice, type WsServerOptions } from '@vigylx/daemon';
import { WorkspaceStorage, type KeyValueStore, type Workspace } from './storage';
import { VIGYLWSClient, type SentRequest, type TerminalEvent, type WebSocketConstructor } from './wsClient';
import { CONNECTION_LOST, TEAM_TIMEOUT_MS, createConnectionController, type ClientLike } from './connectionController';
import { OnCallRequestError } from './oncallProtocol';
import { ServerInfoRequestError } from './serverInfo';
import { sampleServer } from './serverInfo.fixture';
import type { NotifyEvent } from './notifyEvents';
import { createNotifier, type NotificationApi } from './notifications';
import { createWorkspaceStore } from '../stores/workspaceStore';
import { createCommandStore } from '../stores/commandStore';
import { createConnectionStore } from '../stores/connectionStore';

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

function stores() {
  const storage = new WorkspaceStorage(new MemoryStore());
  return {
    storage,
    workspaces: createWorkspaceStore(storage),
    commands: createCommandStore(),
    connection: createConnectionStore(),
  };
}

// ---------------------------------------------------------------------------
// The whole Week 1 loop, against the real daemon WebSocket server
// ---------------------------------------------------------------------------

async function realDaemon(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-controller-test-'));
  const device = await addDevice(root);
  const options: WsServerOptions = { workspaceRoot: root, port: 0 };
  const denied: string[] = [];
  const server = new VigylWebSocketServer(
    {
      async handleCommand(text, progress) {
        progress('Working on ' + text);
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
        if (text === 'wait for ever') return new Promise(() => undefined);
        progress('Still working');
        return { status: 'completed', description: 'Finished ' + text };
      },
      async approve(_id, progress) {
        progress('Running rm -rf build');
        return { status: 'completed', description: 'Build folder removed.' };
      },
      deny(id) {
        denied.push(id);
        return true;
      },
    },
    options,
  );
  let running = false;
  t.after(async () => {
    if (running) await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  const port = await server.start();
  running = true;
  options.port = port;
  return {
    device,
    port,
    denied,
    restart: async () => {
      await server.stop();
      running = false;
      await server.start();
      running = true;
    },
  };
}

function controllerFor(t: TestContext, s: ReturnType<typeof stores>) {
  const controller = createConnectionController({
    workspaces: s.workspaces,
    commands: s.commands,
    connection: s.connection,
    createClient: (workspace, getCredentials) =>
      new VIGYLWSClient(workspace, {
        getCredentials,
        randomBytes: nodeRandom,
        WebSocketImpl: WebSocket as unknown as WebSocketConstructor,
      }),
  });
  t.after(() => controller.dispose());
  return controller;
}

test('the Week 1 loop: add a server, connect, run, approve, deny', { timeout: TIMEOUT }, async (t) => {
  const daemon = await realDaemon(t);
  const s = stores();
  const controller = controllerFor(t, s);

  // Add the server with its secret, as the SERVERS tab will, then reload.
  const workspace: Workspace = { id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.device.deviceId };
  await s.workspaces.getState().addWorkspace(workspace, daemon.device.secret);
  await s.workspaces.getState().load();
  assert.equal(JSON.stringify(s.workspaces.getState()).includes(daemon.device.secret), false);

  await waitFor(() => s.connection.getState().status === 'connected', 'connected');
  assert.ok(Math.abs(s.connection.getState().serverNow() - Date.now()) < 5_000, 'clock offset from the daemon hello');

  // A plain command: progress then the result, on its own entry.
  const id = controller.send('npm test');
  await waitFor(() => s.commands.getState().commands.find((e) => e.id === id)?.status === 'success', 'success');
  const done = s.commands.getState().commands.find((e) => e.id === id)!;
  assert.deepEqual(done.output, ['Working on npm test', 'Still working']);
  assert.equal(done.message, 'Finished npm test');

  // A command that needs approval: the daemon's exact command reaches the entry.
  const risky = controller.send('clean up the build folder');
  await waitFor(() => s.commands.getState().commands.find((e) => e.id === risky)?.status === 'awaiting_approval', 'approval');
  const waiting = s.commands.getState().commands.find((e) => e.id === risky)!;
  assert.equal(waiting.approval?.command, 'rm -rf build');
  assert.ok((waiting.approval?.expiresAt ?? 0) > Date.now());

  // Approve: the approved run's progress and result land on the ORIGINAL entry.
  controller.approve(risky, waiting.approval!.approvalId);
  assert.equal(s.commands.getState().commands.find((e) => e.id === risky)?.approval?.decision, 'approved');
  await waitFor(() => s.commands.getState().commands.find((e) => e.id === risky)?.status === 'success', 'approved run');
  const approved = s.commands.getState().commands.find((e) => e.id === risky)!;
  assert.ok(approved.output.includes('Running rm -rf build'));
  assert.equal(approved.message, 'Build folder removed.');

  // Deny: ends as denied, never as a success.
  const second = controller.send('clean up the build folder');
  await waitFor(() => s.commands.getState().commands.find((e) => e.id === second)?.status === 'awaiting_approval', 'second approval');
  const secondApproval = s.commands.getState().commands.find((e) => e.id === second)!.approval!;
  controller.deny(second, secondApproval.approvalId);
  await waitFor(() => s.commands.getState().commands.find((e) => e.id === second)?.message === 'Denied.', 'denied reply');
  assert.equal(s.commands.getState().commands.find((e) => e.id === second)?.status, 'denied');
  assert.deepEqual(daemon.denied, [secondApproval.approvalId]);
});

test('a daemon restart closes unanswered commands but keeps approvals waiting', { timeout: TIMEOUT }, async (t) => {
  const daemon = await realDaemon(t);
  const s = stores();
  const controller = controllerFor(t, s);
  await s.workspaces.getState().addWorkspace(
    { id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.device.deviceId },
    daemon.device.secret,
  );
  await waitFor(() => s.connection.getState().status === 'connected', 'connected');

  const risky = controller.send('clean up the build folder');
  await waitFor(() => s.commands.getState().commands.find((e) => e.id === risky)?.status === 'awaiting_approval', 'approval');
  const hanging = controller.send('wait for ever');
  await waitFor(() => s.commands.getState().commands.find((e) => e.id === hanging)?.status === 'streaming', 'streaming');

  await daemon.restart();
  // Wait for the drop itself; 'connected' is still true until the client notices.
  await waitFor(() => s.connection.getState().status === 'reconnecting', 'reconnecting');
  await waitFor(() => s.connection.getState().status === 'connected', 'reconnected', 10_000);

  const after = s.commands.getState().commands;
  assert.equal(after.find((e) => e.id === hanging)?.status, 'error');
  assert.equal(after.find((e) => e.id === hanging)?.message, CONNECTION_LOST);
  assert.deepEqual(after.find((e) => e.id === hanging)?.output, ['Working on wait for ever']);
  assert.equal(after.find((e) => e.id === risky)?.status, 'awaiting_approval');
});

test('a wrong secret ends unauthorized and does not retry', { timeout: TIMEOUT }, async (t) => {
  const daemon = await realDaemon(t);
  const s = stores();
  let clients = 0;
  const controller = createConnectionController({
    workspaces: s.workspaces,
    commands: s.commands,
    connection: s.connection,
    createClient: (workspace, getCredentials) => {
      clients++;
      return new VIGYLWSClient(workspace, { getCredentials, randomBytes: nodeRandom, WebSocketImpl: WebSocket as unknown as WebSocketConstructor });
    },
  });
  t.after(() => controller.dispose());
  await s.workspaces.getState().addWorkspace(
    { id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.device.deviceId },
    'not-the-secret',
  );
  await waitFor(() => s.connection.getState().status === 'unauthorized', 'unauthorized');
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(s.connection.getState().status, 'unauthorized');
  assert.equal(clients, 1);
  assert.throws(() => controller.send('npm test'), /Not connected/);
});

// ---------------------------------------------------------------------------
// Lifecycle rules, with a fake client
// ---------------------------------------------------------------------------

class FakeClient extends EventEmitter {
  disconnected = false;
  sent: { type: string; id: string; arg: string }[] = [];
  private seq = 0;
  constructor(readonly workspace: Workspace) { super(); }
  connect() { return Promise.resolve(); }
  disconnect() { this.disconnected = true; }
  readonly replies = new Map<string, (event: TerminalEvent) => void>();
  private request(type: string, arg: string, beforeSend?: (id: string) => void): SentRequest {
    const id = this.workspace.id + '-' + type + '-' + ++this.seq;
    beforeSend?.(id);
    this.sent.push({ type, id, arg });
    const result = new Promise<TerminalEvent>((resolve) => this.replies.set(id, resolve));
    return { id, result };
  }
  command(text: string, beforeSend?: (id: string) => void) { return this.request('command', text, beforeSend); }
  approve(approvalId: string, beforeSend?: (id: string) => void) { return this.request('approve', approvalId, beforeSend); }
  deny(approvalId: string, beforeSend?: (id: string) => void) { return this.request('deny', approvalId, beforeSend); }
}

function fakeSetup() {
  const s = stores();
  const clients: FakeClient[] = [];
  const controller = createConnectionController({
    workspaces: s.workspaces,
    commands: s.commands,
    connection: s.connection,
    createClient: (workspace) => {
      const client = new FakeClient(workspace);
      clients.push(client);
      return client as unknown as ClientLike;
    },
  });
  return { ...s, clients, controller };
}

const office: Workspace = { id: 'office', name: 'Office', host: 'office.local', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'office.local' };
const home: Workspace = { id: 'home', name: 'Home', host: 'home.local', port: 8472, deviceId: 'device-2', plaintextConfirmedHost: 'home.local' };

test('switching workspace detaches the old client, so its late events land nowhere', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const first = f.clients[0]!;
  first.emit('connected');
  const id = f.controller.send('npm test');

  await f.workspaces.getState().addWorkspace(home, 's2');
  assert.equal(f.workspaces.getState().activeId, 'home');
  assert.equal(first.disconnected, true);
  assert.equal(f.clients.length, 2);

  first.emit('progress', { id, type: 'progress', payload: { message: 'late' } });
  first.emit('connected');
  assert.equal(f.connection.getState().status, 'connecting');
  assert.deepEqual(f.commands.getState().commands, []);
});

test("changing the active server's host makes a new client and closes unanswered commands", async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  f.clients[0]!.emit('connected');
  const id = f.controller.send('npm test');
  f.clients[0]!.emit('progress', { id, type: 'progress', payload: { message: 'half way' } });

  await f.workspaces.getState().addWorkspace({ ...office, host: 'office-new.local', plaintextConfirmedHost: 'office-new.local' }, 's1');
  assert.equal(f.clients.length, 2);
  assert.equal(f.clients[0]!.disconnected, true);
  const entry = f.commands.getState().commands.find((e) => e.id === id)!;
  assert.equal(entry.status, 'error');
  assert.deepEqual(entry.output, ['half way']);
});

test('the request id is registered before the frame is sent', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const client = f.clients[0]!;
  client.emit('connected');
  const original = client.command.bind(client);
  let seenAtSend = false;
  client.command = (text: string, beforeSend?: (id: string) => void) =>
    original(text, (id) => {
      beforeSend?.(id);
      seenAtSend = f.commands.getState().commands.some((e) => e.id === id);
    });
  f.controller.send('npm test');
  assert.equal(seenAtSend, true);
});

test('a decision is recorded on tap and linked to the original entry', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const client = f.clients[0]!;
  client.emit('connected');
  const id = f.controller.send('clean up');
  client.emit('hitl_request', { id, type: 'hitl_request', payload: { message: 'Delete?', approvalId: 'a-1', reasons: [], command: 'rm -rf build' } });

  const approveId = f.controller.approve(id, 'a-1');
  const entry = f.commands.getState().commands.find((e) => e.id === id)!;
  assert.equal(entry.approval?.decision, 'approved');
  assert.equal(entry.status, 'pending');
  assert.deepEqual(client.sent.at(-1), { type: 'approve', id: approveId, arg: 'a-1' });

  client.emit('progress', { id: approveId, type: 'progress', payload: { message: 'running' } });
  assert.deepEqual(f.commands.getState().commands.find((e) => e.id === id)?.output, ['running']);
});

test('status follows the client: connecting, connected, reconnecting, unauthorized, and idle on dispose', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const client = f.clients[0]!;
  assert.equal(f.connection.getState().status, 'connecting');
  client.emit('connected');
  assert.equal(f.connection.getState().status, 'connected');
  client.emit('hello', { id: 'system', type: 'hello', payload: { message: 'hi', serverTime: Date.now() + 60_000 } });
  assert.ok(f.connection.getState().clockOffsetMs > 50_000);
  client.emit('disconnected');
  assert.equal(f.connection.getState().status, 'reconnecting');
  client.emit('unauthorized');
  assert.equal(f.connection.getState().status, 'unauthorized');
  f.controller.dispose();
  assert.equal(f.connection.getState().status, 'idle');
  assert.equal(client.disconnected, true);
});

test('removing the last workspace clears every scope', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  f.clients[0]!.emit('connected');
  f.controller.send('npm test');
  await f.workspaces.getState().removeWorkspace('office');
  assert.equal(f.clients[0]!.disconnected, true);
  assert.equal(f.connection.getState().workspaceId, null);
  assert.equal(f.connection.getState().status, 'idle');
  assert.equal(f.commands.getState().workspaceId, null);
  assert.deepEqual(f.commands.getState().commands, []);
});

test('the old client is detached on a switch: it keeps no listeners', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const first = f.clients[0]!;
  assert.ok(first.listenerCount('progress') > 0);
  await f.workspaces.getState().addWorkspace(home, 's2');
  for (const event of ['connected', 'disconnected', 'unauthorized', 'hello', 'progress', 'success', 'error', 'hitl_request', 'agent_state']) {
    assert.equal(first.listenerCount(event), 0, event);
  }
});

test('even a client that cannot be detached cannot write after its token is replaced', async () => {
  // The token check on its own, without detachment helping: a client whose
  // removeAllListeners does nothing keeps firing into the controller.
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const first = f.clients[0]!;
  first.removeAllListeners = (() => first) as typeof first.removeAllListeners;
  first.emit('connected');
  const id = f.controller.send('npm test');

  // Same workspace, new host: the entry stays (closed as an error), so a late
  // event for its id would land if the token check were missing.
  await f.workspaces.getState().addWorkspace({ ...office, host: 'office-new.local', plaintextConfirmedHost: 'office-new.local' }, 's1');
  first.emit('progress', { id, type: 'progress', payload: { message: 'late' } });
  first.emit('success', { id, type: 'success', payload: { message: 'late success' } });
  first.emit('connected');
  first.emit('agent_state', { id: 'agent_state', type: 'agent_state', payload: { supervisor: 'routing', machinePeer: 'executing', monitor: 'watching', mcpGuy: 'idle' } });

  const entry = f.commands.getState().commands.find((e) => e.id === id)!;
  assert.equal(entry.status, 'error');
  assert.deepEqual(entry.output, []);
  assert.equal(f.connection.getState().status, 'connecting');
  assert.equal(f.connection.getState().agentState.machinePeer, 'idle');
});

// ---------------------------------------------------------------------------
// From Codex's Day 7 review
// ---------------------------------------------------------------------------

function awaiting(f: ReturnType<typeof fakeSetup>, client: FakeClient, text = 'clean up', approvalId = 'a-1') {
  const id = f.controller.send(text);
  client.emit('hitl_request', { id, type: 'hitl_request', payload: { message: 'Delete?', approvalId, reasons: [], command: 'rm -rf build' } });
  return id;
}

test('pointing a workspace at a different server drops approvals that belonged to the old one', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  f.clients[0]!.emit('connected');
  const id = awaiting(f, f.clients[0]!);

  await f.workspaces.getState().addWorkspace({ ...office, host: 'another-machine.local', plaintextConfirmedHost: 'another-machine.local' }, 's1');
  const entry = f.commands.getState().commands.find((e) => e.id === id)!;
  assert.notEqual(entry.status, 'awaiting_approval');
  assert.equal(entry.status, 'error');
});

test('saving corrected credentials for the same server reconnects, and keeps its approvals', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 'wrong');
  const first = f.clients[0]!;
  first.emit('connected');
  const id = awaiting(f, first);
  first.emit('unauthorized');
  assert.equal(f.connection.getState().status, 'unauthorized');

  await f.workspaces.getState().addWorkspace(office, 'right');
  assert.equal(f.clients.length, 2);
  assert.equal(first.disconnected, true);
  assert.equal(f.connection.getState().status, 'connecting');
  assert.equal(f.commands.getState().commands.find((e) => e.id === id)?.status, 'awaiting_approval');
});

test('disposing closes commands still waiting for a reply, and a new controller on the same stores works', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  f.clients[0]!.emit('connected');
  const running = f.controller.send('npm test');
  const held = awaiting(f, f.clients[0]!, 'clean up', 'a-9');
  f.controller.dispose();

  const after = f.commands.getState().commands;
  assert.equal(after.find((e) => e.id === running)?.status, 'error');
  assert.equal(after.find((e) => e.id === running)?.message, CONNECTION_LOST);
  assert.equal(after.find((e) => e.id === held)?.status, 'awaiting_approval');

  const clients: FakeClient[] = [];
  const again = createConnectionController({
    workspaces: f.workspaces,
    commands: f.commands,
    connection: f.connection,
    createClient: (workspace) => {
      const client = new FakeClient(workspace);
      clients.push(client);
      return client as unknown as ClientLike;
    },
  });
  assert.equal(clients.length, 1);
  assert.equal(f.connection.getState().status, 'connecting');
  clients[0]!.emit('connected');
  assert.equal(typeof again.send('npm test'), 'string');
  again.dispose();
});

test('a busy daemon refusing an approval leaves the approval waiting, not hidden', async () => {
  // daemon.ts returns busy BEFORE claiming the approval, so it is still valid.
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const client = f.clients[0]!;
  client.emit('connected');
  const id = awaiting(f, client);
  const approveId = f.controller.approve(id, 'a-1');
  assert.equal(f.commands.getState().commands.find((e) => e.id === id)?.status, 'pending');

  const busy = { id: approveId, type: 'error', payload: { message: 'A command is already running. Wait for it to finish.', data: { status: 'busy' } } };
  client.emit('error', busy);
  (client.replies.get(approveId) as ((event: unknown) => void) | undefined)?.(busy);
  await new Promise((resolve) => setImmediate(resolve));

  const entry = f.commands.getState().commands.find((e) => e.id === id)!;
  assert.equal(entry.status, 'awaiting_approval');
  assert.equal(entry.approval?.approvalId, 'a-1');
  assert.equal(entry.approval?.decision, undefined);
  assert.equal(entry.approval?.command, 'rm -rf build');
});

test('the daemon agent_state reaches the pipeline store, starting from the state at connect', { timeout: TIMEOUT }, async (t) => {
  // The cross-package contract: what ws-server.ts broadcasts is exactly what
  // the app's parser and connection store accept.
  const root = await mkdtemp(join(tmpdir(), 'vigyl-agents-app-'));
  const device = await addDevice(root);
  const agents = new AgentStateTracker();
  agents.set({ machinePeer: 'executing' });
  const server = new VigylWebSocketServer(
    {
      async handleCommand() { return { status: 'completed', description: 'ok' }; },
      async approve() { return { status: 'completed', description: 'ok' }; },
      deny() { return false; },
      agentState: agents,
    },
    { workspaceRoot: root, port: 0 },
  );
  const port = await server.start();
  t.after(async () => {
    await server.stop();
    agents.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const s = stores();
  controllerFor(t, s);
  await s.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port, deviceId: device.deviceId }, device.secret);
  await waitFor(() => s.connection.getState().agentState.machinePeer === 'executing', 'the state at connect');

  agents.set({ supervisor: 'parsing', machinePeer: 'idle', monitor: 'watching' });
  await waitFor(() => s.connection.getState().agentState.supervisor === 'parsing', 'a broadcast change');
  assert.deepEqual(s.connection.getState().agentState, { supervisor: 'parsing', machinePeer: 'idle', monitor: 'watching', mcpGuy: 'idle' });

  agents.reset();
  await waitFor(() => Object.values(s.connection.getState().agentState).every((v) => v === 'idle'), 'back to idle');
});

async function trackedServer(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-agents-app-'));
  const device = await addDevice(root);
  const agents = new AgentStateTracker();
  const options = { workspaceRoot: root, port: 0 };
  const server = new VigylWebSocketServer(
    {
      async handleCommand() { return { status: 'completed', description: 'ok' }; },
      async approve() { return { status: 'completed', description: 'ok' }; },
      deny() { return false; },
      agentState: agents,
    },
    options,
  );
  let running = true;
  options.port = await server.start();
  t.after(async () => {
    if (running) await server.stop();
    agents.dispose();
    await rm(root, { recursive: true, force: true });
  });
  return {
    agents,
    device,
    port: options.port,
    restart: async () => {
      await server.stop();
      running = false;
      await server.start();
      running = true;
    },
  };
}

test('after a reconnect the pipeline is restored from the daemon snapshot, not left idle', { timeout: TIMEOUT }, async (t) => {
  const d = await trackedServer(t);
  const s = stores();
  controllerFor(t, s);
  await s.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: d.port, deviceId: d.device.deviceId }, d.device.secret);
  await waitFor(() => s.connection.getState().status === 'connected', 'connected');

  const stopExecuting = d.agents.begin('machinePeer', 'executing');
  await waitFor(() => s.connection.getState().agentState.machinePeer === 'executing', 'executing');

  await d.restart();
  await waitFor(() => s.connection.getState().status === 'reconnecting', 'the drop');
  // While down the store shows idle: nothing is reporting.
  assert.equal(s.connection.getState().agentState.machinePeer, 'idle');

  await waitFor(() => s.connection.getState().status === 'connected', 'reconnected', 10_000);
  // The daemon is still executing; the snapshot after hello says so.
  await waitFor(() => s.connection.getState().agentState.machinePeer === 'executing', 'the snapshot after reconnect');

  stopExecuting();
  await waitFor(() => s.connection.getState().agentState.machinePeer === 'idle', 'idle after the work ends');
});

test('MCP Guy reaches the app as calling, then done, then idle', { timeout: TIMEOUT }, async (t) => {
  const d = await trackedServer(t);
  const s = stores();
  controllerFor(t, s);
  await s.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: d.port, deviceId: d.device.deviceId }, d.device.secret);
  await waitFor(() => s.connection.getState().status === 'connected', 'connected');

  const seen: string[] = [];
  const unsubscribe = s.connection.subscribe((state) => {
    if (seen.at(-1) !== state.agentState.mcpGuy) seen.push(state.agentState.mcpGuy);
  });
  t.after(unsubscribe);

  let finish!: () => void;
  const call = d.agents.track('mcpGuy', 'calling', () => new Promise<void>((resolve) => { finish = resolve; }));
  await waitFor(() => s.connection.getState().agentState.mcpGuy === 'calling', 'calling');
  finish();
  await call;
  await waitFor(() => s.connection.getState().agentState.mcpGuy === 'done', 'done');
  await waitFor(() => s.connection.getState().agentState.mcpGuy === 'idle', 'idle after the done flash', 5_000);
  assert.deepEqual(seen, ['calling', 'done', 'idle']);
});

// ---------------------------------------------------------------------------
// Notifications (Days 19-20)
// ---------------------------------------------------------------------------

function notifySetup() {
  const s = stores();
  const clients: FakeClient[] = [];
  const events: NotifyEvent[] = [];
  const controller = createConnectionController({
    workspaces: s.workspaces,
    commands: s.commands,
    connection: s.connection,
    createClient: (workspace) => {
      const client = new FakeClient(workspace);
      clients.push(client);
      return client as unknown as ClientLike;
    },
    notify: (event) => events.push(event),
  });
  return { ...s, clients, controller, events };
}

async function connectedNotify() {
  const f = notifySetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  f.clients[0]!.emit('connected');
  return f;
}

test('on-call requests use panel replies, preserve refusals and never enter history', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const device = 'a'.repeat(24);
  const shift = 'sh_' + 'b'.repeat(12);
  const start = new Date(Date.now() + 3600000).toISOString();
  const end = new Date(Date.now() + 7200000).toISOString();
  const data = { status: 'oncall', isAdmin: true, current: null, upcoming: [], members: [] };
  const read = f.controller.oncall();
  const add = f.controller.addShift(device, start, end);
  const remove = f.controller.removeShift(shift);
  assert.deepEqual(client.sent.map(x => x.arg), ['/oncall', ['/oncall add', device, start, end].join(' '), '/oncall remove ' + shift]);
  for (const { id } of client.sent.slice(0, 2)) {
    const reply: TerminalEvent = { id, type: 'success', payload: { data, message: 'Schedule' } };
    client.emit('success', reply);
    client.replies.get(id)!(reply);
  }
  assert.deepEqual(await read, data);
  assert.deepEqual(await add, data);
  const { id } = client.sent[2]!;
  const refusal: TerminalEvent = { id, type: 'error', payload: { message: 'Admin only', data: { status: 'refused' } } };
  client.emit('error', refusal);
  client.replies.get(id)!(refusal);
  await assert.rejects(remove, (e: unknown) => e instanceof OnCallRequestError && e.message === 'Admin only');
  await assert.rejects(f.controller.removeShift('bad'), OnCallRequestError);
  await assert.rejects(f.controller.addShift(device, start, 'bad'), OnCallRequestError);
  assert.equal(client.sent.length, 3);
  assert.deepEqual(f.commands.getState().commands, []);
  assert.deepEqual(f.events, []);
  f.controller.dispose();
});

test('a forwarded approval has its own entry and decision even if request ids collide', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const id = f.controller.send('local request');
  const event = { id, type: 'hitl_request', payload: {
    message: 'Check', command: 'build', approvalId: 'approval', reasons: [], onCall: true, requestedBy: 'Kai',
  } };
  client.emit('hitl_request', event);
  const entry = f.commands.getState().commands[0]!;
  assert.notEqual(entry.id, id);
  assert.equal(entry.status, 'awaiting_approval');
  assert.deepEqual(entry.approval, event.payload);
  const decision = f.controller.deny(entry.id, entry.approval!.approvalId);
  assert.deepEqual(client.sent[1], { type: 'deny', id: decision, arg: 'approval' });
  client.emit('hitl_request', event);
  assert.deepEqual(f.commands.getState().commands.map(c => c.status), ['denied', 'pending']);
  client.emit('error', { id: decision, type: 'error', payload: { message: 'Already used' } });
  assert.equal(f.commands.getState().commands[0]!.message, 'Already used');
  f.controller.dispose();
});

test('metrics shares one /metrics request without history or notifications and retries unavailable', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const data = {
    status: 'metrics', source: 'datadog', fetchedAt: '2026-12-24T09:30:00Z', windowMinutes: 15,
    cached: false, metrics: [{ name: 'Load', value: 2.4, unit: '', status: 'ok' }],
  };
  const first = f.controller.metrics();
  const second = f.controller.metrics();
  const { id } = client.sent[0]!;
  assert.deepEqual(client.sent, [{ id, type: 'command', arg: '/metrics' }]);
  const event: TerminalEvent = { id, type: 'success', payload: { message: 'Metrics', data } };
  client.emit('success', event);
  client.replies.get(id)!(event);
  assert.deepEqual(await first, data);
  assert.deepEqual(await second, data);

  const next = f.controller.metrics();
  const refusal: TerminalEvent = {
    id: client.sent[1]!.id, type: 'error', payload: { message: 'Offline', data: { status: 'refused', reason: 'unavailable' } },
  };
  client.emit('error', refusal);
  client.replies.get(refusal.id)!(refusal);
  assert.equal(await next, 'unavailable');
  const retry = f.controller.metrics();
  const last = client.sent[2]!.id;
  client.replies.get(last)!({ id: last, type: 'success', payload: { data: {} } });
  await assert.rejects(retry, /Unexpected reply/);
  assert.deepEqual(client.sent.map(x => x.arg), ['/metrics', '/metrics', '/metrics']);
  assert.deepEqual(f.commands.getState().commands, []);
  assert.deepEqual(f.events, []);
  f.controller.dispose();
  await assert.rejects(f.controller.metrics(), /Not connected/);
});

test('a panel timeout leaves the outstanding metrics request shared until the socket answers', async t => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = f.controller.metrics();
  t.mock.timers.tick(TEAM_TIMEOUT_MS);
  await assert.rejects(first, /did not answer/);
  const retry = f.controller.metrics();
  assert.equal(client.sent.length, 1);
  const { id } = client.sent[0]!;
  client.replies.get(id)!({
    id, type: 'error', payload: { message: 'Disabled', data: { status: 'refused', reason: 'not_configured' } },
  });
  assert.equal(await retry, 'not_configured');
  f.controller.dispose();
});

test('metrics remembers not_configured for this socket only', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const first = f.controller.metrics();
  const { id } = client.sent[0]!;
  client.replies.get(id)!({
    id, type: 'error', payload: { message: 'Disabled', data: { status: 'refused', reason: 'not_configured' } },
  });
  assert.equal(await first, 'not_configured');
  assert.equal(await f.controller.metrics(), 'not_configured');
  assert.equal(client.sent.length, 1);
  client.emit('disconnected');
  await assert.rejects(f.controller.metrics(), /Not connected/);
  client.emit('connected');
  const next = f.controller.metrics();
  const second = client.sent[1]!.id;
  client.replies.get(second)!({
    id: second, type: 'error', payload: { message: 'Offline', data: { status: 'refused', reason: 'unavailable' } },
  });
  assert.equal(await next, 'unavailable');
  f.controller.dispose();
});

test('serverInfo sends exactly /server and reads its reply outside history and notifications', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const result = f.controller.serverInfo();
  const { id } = client.sent[0]!;
  assert.deepEqual(client.sent, [{ id, type: 'command', arg: '/server' }]);
  const event: TerminalEvent = { id, type: 'success', payload: { message: 'Server', data: sampleServer } };
  client.emit('success', event);
  client.replies.get(id)!(event);
  assert.deepEqual(await result, sampleServer);
  assert.deepEqual(f.commands.getState().commands, []);
  assert.deepEqual(f.events, []);
  f.controller.dispose();
});

test('serverInfo preserves a daemon refusal and rejects malformed successes and offline calls', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const refused = f.controller.serverInfo();
  const { id } = client.sent[0]!;
  const message = 'Server information is unavailable.';
  const event: TerminalEvent = { id, type: 'error', payload: { message, data: { status: 'refused' } } };
  client.emit('error', event);
  client.replies.get(id)!(event);
  await assert.rejects(refused, (e: unknown) => e instanceof ServerInfoRequestError && e.message === message);
  const malformed = f.controller.serverInfo();
  const second = client.sent[1]!.id;
  client.replies.get(second)!({ id: second, type: 'success', payload: { data: { ...sampleServer, extra: true } } });
  await assert.rejects(malformed, /Unexpected reply/);
  assert.deepEqual(f.commands.getState().commands, []);
  assert.deepEqual(f.events, []);
  f.controller.dispose();
  await assert.rejects(f.controller.serverInfo(), /Not connected/);
  assert.equal(client.sent.length, 2);
});

test('an approval notifies once per daemon approvalId, naming what will run', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const id = f.controller.send('clean up the build folder');
  const hitl = { id, type: 'hitl_request', payload: { message: 'Delete?', approvalId: 'a-1', reasons: [], command: 'rm -rf build' } };
  client.emit('hitl_request', hitl);
  // Part 2 (feature 70): the server's name and the reasons travel with it.
  assert.deepEqual(f.events, [{ kind: 'approval', key: 'approval:a-1', command: 'rm -rf build', message: 'Delete?', server: 'Office', reasons: [] }]);
  // The same approval reached again (a busy refusal restores it, or a replay) carries the same key.
  client.emit('hitl_request', hitl);
  assert.equal(new Set(f.events.map((e) => e.key)).size, 1);
});

test('a command error notifies with the command the user typed', async () => {
  const f = await connectedNotify();
  const id = f.controller.send('npm test');
  f.clients[0]!.emit('error', { id, type: 'error', payload: { message: 'exit 1' } });
  assert.deepEqual(f.events, [{ kind: 'error', key: 'error:' + id, request: 'npm test', message: 'exit 1' }]);
});

test('an error on an approve names the original command, not the approval', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const id = f.controller.send('deploy the api');
  client.emit('hitl_request', { id, type: 'hitl_request', payload: { message: 'Deploy?', approvalId: 'a-2', reasons: [] } });
  const approveId = f.controller.approve(id, 'a-2');
  client.emit('error', { id: approveId, type: 'error', payload: { message: 'deploy failed' } });
  assert.deepEqual(f.events.at(-1), { kind: 'error', key: 'error:' + approveId, request: 'deploy the api', message: 'deploy failed' });
});

test('a self-healed success notifies; a plain success and a deny do not', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  const plain = f.controller.send('npm test');
  client.emit('success', { id: plain, type: 'success', payload: { message: 'ok', data: { status: 'completed', patches: [] } } });
  assert.equal(f.events.length, 0);

  const healed = f.controller.send('npm run build');
  client.emit('success', { id: healed, type: 'success', payload: { message: 'Built', data: { status: 'completed', attempts: 2, patches: [{}, {}] } } });
  assert.deepEqual(f.events, [{ kind: 'healed', key: 'healed:' + healed, request: 'npm run build', patches: 2 }]);

  const risky = f.controller.send('clean up');
  client.emit('hitl_request', { id: risky, type: 'hitl_request', payload: { message: 'Delete?', approvalId: 'a-3', reasons: [] } });
  const denyId = f.controller.deny(risky, 'a-3');
  client.emit('success', { id: denyId, type: 'success', payload: { message: 'Denied.' } });
  assert.equal(f.events.filter((e) => e.kind !== 'approval').length, 1, 'only the heal');
});

test('no notification for errors the app did not ask for, a busy refusal, or a lost connection', async () => {
  const f = await connectedNotify();
  const client = f.clients[0]!;
  client.emit('error', { id: 'unknown', type: 'error', payload: { message: 'Could not read that message' } });
  const id = f.controller.send('clean up');
  client.emit('hitl_request', { id, type: 'hitl_request', payload: { message: 'Delete?', approvalId: 'a-4', reasons: [] } });
  const approveId = f.controller.approve(id, 'a-4');
  client.emit('error', { id: approveId, type: 'error', payload: { message: 'busy', data: { status: 'busy' } } });
  f.controller.send('npm test');
  client.emit('disconnected');
  assert.deepEqual(f.events.map((e) => e.kind), ['approval']);
});

test('events from an old connection never notify', async () => {
  const f = await connectedNotify();
  const old = f.clients[0]!;
  old.removeAllListeners = (() => old) as typeof old.removeAllListeners;
  const id = f.controller.send('npm test');
  await f.workspaces.getState().addWorkspace({ ...office, host: 'office-new.local', plaintextConfirmedHost: 'office-new.local' }, 's1');
  old.emit('error', { id, type: 'error', payload: { message: 'late' } });
  old.emit('hitl_request', { id, type: 'hitl_request', payload: { message: 'late', approvalId: 'a-9', reasons: [] } });
  assert.deepEqual(f.events, []);
});

test('a notifier that throws cannot break the connection', async () => {
  const s = stores();
  const clients: FakeClient[] = [];
  const controller = createConnectionController({
    workspaces: s.workspaces,
    commands: s.commands,
    connection: s.connection,
    createClient: (workspace) => {
      const client = new FakeClient(workspace);
      clients.push(client);
      return client as unknown as ClientLike;
    },
    notify: () => { throw new Error('notifications unavailable'); },
  });
  await s.workspaces.getState().addWorkspace(office, 's1');
  clients[0]!.emit('connected');
  const id = controller.send('npm test');
  assert.doesNotThrow(() => clients[0]!.emit('error', { id, type: 'error', payload: { message: 'exit 1' } }));
  assert.equal(s.commands.getState().commands.find((e) => e.id === id)?.status, 'error');
});

test('end to end with the real notifier: a repeated approval notifies once, an old connection never', async () => {
  const scheduled: { title?: string | null; body?: string | null }[] = [];
  const api: NotificationApi = {
    setNotificationHandler() {},
    async getPermissionsAsync() { return { granted: true, canAskAgain: true }; },
    async requestPermissionsAsync() { return { granted: true, canAskAgain: true }; },
    async scheduleNotificationAsync(request) {
      scheduled.push({ title: request.content.title, body: request.content.body });
      return 'n';
    },
    async setNotificationChannelAsync() { return null; },
  };
  const notifier = createNotifier(api, { platform: 'ios' });
  assert.equal(await notifier.init(), true);

  const s = stores();
  const clients: FakeClient[] = [];
  const controller = createConnectionController({
    workspaces: s.workspaces,
    commands: s.commands,
    connection: s.connection,
    createClient: (workspace) => {
      const client = new FakeClient(workspace);
      clients.push(client);
      return client as unknown as ClientLike;
    },
    notify: (event) => { void notifier.handle(event); },
  });
  await s.workspaces.getState().addWorkspace(office, 's1');
  const first = clients[0]!;
  first.emit('connected');
  const id = controller.send('clean up the build folder');
  const hitl = { id, type: 'hitl_request', payload: { message: 'Delete?', approvalId: 'a-1', reasons: [], command: 'rm -rf build' } };
  first.emit('hitl_request', hitl);
  first.emit('hitl_request', hitl);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(scheduled, [{ title: 'Approve on Office?', body: ['Run: rm -rf build', 'Server: Office', 'Risk: needs your approval'].join(String.fromCharCode(10)) }]);

  // After the server changes, the old client's events notify nothing.
  first.removeAllListeners = (() => first) as typeof first.removeAllListeners;
  await s.workspaces.getState().addWorkspace({ ...office, host: 'office-new.local', plaintextConfirmedHost: 'office-new.local' }, 's1');
  first.emit('hitl_request', { id, type: 'hitl_request', payload: { message: 'late', approvalId: 'a-2', reasons: [] } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduled.length, 1);
  controller.dispose();
});

// ---------------------------------------------------------------------------
// Plain ws:// to a non-loopback host (board task 12)
// ---------------------------------------------------------------------------

function gateSetup() {
  const s = stores();
  const clients: FakeClient[] = [];
  const controller = createConnectionController({
    workspaces: s.workspaces,
    commands: s.commands,
    connection: s.connection,
    createClient: (workspace) => {
      const client = new FakeClient(workspace);
      clients.push(client);
      return client as unknown as ClientLike;
    },
  });
  return { ...s, clients, controller };
}

const lanServer: Workspace = { id: 'lan', name: 'LAN', host: '192.168.1.20', port: 8472, deviceId: 'device-9' };

test('no connection is made to an unconfirmed LAN host, until the user agrees', async () => {
  const f = gateSetup();
  await f.workspaces.getState().addWorkspace(lanServer, 's1');
  assert.equal(f.clients.length, 0, 'no client before the go-ahead');
  assert.equal(f.connection.getState().status, 'idle');
  await f.workspaces.getState().confirmPlaintext(lanServer.id);
  assert.equal(f.clients.length, 1);
  assert.equal(f.clients[0]!.workspace.host, '192.168.1.20');
  f.controller.dispose();
});

test('a loopback server connects without asking', async () => {
  const f = gateSetup();
  await f.workspaces.getState().addWorkspace({ ...lanServer, host: '127.0.0.1' }, 's1');
  assert.equal(f.clients.length, 1);
  f.controller.dispose();
});

test('editing a confirmed server to a new LAN host disconnects and asks again', async () => {
  const f = gateSetup();
  await f.workspaces.getState().addWorkspace(lanServer, 's1');
  await f.workspaces.getState().confirmPlaintext(lanServer.id);
  const first = f.clients[0]!;
  await f.workspaces.getState().addWorkspace({ ...lanServer, host: '192.168.1.21' }, 's1');
  assert.equal(first.disconnected, true);
  assert.equal(f.clients.length, 1, 'no client for the new host yet');
  await f.workspaces.getState().confirmPlaintext(lanServer.id);
  assert.equal(f.clients.length, 2);
  assert.equal(f.clients[1]!.workspace.host, '192.168.1.21');
  f.controller.dispose();
});

test('a confirmation is per server: confirming one does not open another', async () => {
  const f = gateSetup();
  const other: Workspace = { ...lanServer, id: 'lan-2', name: 'LAN 2', host: '192.168.1.30', deviceId: 'device-8' };
  await f.workspaces.getState().addWorkspace(lanServer, 's1');
  await f.workspaces.getState().confirmPlaintext(lanServer.id);
  await f.workspaces.getState().addWorkspace(other, 's2');
  assert.equal(f.clients.length, 1, 'only the confirmed server connected');
  f.workspaces.getState().setActive(lanServer.id);
  assert.equal(f.clients.length, 2, 'switching back reconnects without asking');
  assert.equal(f.clients[1]!.workspace.id, lanServer.id);
  f.controller.dispose();
});

test('a completed reply publishes cleaned output in order with the final status', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const client = f.clients[0]!;
  client.emit('connected');
  const id = f.controller.send('list the files here');
  client.emit('progress', { id, type: 'progress', payload: { message: 'Listing files' } });

  const esc = String.fromCharCode(27);
  const crlf = String.fromCharCode(13, 10);
  const output = [esc + '[32mDirectory' + esc + '[0m', '  alpha.txt', '', esc + '[?25h' + '  beta.txt', '', ''].join(crlf);
  const expected = ['Listing files', 'Directory', '  alpha.txt', '', '  beta.txt'];
  const seen: Array<{ status: string; output: string[] }> = [];
  const unsubscribe = f.commands.subscribe(state => {
    const entry = state.commands.find(e => e.id === id)!;
    seen.push({ status: entry.status, output: entry.output });
  });
  client.emit('success', { id, type: 'success', payload: { message: 'Files listed', data: { status: 'completed', output } } });
  unsubscribe();

  const entry = f.commands.getState().commands[0]!;
  assert.deepEqual(seen, [{ status: 'success', output: expected }]);
  assert.deepEqual(entry.output, expected);
  assert.equal(entry.status, 'success');
  assert.equal(entry.message, 'Files listed');
  f.controller.dispose();
});

test('a failed reply includes the terminal output with the error', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const client = f.clients[0]!;
  client.emit('connected');
  const id = f.controller.send('show disk usage');
  client.emit('progress', { id, type: 'progress', payload: { message: 'Checking drives' } });
  const output = ['Drive table', 'Access unavailable'].join(String.fromCharCode(10));
  client.emit('error', { id, type: 'error', payload: { message: 'Failed', data: { status: 'failed', output } } });
  const entry = f.commands.getState().commands[0]!;
  assert.deepEqual(entry.output, ['Checking drives', 'Drive table', 'Access unavailable']);
  assert.equal(entry.status, 'error');
  assert.equal(entry.message, 'Failed');
  f.controller.dispose();
});

test('final replies without string output leave progress unchanged', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const client = f.clients[0]!;
  client.emit('connected');
  for (const data of [undefined, { status: 'completed' }, { output: 123 }, { output: null }]) {
    const id = f.controller.send('show disk usage');
    client.emit('progress', { id, type: 'progress', payload: { message: 'Checking drives' } });
    client.emit('success', { id, type: 'success', payload: { message: 'Done', data } });
    const entry = f.commands.getState().commands.find(e => e.id === id)!;
    assert.deepEqual(entry.output, ['Checking drives']);
    assert.equal(entry.status, 'success');
  }
  f.controller.dispose();
});

test('output from unknown requests and replaced clients is ignored', async () => {
  const f = fakeSetup();
  await f.workspaces.getState().addWorkspace(office, 's1');
  const first = f.clients[0]!;
  first.removeAllListeners = (() => first) as typeof first.removeAllListeners;
  first.emit('connected');
  const id = f.controller.send('list the files here');
  first.emit('success', { id: 'unknown', type: 'success', payload: { data: { output: 'unrequested' } } });
  assert.deepEqual(f.commands.getState().commands[0]!.output, []);
  await f.workspaces.getState().addWorkspace({ ...office, host: 'office-new.local', plaintextConfirmedHost: 'office-new.local' }, 's1');
  first.emit('success', { id, type: 'success', payload: { data: { output: 'stale' } } });
  first.emit('error', { id, type: 'error', payload: { data: { output: 'stale error' } } });
  assert.deepEqual(f.commands.getState().commands[0]!.output, []);
  assert.equal(f.commands.getState().commands[0]!.status, 'error');
  f.controller.dispose();
});
