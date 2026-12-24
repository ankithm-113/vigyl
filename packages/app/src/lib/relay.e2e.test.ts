import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { RelayClient, VigylWebSocketServer, addDevice, loadOrCreateRelayKey } from '@vigylx/daemon';
import { RelayServer } from '@vigylx/relay';
import { WorkspaceStorage, type KeyValueStore, type Workspace } from './storage';
import { VIGYLWSClient, type TerminalEvent, type WebSocketConstructor } from './wsClient';
import { nodeAead } from './nodeAead.test';

// Month 10, end to end with the app's own client: a server entry "via relay".
// It pairs once over host:port (where the daemon hands it a relay credential
// with /relay), then connects through the real relay with the envelope. The
// daemon is the real WebSocket server and relay client; only the command
// runner is a stand-in. The relay's received bytes are searched for the text.

const nodeRandom = (n: number) => new Uint8Array(randomBytes(n));
const marker = 'APPMARK' + randomBytes(6).toString('hex').toUpperCase();
const TIMEOUT = 30_000;

class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { this.values.set(key, value); }
  async deleteItemAsync(key: string) { this.values.delete(key); }
}

async function waitFor(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** What the billing server issues; computed here because the relay holds no issuer. */
function serverCredential(signingKey: string, room: string, ck: string) {
  const exp = Math.floor(Date.now() / 1000) + 900;
  const payload = Buffer.from(JSON.stringify({ v: 1, room, role: 'server', exp, ck }), 'utf8').toString('base64url');
  const signature = createHmac('sha256', signingKey).update('vigyl-relay-server.' + payload).digest('base64url');
  return { credential: payload + '.' + signature, room, expiresAt: exp * 1000 };
}

async function stack(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-app-relay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signingKey = randomBytes(32).toString('hex');
  const received: Buffer[] = [];
  const relay = new RelayServer({ signingKey, host: '127.0.0.1', port: 0, log: () => undefined, inspect: (_f, d) => received.push(Buffer.from(d)) });
  const relayPort = await relay.listen();
  t.after(() => relay.close());

  const device = await addDevice(root, 'app phone');
  const commands: string[] = [];
  let approvals = 0;
  let client: RelayClient | undefined;
  const server = new VigylWebSocketServer({
    async handleCommand(text) {
      commands.push(text);
      if (text.includes('needs approval')) return { status: 'approval_required', approvalId: 'appr_1', description: 'Run it', command: 'echo ' + marker, reasons: ['test'], expiresAt: Date.now() + 60_000 };
      return { status: 'completed', description: 'ran: ' + text };
    },
    async approve(approvalId) {
      approvals++;
      return { status: 'completed', description: 'approved ' + approvalId + ' and printed ' + marker };
    },
    deny() { return true; },
  }, { workspaceRoot: root, port: 0, keepaliveMs: 60_000, relay: { grantFor: (id) => client?.grantFor(id) } });
  const lanPort = await server.start();
  t.after(() => server.stop());

  const stateDir = join(root, '.vigyl');
  const key = loadOrCreateRelayKey(stateDir);
  const room = 'room_' + randomBytes(6).toString('hex');
  client = new RelayClient({
    url: 'ws://127.0.0.1:' + relayPort, stateDir, server, key,
    credentials: async () => serverCredential(signingKey, room, key.publicKey),
    minBackoffMs: 50, maxBackoffMs: 200,
  });
  client.start();
  t.after(() => client?.stop());
  await waitFor(() => client!.state.state === 'connected', 'daemon on the relay');
  return { device, lanPort, relayPort, room, received, commands, approvals: () => approvals };
}

function appClient(storage: WorkspaceStorage, workspace: Workspace) {
  return new VIGYLWSClient(workspace, {
    getCredentials: (id) => storage.getCredentials(id),
    getRelayCredential: (id) => storage.getRelayCredential(id),
    saveRelayCredential: (id, credential) => storage.saveRelayCredential(id, credential),
    randomBytes: nodeRandom,
    aead: nodeAead,
    WebSocketImpl: WebSocket as unknown as WebSocketConstructor,
  });
}

test('a "via relay" server pairs on the LAN once, then runs a command and an approval through the relay', { timeout: TIMEOUT }, async (t) => {
  const s = await stack(t);
  const memory = new MemoryStore();
  const storage = new WorkspaceStorage(memory);
  const workspace: Workspace = {
    id: 'ws-relay', name: 'Home', host: '127.0.0.1', port: s.lanPort, deviceId: s.device.deviceId,
    relay: { url: 'ws://127.0.0.1:' + s.relayPort, serverId: s.room },
  };
  await storage.saveWorkspace(workspace, s.device.secret);
  assert.deepEqual((await storage.listWorkspaces())[0]?.relay, workspace.relay);

  // 1. No relay credential yet: the client pairs over host:port and is handed one.
  const first = appClient(storage, workspace);
  const granted = new Promise((resolve) => first.once('relay_grant', resolve));
  await first.connect();
  assert.equal(first.viaRelay, false);
  await granted;
  await waitFor(() => memory.values.has('vigyl.relaycred.ws-relay'), 'credential saved');
  first.disconnect();
  const before = s.received.length;

  // 2. Next time: through the relay, envelopes only.
  const app = appClient(storage, workspace);
  t.after(() => app.disconnect());
  await app.connect();
  assert.equal(app.viaRelay, true);
  const ran: TerminalEvent = await app.command('show ' + marker).result;
  assert.equal(ran.type, 'success');
  assert.equal(ran.payload.message, 'ran: show ' + marker);

  const request = await app.command('this needs approval ' + marker).result;
  assert.equal(request.type, 'hitl_request');
  assert.equal(request.payload.command, 'echo ' + marker);
  const approved = await app.approve(String(request.payload.approvalId)).result;
  assert.equal(approved.type, 'success');
  assert.ok(String(approved.payload.message).includes(marker));
  assert.equal(s.approvals(), 1);

  const seen = Buffer.concat(s.received.slice(before)).toString('utf8');
  assert.ok(s.received.length - before >= 6, 'frames went through the relay');
  for (const needle of [marker, 'needs approval', '"type":"command"', 'hitl_request', 'appr_1']) {
    assert.ok(!seen.includes(needle), 'relay saw ' + needle);
  }
});

test('a relay entry refuses a relay URL that is not wss (except 127.0.0.1)', async () => {
  const storage = new WorkspaceStorage(new MemoryStore());
  await assert.rejects(storage.saveWorkspace({
    id: 'ws-bad', name: 'Bad', host: '192.168.1.2', port: 8472, deviceId: 'device_one',
    relay: { url: 'ws://relay.example', serverId: 'room_abcdefgh' },
  }, 'x'.repeat(64)));
  assert.throws(() => new VIGYLWSClient({
    id: 'ws-noaead', name: 'No AES', host: '127.0.0.1', port: 8472, deviceId: 'device_one',
    relay: { url: 'wss://relay.example', serverId: 'room_abcdefgh' },
  }, { getCredentials: async () => null, randomBytes: nodeRandom }), /aead/);
});
