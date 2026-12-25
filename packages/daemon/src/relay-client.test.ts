import * as assert from 'node:assert/strict';
import { createPublicKey, randomBytes, verify as edVerify } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';

import { E2ESession, parseE2EInit } from './e2e';
import { maxBase64Chars, MAX_IMAGE_NOTE_CHARS, RELAY_MAX_IMAGE_BYTES } from './image-diagnosis';
import {
  CLIENT_SIGNING_PREFIX,
  RELAY_MAX_FRAME_BYTES,
  RelayClient,
  loadOrCreateRelayKey,
  mintClientCredential,
  parseRelayAuthFrame,
  readRelayState,
  relayUrlProblem,
  type ServerCredential,
} from './relay-client';
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  VigylWebSocketServer,
  sign,
  type AuthorizedDevice,
  type WsDaemonLike,
} from './ws-server';

let ws: { WebSocketServer: typeof import('ws').WebSocketServer };

before(async () => {
  const loaded = await import('ws');
  ws = { WebSocketServer: loaded.WebSocketServer };
});

async function waitFor(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * A stand-in relay speaking the daemon side of the protocol, so these tests
 * check the daemon alone. The real relay is tested in packages/relay.
 */
class FakeRelay {
  server!: import('ws').WebSocketServer;
  daemon?: import('ws').WebSocket;
  readonly fromDaemon: Array<Record<string, unknown>> = [];
  readonly upgrades: Array<{ url: string; authorization?: string }> = [];
  port = 0;

  constructor(private readonly room: string) {}

  async start(): Promise<void> {
    this.server = new ws.WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => this.server.once('listening', () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
    this.server.on('connection', (socket, request: IncomingMessage) => {
      this.upgrades.push({ url: request.url ?? '', ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}) });
      this.daemon = socket;
      socket.on('message', (data) => this.fromDaemon.push(JSON.parse(String(data)) as Record<string, unknown>));
      socket.send(JSON.stringify({ t: 'ready', room: this.room }));
    });
  }

  toDaemon(frame: object): void {
    this.daemon?.send(JSON.stringify(frame));
  }

  /** Frames the daemon sent on one channel, as strings. */
  messages(channel: string): string[] {
    return this.fromDaemon.filter((f) => f['t'] === 'msg' && f['c'] === channel).map((f) => String(f['d']));
  }

  async stop(): Promise<void> {
    for (const client of this.server.clients) client.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function fakeDaemon(): WsDaemonLike & { commands: string[] } {
  const commands: string[] = [];
  return {
    commands,
    async handleCommand(text: string) {
      commands.push(text);
      return { status: 'completed', description: 'ran ' + text };
    },
    async approve() {
      return { status: 'completed', description: 'approved' };
    },
    deny() {
      return true;
    },
  };
}

function handshake(device: AuthorizedDevice): Record<string, string> {
  const timestamp = String(Date.now());
  const nonce = randomBytes(16).toString('hex');
  return {
    [HEADER_DEVICE]: device.deviceId,
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: sign(device.secret, device.deviceId, timestamp, nonce),
  };
}

describe('relay URL rules', () => {
  it('allows wss origins and ws only to 127.0.0.1', () => {
    assert.equal(relayUrlProblem('wss://relay.vigyl.dev'), undefined);
    assert.equal(relayUrlProblem('ws://127.0.0.1:9000'), undefined);
    assert.match(String(relayUrlProblem('ws://relay.vigyl.dev')), /wss/);
    assert.match(String(relayUrlProblem('wss://relay.vigyl.dev/?room=x')), /query/);
    assert.match(String(relayUrlProblem('wss://relay.vigyl.dev/connect')), /origin/);
  });

  it('refuses to construct a client for a plain ws:// relay elsewhere', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-relay-url-'));
    try {
      assert.throws(() => new RelayClient({
        url: 'ws://relay.example',
        stateDir: dir,
        server: { admitRelayed: () => false },
        credentials: async () => { throw new Error('unused'); },
      }), /wss/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('room key and client credentials', () => {
  it('keeps the key owner-only and stable, and its credential verifies with the public key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-relay-key-'));
    try {
      const key = loadOrCreateRelayKey(dir);
      const again = loadOrCreateRelayKey(dir);
      assert.equal(again.publicKey, key.publicKey);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(path.join(dir, 'relay-key.pem')).mode & 0o777, 0o600);
      }
      const { credential, expiresAt } = mintClientCredential(key, 'room_abcdefgh', 'device_one', { ttlMs: 60_000 });
      const [payload, signature] = credential.split('.');
      const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as Record<string, unknown>;
      assert.deepEqual({ ...claims, exp: undefined }, { v: 1, room: 'room_abcdefgh', role: 'client', sub: 'device_one', exp: undefined });
      assert.ok(expiresAt > Date.now());
      const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey }, format: 'jwk' });
      assert.ok(edVerify(null, Buffer.from(CLIENT_SIGNING_PREFIX + payload, 'utf8'), publicKey, Buffer.from(signature!, 'base64url')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses only a complete auth frame', () => {
    const headers = { [HEADER_DEVICE]: 'd1d1', [HEADER_TIMESTAMP]: '1', [HEADER_NONCE]: 'abcdefgh', [HEADER_SIGNATURE]: 'ff' };
    assert.deepEqual(parseRelayAuthFrame(JSON.stringify({ type: 'auth', headers })), headers);
    assert.equal(parseRelayAuthFrame(JSON.stringify({ type: 'auth', headers: { ...headers, [HEADER_NONCE]: undefined } })), undefined);
    assert.equal(parseRelayAuthFrame(JSON.stringify({ type: 'command', headers })), undefined);
  });
});

describe('RelayClient against a stand-in relay', () => {
  const room = 'room_' + randomBytes(6).toString('hex');
  let dir = '';
  let relay: FakeRelay;
  let server: VigylWebSocketServer;
  let client: RelayClient;
  let daemon: ReturnType<typeof fakeDaemon>;
  let device: AuthorizedDevice;
  let other: AuthorizedDevice;
  let issued = 0;

  async function setUp(credentialLifeMs = 60 * 60 * 1000): Promise<void> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-relay-client-'));
    device = { deviceId: 'phone_' + randomBytes(4).toString('hex'), secret: randomBytes(32).toString('hex') };
    other = { deviceId: 'other_' + randomBytes(4).toString('hex'), secret: randomBytes(32).toString('hex') };
    relay = new FakeRelay(room);
    await relay.start();
    daemon = fakeDaemon();
    server = new VigylWebSocketServer(daemon, {
      workspaceRoot: dir,
      listen: false,
      devices: new Map([[device.deviceId, device], [other.deviceId, other]]),
      keepaliveMs: 60_000,
      relay: { grantFor: (deviceId) => client.grantFor(deviceId) },
    });
    await server.start();
    issued = 0;
    client = new RelayClient({
      url: 'ws://127.0.0.1:' + relay.port,
      stateDir: path.join(dir, '.vigyl'),
      server,
      credentials: async (): Promise<ServerCredential> => {
        issued++;
        return { credential: 'c'.repeat(20) + issued + '.' + 's'.repeat(20), room, expiresAt: Date.now() + credentialLifeMs };
      },
      minBackoffMs: 20,
      maxBackoffMs: 50,
    });
    client.start();
    await waitFor(() => client.state.state === 'connected', 'relay connected');
  }

  afterEach(async () => {
    await client?.stop();
    await server?.stop();
    await relay?.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  after(() => undefined);

  /** Open a channel as the relay would, authenticate, and return the phone's session. */
  async function phone(channel: string, as: AuthorizedDevice, sub = as.deviceId): Promise<E2ESession | undefined> {
    relay.toDaemon({ t: 'open', c: channel, sub });
    const headers = handshake(as);
    relay.toDaemon({ t: 'msg', c: channel, d: JSON.stringify({ type: 'auth', headers }) });
    await waitFor(() => relay.messages(channel).length > 0 || relay.fromDaemon.some((f) => f['t'] === 'close' && f['c'] === channel), 'daemon answer');
    const first = relay.messages(channel)[0];
    if (first === undefined) return undefined;
    const serverNonce = parseE2EInit(first);
    assert.ok(serverNonce, 'first frame is the e2e init');
    return E2ESession.fromHandshake({
      secret: as.secret,
      deviceId: as.deviceId,
      timestamp: headers[HEADER_TIMESTAMP]!,
      clientNonce: headers[HEADER_NONCE]!,
      serverNonce,
    }, 'client');
  }

  it('dials out with the credential in the Authorization header, never the query string', async () => {
    await setUp();
    assert.equal(relay.upgrades.length, 1);
    assert.equal(relay.upgrades[0]!.url, '/connect');
    assert.match(String(relay.upgrades[0]!.authorization), /^Bearer c+1[.]s+$/);
    assert.equal(readRelayState(path.join(dir, '.vigyl'))?.state, 'connected');
  });

  it('serves a relayed phone through the same handlers, encrypted both ways', async () => {
    await setUp();
    const session = await phone('chan_00000001', device);
    assert.ok(session);
    await waitFor(() => relay.messages('chan_00000001').length >= 2, 'hello');
    const frames = relay.messages('chan_00000001');
    const hello = JSON.parse(session.open(frames[1]!)) as { type: string };
    assert.equal(hello.type, 'hello');

    const command = JSON.stringify({ id: 'r1', type: 'command', payload: { text: 'echo RELAY-SECRET-MARKER' } });
    relay.toDaemon({ t: 'msg', c: 'chan_00000001', d: session.seal(command) });
    await waitFor(() => daemon.commands.length === 1, 'command reached the daemon');
    assert.equal(daemon.commands[0], 'echo RELAY-SECRET-MARKER');
    await waitFor(() => relay.messages('chan_00000001').some((d) => {
      try { return (JSON.parse(session.open(d)) as { id?: string }).id === 'r1'; } catch { return false; }
    }), 'reply');
    // Nothing the daemon sent the relay carries the command in the clear.
    assert.ok(!JSON.stringify(relay.fromDaemon).includes('RELAY-SECRET-MARKER'));
  });

  it('answers /relay with a client credential for the asking device', async () => {
    await setUp();
    const session = await phone('chan_00000002', device);
    assert.ok(session);
    relay.toDaemon({ t: 'msg', c: 'chan_00000002', d: session.seal(JSON.stringify({ id: 'g1', type: 'command', payload: { text: '/relay' } })) });
    let grant: Record<string, unknown> | undefined;
    await waitFor(() => {
      for (const d of relay.messages('chan_00000002')) {
        try {
          const event = JSON.parse(session.open(d)) as { id: string; payload: { data?: Record<string, unknown> } };
          if (event.id === 'g1') grant = event.payload.data;
        } catch { /* already opened */ }
      }
      return grant !== undefined;
    }, '/relay reply');
    assert.equal(grant!['status'], 'relay');
    assert.equal(grant!['serverId'], room);
    const claims = JSON.parse(Buffer.from(String(grant!['credential']).split('.')[0]!, 'base64url').toString('utf8')) as { sub: string };
    assert.equal(claims.sub, device.deviceId);
    assert.equal(daemon.commands.length, 0, '/relay never reaches the command runner');
  });

  it('refuses a forged handshake and a credential issued to another device', async () => {
    await setUp();
    const forged = { ...device, secret: randomBytes(32).toString('hex') };
    assert.equal(await phone('chan_00000003', forged, device.deviceId), undefined);
    assert.ok(relay.fromDaemon.some((f) => f['t'] === 'close' && f['c'] === 'chan_00000003' && f['code'] === 4001));
    // A real device signing, but the relay credential said someone else.
    assert.equal(await phone('chan_00000004', other, device.deviceId), undefined);
    assert.ok(relay.fromDaemon.some((f) => f['t'] === 'close' && f['c'] === 'chan_00000004' && f['code'] === 4001));
  });

  it('closes a channel that sends a plaintext or tampered frame after the handshake', async () => {
    await setUp();
    const session = await phone('chan_00000005', device);
    assert.ok(session);
    relay.toDaemon({ t: 'msg', c: 'chan_00000005', d: JSON.stringify({ id: 'p1', type: 'command', payload: { text: 'ls' } }) });
    await waitFor(() => relay.fromDaemon.some((f) => f['t'] === 'close' && f['c'] === 'chan_00000005' && f['code'] === 4002), 'closed');
    assert.equal(daemon.commands.length, 0);
  });

  it('reconnects after the relay drops, with a fresh credential', async () => {
    await setUp();
    relay.daemon?.terminate();
    await waitFor(() => relay.upgrades.length === 2, 'reconnect');
    await waitFor(() => client.state.state === 'connected', 'connected again');
    assert.match(String(relay.upgrades[1]!.authorization), /^Bearer c+2[.]/);
  });

  it('refreshes the credential over the open connection before it expires', async () => {
    await setUp(8_000);
    await waitFor(() => relay.fromDaemon.some((f) => f['t'] === 'refresh'), 'refresh', 9_000);
    assert.equal(relay.upgrades.length, 1, 'no reconnect needed');
  });
});

describe('the relay image limit (feature 164)', () => {
  it('a command frame with the largest relayed image and the longest note, sealed, fits the relay frame with room for its wrapper', () => {
    const session = E2ESession.fromHandshake({
      secret: randomBytes(32).toString('hex'),
      deviceId: 'phone_limit',
      timestamp: String(Date.now()),
      clientNonce: randomBytes(16).toString('hex'),
      serverNonce: randomBytes(32).toString('base64url'),
    }, 'client');
    // A three-byte character in every place of the note: the worst case in UTF-8.
    const note = String.fromCharCode(0x20ac).repeat(MAX_IMAGE_NOTE_CHARS);
    const frame = JSON.stringify({ id: 'x'.repeat(64), type: 'command', payload: { text: note, image: { mime: 'image/jpeg', data: 'A'.repeat(maxBase64Chars(RELAY_MAX_IMAGE_BYTES)) } } });
    const sealed = session.seal(frame);
    // packages/relay keeps 1024 bytes of every frame for its own wrapper.
    assert.ok(Buffer.byteLength(sealed) <= RELAY_MAX_FRAME_BYTES - 1024, 'sealed ' + Buffer.byteLength(sealed) + ' bytes');
  });
});
