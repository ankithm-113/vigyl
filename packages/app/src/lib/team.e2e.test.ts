import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { TeamManager, VigylWebSocketServer, addDevice, listDevices } from '@vigylx/daemon';
import { WorkspaceStorage, type KeyValueStore } from './storage';
import { VIGYLWSClient, type WebSocketConstructor } from './wsClient';
import { createConnectionController } from './connectionController';
import { redeemInvite, type FetchLike } from './inviteRedeem';
import { TeamRequestError } from './teamProtocol';
import { createWorkspaceStore } from '../stores/workspaceStore';
import { createCommandStore } from '../stores/commandStore';
import { createConnectionStore } from '../stores/connectionStore';

// Month 4 Days 17-18, end to end: the app's own controller, client, redeem
// code and workspace store against the real daemon WebSocket server with the
// real TeamManager. Nothing here is a stub except the daemon's command runner,
// which team requests must never reach.

const nodeRandom = (n: number) => new Uint8Array(randomBytes(n));
const TIMEOUT = 20_000;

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

async function teamDaemon(t: TestContext, seats: number) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-team-e2e-'));
  const owner = await addDevice(root, 'owner phone');
  const team = new TeamManager({ stateDir: join(root, '.vigyl'), seatLimit: () => seats });
  team.sync(listDevices(root).map((d) => d.deviceId));
  const reachedDaemon: string[] = [];
  const server = new VigylWebSocketServer({
    async handleCommand(text) {
      reachedDaemon.push(text);
      return { status: 'completed', description: 'ran ' + text };
    },
    async approve() { return { status: 'error', message: 'unused' }; },
    deny() { return false; },
  }, { workspaceRoot: root, port: 0, team });
  const port = await server.start();
  t.after(async () => {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  return { root, owner, port, team, reachedDaemon };
}

function phone(t: TestContext) {
  const memory = new MemoryStore();
  const storage = new WorkspaceStorage(memory);
  const s = { memory, workspaces: createWorkspaceStore(storage), commands: createCommandStore(), connection: createConnectionStore() };
  const controller = createConnectionController({
    workspaces: s.workspaces,
    commands: s.commands,
    connection: s.connection,
    createClient: (workspace, getCredentials) =>
      new VIGYLWSClient(workspace, { getCredentials, randomBytes: nodeRandom, WebSocketImpl: WebSocket as unknown as WebSocketConstructor }),
  });
  t.after(() => controller.dispose());
  return { ...s, controller };
}

const realFetch = fetch as unknown as FetchLike;

test('admin invites from the app, a second phone redeems, joins and connects; the admin removes it', { timeout: TIMEOUT }, async (t) => {
  const daemon = await teamDaemon(t, 5);

  // The admin's phone.
  const admin = phone(t);
  await admin.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.owner.deviceId }, daemon.owner.secret);
  await admin.workspaces.getState().load();
  await waitFor(() => admin.connection.getState().status === 'connected', 'admin connected');

  const before = await admin.controller.team.team();
  assert.equal(before.isAdmin, true);
  assert.deepEqual(before.seats, { used: 1, limit: 5 });
  assert.equal(before.members[0]?.you, true);

  const invite = await admin.controller.team.invite();
  assert.match(invite.token, /^vgi_/);

  // The teammate's phone: Add Server -> Invite token. Loopback, so no consent.
  const mate = phone(t);
  const redeemed = await redeemInvite({ host: '127.0.0.1', port: daemon.port, token: invite.token, name: 'Asha', plaintextConfirmed: false }, realFetch);
  assert.equal(redeemed.ok, true);
  if (!redeemed.ok) return;
  await mate.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: redeemed.deviceId }, redeemed.secret);
  await mate.workspaces.getState().load();
  await waitFor(() => mate.connection.getState().status === 'connected', 'teammate connected');

  // The secret lives only under the store's secret key, never in the workspace list.
  assert.ok(!String(mate.memory.values.get('vigyl.workspaces')).includes(redeemed.secret));
  assert.equal(mate.memory.values.get('vigyl.secret.office'), redeemed.secret);

  // Spent: the same token again is refused.
  const again = await redeemInvite({ host: '127.0.0.1', port: daemon.port, token: invite.token, name: 'Eve', plaintextConfirmed: false }, realFetch);
  assert.equal(again.ok, false);

  // The teammate sees the team as a member; it cannot invite or remove.
  const asMate = await mate.controller.team.team();
  assert.equal(asMate.isAdmin, false);
  assert.equal(asMate.members.length, 2);
  await assert.rejects(mate.controller.team.invite(), TeamRequestError);
  await assert.rejects(mate.controller.team.removeMember(daemon.owner.deviceId), TeamRequestError);

  // Team requests never reached the command runner or either phone's history.
  assert.deepEqual(daemon.reachedDaemon, []);
  assert.equal(admin.commands.getState().commands.length, 0);
  assert.equal(mate.commands.getState().commands.length, 0);

  // The admin removes the teammate: the snapshot shrinks and its phone is cut off.
  const after = await admin.controller.team.removeMember(redeemed.deviceId);
  assert.equal(after.members.length, 1);
  await waitFor(() => mate.connection.getState().status !== 'connected', 'teammate disconnected');
  assert.ok(!listDevices(daemon.root).some((d) => d.deviceId === redeemed.deviceId));
});

test('the seat limit refusal reaches the app as the daemon worded it', { timeout: TIMEOUT }, async (t) => {
  const daemon = await teamDaemon(t, 1);
  const admin = phone(t);
  await admin.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.owner.deviceId }, daemon.owner.secret);
  await admin.workspaces.getState().load();
  await waitFor(() => admin.connection.getState().status === 'connected', 'admin connected');
  await assert.rejects(admin.controller.team.invite(), (error: unknown) => error instanceof TeamRequestError && /seat/i.test(error.message));
});

test('team calls reject when not connected, and a malformed id is never sent', { timeout: TIMEOUT }, async (t) => {
  const idle = phone(t);
  await assert.rejects(idle.controller.team.team());
  const daemon = await teamDaemon(t, 5);
  const admin = phone(t);
  await admin.workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.owner.deviceId }, daemon.owner.secret);
  await admin.workspaces.getState().load();
  await waitFor(() => admin.connection.getState().status === 'connected', 'admin connected');
  await assert.rejects(admin.controller.team.removeMember('x y'), TeamRequestError);
  await assert.rejects(admin.controller.team.removeMember(daemon.owner.deviceId + ' extra'), TeamRequestError);
});
