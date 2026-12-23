import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, type WebSocketServer } from 'ws';
import { VigylWebSocketServer, addDevice, type WsServerOptions } from '@vigylx/daemon';
import { HEADER_NONCE } from './auth';
import { VIGYLWSClient, parseServerEvent, type ClientOptions, type WSEvent, type SocketLike } from './wsClient';

const nodeRandom = (length: number) => new Uint8Array(randomBytes(length));
const TIMEOUT = 8000;
const approvalId = 'approval-1';

async function fixture(t: TestContext, keepaliveMs = 30_000) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-app-test-'));
  const device = await addDevice(root);
  const options: WsServerOptions = { workspaceRoot: root, port: 0, keepaliveMs };
  const server = new VigylWebSocketServer({
    async handleCommand(text, progress) {
      progress('Working on ' + text);
      if (text === 'needs approval') {
        return { status: 'approval_required', approvalId, description: 'Confirm test operation', reasons: ['Test'], expiresAt: Date.now() + 60_000 };
      }
      if (text === 'wait') return new Promise(() => {});
      await sleep(text === 'slow' ? 30 : 1);
      return { status: 'completed', description: text };
    },
    async approve(id, progress) {
      assert.equal(id, approvalId);
      progress('Approved');
      return { status: 'completed', description: 'Approved operation' };
    },
    deny(id) { return id === approvalId; },
  }, options);
  let started = false;
  const clients: VIGYLWSClient[] = [];
  t.after(async () => {
    for (const client of clients) client.disconnect();
    if (started) await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  const port = await server.start();
  started = true;
  options.port = port;
  const workspace = { id: 'test', name: 'Test', host: '127.0.0.1', port, deviceId: device.deviceId };
  const nonces: string[] = [];
  class RecordingSocket extends WebSocket {
    constructor(url: string, protocols: undefined, config: { headers: Record<string, string> }) {
      super(url, protocols, config);
      nonces.push(config.headers[HEADER_NONCE]!);
    }
  }
  function client(overrides: Partial<ClientOptions> = {}) {
    const value = new VIGYLWSClient(workspace, {
      getCredentials: async () => device,
      randomBytes: nodeRandom,
      WebSocketImpl: RecordingSocket,
      ...overrides,
    });
    clients.push(value);
    return value;
  }
  // Inspect the real server's transport to inject test-only incoming frames and
  // observe the application-level pong independently of ws's automatic pong.
  function transport(): WebSocketServer {
    return (server as unknown as { wss: WebSocketServer }).wss;
  }
  return { server, client, device, nonces, transport, restart: async () => {
    await server.stop();
    started = false;
    await server.start();
    started = true;
  } };
}

test('real daemon: authentication, hello, progress and terminal events route by request id', { timeout: TIMEOUT }, async t => {
  const f = await fixture(t);
  const client = f.client();
  const events: WSEvent[] = [];
  client.on('event', e => events.push(e));
  await client.connect();
  assert.equal(client.connected, true);
  assert.equal(events[0]?.type, 'hello');
  const slow = client.command('slow').result;
  const fast = client.command('fast').result;
  const [a, b] = await Promise.all([slow, fast]);
  assert.equal(a.type, 'success');
  assert.equal(a.payload.message, 'slow');
  assert.equal(b.payload.message, 'fast');
  assert.notEqual(a.id, b.id);
  for (const result of [a, b]) {
    const progress = events.find(e => e.type === 'progress' && e.id === result.id);
    assert.ok(progress && progress.type === 'progress');
    assert.equal(progress.payload.message, 'Working on ' + result.payload.message);
  }
});

test('real daemon: wrong secret emits unauthorized and never retries', { timeout: TIMEOUT }, async t => {
  const f = await fixture(t);
  const client = f.client({ getCredentials: async () => ({ ...f.device, secret: 'wrong-test-secret' }) });
  let refusals = 0;
  client.on('unauthorized', () => refusals++);
  await assert.rejects(client.connect(), /Unauthorized/);
  await sleep(1300);
  assert.equal(refusals, 1);
  assert.equal(f.nonces.length, 1);
  assert.equal(client.connected, false);
});

test('real daemon: approval and denial use the supplied approval id', { timeout: TIMEOUT }, async t => {
  const f = await fixture(t);
  const client = f.client();
  await client.connect();
  const request = await client.command('needs approval').result;
  assert.equal(request.type, 'hitl_request');
  assert.equal(request.payload.approvalId, approvalId);
  assert.deepEqual(request.payload.reasons, ['Test']);
  assert.ok(request.payload.expiresAt);
  const approved = await client.approve(request.payload.approvalId!).result;
  assert.equal(approved.type, 'success');
  assert.equal(approved.payload.message, 'Approved operation');
  assert.notEqual(approved.id, request.id);
  const second = await client.command('needs approval').result;
  const denied = await client.deny(second.payload.approvalId!).result;
  assert.equal(denied.type, 'success');
  assert.equal(denied.payload.message, 'Denied.');
  const unknown = await client.deny('unknown').result;
  assert.equal(unknown.type, 'error');
});

test('real daemon: application ping receives an application pong', { timeout: TIMEOUT }, async t => {
  const f = await fixture(t, 80);
  const client = f.client();
  const pong = new Promise<void>(resolve => {
    f.transport().on('connection', socket => {
      socket.on('message', raw => {
        const frame = JSON.parse(String(raw));
        if (frame.type === 'pong' && typeof frame.id === 'string' && frame.id) resolve();
      });
    });
  });
  await client.connect();
  await pong;
  await sleep(200);
  assert.equal(client.connected, true);
  assert.equal(f.server.connectionCount, 1);
});

test('real daemon: restart reconnects with fresh credentials and nonce; pending work rejects', { timeout: TIMEOUT }, async t => {
  const f = await fixture(t);
  let reads = 0;
  const client = f.client({ getCredentials: async () => { reads++; return f.device; } });
  await client.connect();
  const pending = assert.rejects(client.command('wait').result, /Connection closed/);
  const reconnected = new Promise<void>(resolve => client.once('connected', resolve));
  // Restart the same server instance so its nonce cache survives.
  await f.restart();
  await pending;
  await reconnected;
  assert.equal(reads, 2);
  assert.equal(f.nonces.length, 2);
  assert.notEqual(f.nonces[0], f.nonces[1]);
  assert.equal((await client.command('after restart').result).type, 'success');
});

test('real daemon: malformed and oversized frames are ignored; agent_state is accepted', { timeout: TIMEOUT }, async t => {
  const f = await fixture(t);
  const client = f.client();
  await client.connect();
  const events: WSEvent[] = [];
  client.on('event', e => events.push(e));
  const socket = [...f.transport().clients][0]!;
  for (const raw of ['bad JSON', 'null', '[]', JSON.stringify({ id: 'x', type: 'progress', payload: { message: 123 } }),
    JSON.stringify({ id: 'x', type: 'success', payload: { message: 'x'.repeat(65536) } }),
    JSON.stringify({ id: 'x', type: 'progress', payload: { message: 'x'.repeat(100) + String.fromCodePoint(0x1f600).repeat(20000) } })]) {
    socket.send(raw);
  }
  const state = { supervisor: 'routing', machinePeer: 'executing', monitor: 'watching', mcpGuy: 'idle' };
  const agent = new Promise(resolve => client.once('agent_state', resolve));
  socket.send(JSON.stringify({ id: 'agent_state', type: 'agent_state', payload: state }));
  assert.deepEqual(await agent, { id: 'agent_state', type: 'agent_state', payload: state });
  await client.command('still connected').result;
  assert.deepEqual(events.map(e => e.type), ['agent_state', 'progress', 'success']);
});

test('parser rejects bad payloads and accepts ping', () => {
  for (const event of [
    { id: '', type: 'hello', payload: { message: 'hi' } },
    { id: 'x', type: 'unknown', payload: {} },
    { id: 'x', type: 'success', payload: [] },
    { id: 'x', type: 'hitl_request', payload: { message: 'approve', approvalId: 'a', reasons: [2] } },
    { id: 'agent_state', type: 'agent_state', payload: { supervisor: 'unknown' } },
  ]) assert.equal(parseServerEvent(JSON.stringify(event)), null);
  assert.equal(parseServerEvent(new Uint8Array()), null);
  assert.deepEqual(parseServerEvent('{"id":"ping","type":"ping","payload":{}}'), { id: 'ping', type: 'ping', payload: {} });
});

test('disconnect cancels reconnect and handshake timers, including an in-flight credential lookup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const workspace = { id: 'test', name: 'Test', host: 'localhost', port: 8472, deviceId: 'device-1' };
  let reads = 0;
  let closeListener: ((event: { code: number }) => void) | undefined;
  let sockets = 0;
  class FakeSocket implements SocketLike {
    readyState = 1;
    constructor() { sockets++; }
    send() {}
    close() {}
    addEventListener(type: string, listener: ((event: { code: number }) => void) | ((event: { data: unknown }) => void) | (() => void)) {
      if (type === 'close') closeListener = listener as (event: { code: number }) => void;
    }
  }
  const client = new VIGYLWSClient(workspace, {
    getCredentials: async () => { reads++; return { deviceId: 'device-1', secret: 'test-secret' }; },
    randomBytes: nodeRandom,
    WebSocketImpl: FakeSocket,
  });
  t.after(() => client.disconnect());
  const connection = assert.rejects(client.connect(), /Connection closed/);
  await Promise.resolve();
  closeListener?.({ code: 1006 });
  await connection;
  client.disconnect();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(reads, 1);
  assert.equal(sockets, 1);

  const next = assert.rejects(client.connect(), /Disconnected/);
  client.disconnect();
  await next;
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(reads, 2);
  assert.equal(sockets, 1);
});

test('credentials that cannot be signed stop like a 4001 instead of retrying forever', async t => {
  // Found in review: a saved device id the daemon would refuse made
  // buildAuthHeaders throw on every attempt, and the client retried every
  // 30 s for ever. A bad credential will not fix itself by waiting.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const workspace = { id: 'test', name: 'Test', host: 'localhost', port: 8472, deviceId: 'device-1' };
  let reads = 0;
  let sockets = 0;
  class FakeSocket implements SocketLike {
    readyState = 1;
    constructor() { sockets++; }
    send() {}
    close() {}
    addEventListener() {}
  }
  const client = new VIGYLWSClient(workspace, {
    getCredentials: async () => { reads++; return { deviceId: 'not a valid id', secret: 'test-secret' }; },
    randomBytes: nodeRandom,
    WebSocketImpl: FakeSocket,
  });
  t.after(() => client.disconnect());
  let unauthorized = 0;
  client.on('unauthorized', () => { unauthorized++; });
  await assert.rejects(client.connect(), /Unauthorized/);
  t.mock.timers.tick(120_000);
  await Promise.resolve();
  assert.equal(unauthorized, 1);
  assert.equal(reads, 1);
  assert.equal(sockets, 0);
});

test('hitl_request carries the exact command that will run, and a non-string command is refused', () => {
  const base = { id: 'r1', type: 'hitl_request', payload: { message: 'Clean', approvalId: 'a1', reasons: [] as string[] } };
  const ok = parseServerEvent(JSON.stringify({ ...base, payload: { ...base.payload, command: 'rm -rf build' } }));
  assert.equal(ok?.type === 'hitl_request' ? ok.payload.command : undefined, 'rm -rf build');
  assert.equal(parseServerEvent(JSON.stringify({ ...base, payload: { ...base.payload, command: 42 } })), null);
  assert.notEqual(parseServerEvent(JSON.stringify(base)), null);
});

test('on-call attribution is absent or a complete, strictly typed pair', () => {
  const parse = (extra: object) => parseServerEvent(JSON.stringify({
    id: 'request', type: 'hitl_request', payload: { message: 'Check', approvalId, reasons: [], ...extra },
  }));
  const name = 'a'.repeat(63) + '📱';
  const ok = parse({ onCall: true, requestedBy: name });
  assert.equal(ok?.type === 'hitl_request' && ok.payload.requestedBy, name);
  assert.ok(parse({}));
  for (const bad of [{ onCall: true }, { requestedBy: 'Kai' }, { onCall: 'true', requestedBy: 'Kai' },
    { onCall: false, requestedBy: 'Kai' }, { onCall: true, requestedBy: 1 }, { onCall: true, requestedBy: '' },
    { onCall: true, requestedBy: 'Kai' + String.fromCharCode(10) + 'Team' },
    { onCall: true, requestedBy: 'a'.repeat(65) }]) assert.equal(parse(bad), null);
});

test('the request id is handed out before the frame is sent', async t => {
  // Found in review: ids were private, so the command store could not
  // register an entry before its progress arrived.
  const workspace = { id: 'test', name: 'Test', host: 'localhost', port: 8472, deviceId: 'device-1' };
  const order: string[] = [];
  let messageListener: ((event: { data: unknown }) => void) | undefined;
  class FakeSocket implements SocketLike {
    readyState = 1;
    send(data: string) { order.push('sent ' + (JSON.parse(data) as { id: string }).id); }
    close() {}
    addEventListener(type: string, listener: ((event: { data: unknown }) => void) | ((event: { code: number }) => void) | (() => void)) {
      if (type === 'message') messageListener = listener as (event: { data: unknown }) => void;
    }
  }
  const client = new VIGYLWSClient(workspace, {
    getCredentials: async () => ({ deviceId: 'device-1', secret: 'test-secret' }),
    randomBytes: nodeRandom,
    WebSocketImpl: FakeSocket,
  });
  t.after(() => client.disconnect());
  const connected = client.connect();
  await new Promise(resolve => setImmediate(resolve));
  messageListener?.({ data: JSON.stringify({ id: 'system', type: 'hello', payload: { message: 'hi', serverTime: 1 } }) });
  await connected;

  const { id, result } = client.command('build', registered => { order.push('registered ' + registered); });
  assert.deepEqual(order, ['registered ' + id, 'sent ' + id]);
  // An unrelated forwarded approval must not settle the local command.
  messageListener?.({ data: JSON.stringify({ id, type: 'hitl_request',
    payload: { message: 'Check', approvalId, reasons: [], onCall: true, requestedBy: 'Kai' } }) });
  messageListener?.({ data: JSON.stringify({ id, type: 'success', payload: { message: 'done' } }) });
  assert.equal((await result).type, 'success');

  const approve = client.approve('approval-9', registered => { order.push('approve registered ' + registered); });
  assert.equal(order.at(-2), 'approve registered ' + approve.id);
  assert.equal(order.at(-1), 'sent ' + approve.id);
  messageListener?.({ data: JSON.stringify({ id: approve.id, type: 'success', payload: { message: 'ok' } }) });
  await approve.result;

  // If registering fails, nothing is sent.
  const before = order.length;
  assert.throws(() => client.deny('approval-9', () => { throw new Error('store full'); }), /store full/);
  assert.equal(order.length, before);
});

test('sending while not connected fails immediately, before anything is registered', () => {
  const workspace = { id: 'test', name: 'Test', host: 'localhost', port: 8472, deviceId: 'device-1' };
  const client = new VIGYLWSClient(workspace, {
    getCredentials: async () => null,
    randomBytes: nodeRandom,
  });
  let registered = false;
  assert.throws(() => client.command('build', () => { registered = true; }), /Not connected/);
  assert.equal(registered, false);
});

test('hello carries the daemon clock; a non-number serverTime is refused', () => {
  const hello = parseServerEvent(JSON.stringify({ id: 'system', type: 'hello', payload: { message: 'hi', serverTime: 1764566400000 } }));
  assert.equal(hello?.type === 'hello' ? hello.payload.serverTime : undefined, 1764566400000);
  assert.equal(parseServerEvent(JSON.stringify({ id: 'system', type: 'hello', payload: { message: 'hi', serverTime: 'noon' } })), null);
});
