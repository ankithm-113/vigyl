import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadOrCreateRelayKey, mintClientCredential, type RelayKey } from '@vigylx/daemon';
import { issueServerCredential } from '@vigylx/billing-server/dist/relay';
import { FRAME_TOO_LARGE_REASON, RelayServer, WRAP_OVERHEAD_BYTES, type RelayServerOptions } from './server';
import { optionsFromEnv } from './index';
import { closed, dial, nextMessage, opened, signingKey, waitFor } from './test-helpers';

function roomKey(): RelayKey {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-relay-srv-'));
  try {
    return loadOrCreateRelayKey(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function relay(t: TestContext, options: Partial<RelayServerOptions> = {}) {
  const seen: Array<{ from: string; data: Buffer }> = [];
  const logs: string[] = [];
  const server = new RelayServer({
    signingKey, host: '127.0.0.1', port: 0, pingMs: 60_000,
    log: (event, fields) => logs.push(event + ' ' + JSON.stringify(fields ?? {})),
    inspect: (from, data) => seen.push({ from, data }),
    ...options,
  });
  const port = await server.listen();
  t.after(() => server.close());
  const url = 'ws://127.0.0.1:' + port + '/connect';
  return { server, port, url, seen, logs };
}

function room(): string {
  return 'room_' + randomBytes(6).toString('hex');
}

/** A daemon's side: a server socket in its room, ready. */
async function daemonIn(url: string, id: string, key: RelayKey) {
  const { credential } = issueServerCredential(signingKey, id, key.publicKey, Date.now());
  const socket = opened(await dial(url, { headers: { Authorization: 'Bearer ' + credential } }));
  const ready = JSON.parse(await nextMessage(socket)) as { t: string; room: string };
  assert.deepEqual(ready, { t: 'ready', room: id });
  return socket;
}

test('/health answers ok and nothing about rooms', async t => {
  const r = await relay(t);
  const key = roomKey();
  await daemonIn(r.url, room(), key);
  const response = await fetch('http://127.0.0.1:' + r.port + '/health');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test('a query string is refused even with a valid credential in the header', async t => {
  const r = await relay(t);
  const key = roomKey();
  const { credential } = issueServerCredential(signingKey, room(), key.publicKey, Date.now());
  assert.deepEqual(await dial(r.url + '?room=x&token=' + credential), { status: 400 });
  assert.deepEqual(await dial(r.url + '?x=1', { headers: { Authorization: 'Bearer ' + credential } }), { status: 400 });
  assert.equal(r.server.roomCount, 0);
});

test('missing, forged and expired server credentials are refused', async t => {
  const r = await relay(t);
  const key = roomKey();
  assert.deepEqual(await dial(r.url), { status: 401 });
  const forged = issueServerCredential(randomBytes(32).toString('hex'), room(), key.publicKey, Date.now()).credential;
  assert.deepEqual(await dial(r.url, { headers: { Authorization: 'Bearer ' + forged } }), { status: 401 });
  const expired = issueServerCredential(signingKey, room(), key.publicKey, Date.now() - 60_000, 1_000).credential;
  assert.deepEqual(await dial(r.url, { headers: { Authorization: 'Bearer ' + expired } }), { status: 401 });
  assert.deepEqual(await dial('ws://127.0.0.1:' + r.port + '/other'), { status: 404 });
});

test('a phone joins only the room its daemon signed it into', async t => {
  const r = await relay(t);
  const keyA = roomKey();
  const keyB = roomKey();
  const roomA = room();
  const roomB = room();
  const daemonA = await daemonIn(r.url, roomA, keyA);
  await daemonIn(r.url, roomB, keyB);

  // Signed by B's key but naming room A: refused (A's key is the only one for A).
  const crossSigned = mintClientCredential(keyB, roomA, 'phone_one').credential;
  assert.deepEqual(await dial(r.url, { headers: { Authorization: 'Bearer ' + crossSigned } }), { status: 401 });
  // A real credential for room B cannot be used to reach room A, and goes to B.
  const forA = mintClientCredential(keyA, roomA, 'phone_one').credential;
  const phone = opened(await dial(r.url, { headers: { Authorization: 'Bearer ' + forA } }));
  const open = JSON.parse(await nextMessage(daemonA)) as { t: string; c: string; sub: string };
  assert.equal(open.t, 'open');
  assert.equal(open.sub, 'phone_one');

  // Frames go through unchanged, both ways.
  phone.send('{"v":1,"n":"x","c":"y"}');
  assert.deepEqual(JSON.parse(await nextMessage(daemonA)), { t: 'msg', c: open.c, d: '{"v":1,"n":"x","c":"y"}' });
  daemonA.send(JSON.stringify({ t: 'msg', c: open.c, d: 'to the phone' }));
  assert.equal(await nextMessage(phone), 'to the phone');

  // Expired client credentials and those for a room with no server are refused.
  const expired = mintClientCredential(keyA, roomA, 'phone_one', { ttlMs: -60_000 }).credential;
  assert.deepEqual(await dial(r.url, { headers: { Authorization: 'Bearer ' + expired } }), { status: 401 });
  const keyC = roomKey();
  const noServer = mintClientCredential(keyC, room(), 'phone_one').credential;
  assert.deepEqual(await dial(r.url, { headers: { Authorization: 'Bearer ' + noServer } }), { status: 401 });

  // The daemon closing the phone's channel closes the phone with that code.
  const done = closed(phone);
  daemonA.send(JSON.stringify({ t: 'close', c: open.c, code: 4001 }));
  assert.equal((await done).code, 4001);
});

test('a credential in the Sec-WebSocket-Protocol header works too', async t => {
  const r = await relay(t);
  const key = roomKey();
  const id = room();
  await daemonIn(r.url, id, key);
  const credential = mintClientCredential(key, id, 'phone_one').credential;
  const phone = opened(await dial(r.url, { protocols: ['vigyl-relay', 'bearer.' + credential] }));
  assert.equal(phone.protocol, 'vigyl-relay');
});

test('per-room and per-IP caps', async t => {
  const r = await relay(t, { maxClientsPerRoom: 2, maxConnectionsPerIp: 4 });
  const key = roomKey();
  const id = room();
  await daemonIn(r.url, id, key);
  const credential = mintClientCredential(key, id, 'phone_one').credential;
  const auth = { headers: { Authorization: 'Bearer ' + credential } };
  opened(await dial(r.url, auth));
  opened(await dial(r.url, auth));
  assert.deepEqual(await dial(r.url, auth), { status: 429 }, 'room full');
  // Three sockets from 127.0.0.1 so far; a fourth (another room's daemon) is allowed, a fifth not.
  await daemonIn(r.url, room(), roomKey());
  const extra = issueServerCredential(signingKey, room(), roomKey().publicKey, Date.now()).credential;
  assert.deepEqual(await dial(r.url, { headers: { Authorization: 'Bearer ' + extra } }), { status: 429 }, 'ip cap');
});

test('frames over the size cap and binary frames close the phone', async t => {
  const r = await relay(t, { maxFrameBytes: 1024 });
  const key = roomKey();
  const id = room();
  const daemon = await daemonIn(r.url, id, key);
  const credential = mintClientCredential(key, id, 'phone_one').credential;
  const phone = opened(await dial(r.url, { headers: { Authorization: 'Bearer ' + credential } }));
  await nextMessage(daemon);
  const done = closed(phone);
  phone.send('x'.repeat(2048));
  assert.equal((await done).code, 1009);

  const second = opened(await dial(r.url, { headers: { Authorization: 'Bearer ' + credential } }));
  const doneBinary = closed(second);
  second.send(Buffer.from([1, 2, 3]));
  assert.equal((await doneBinary).code, 1003);
});

test('a frame that fits after wrapping reaches the daemon; one that would not closes only that phone', async t => {
  const cap = 8192;
  const r = await relay(t, { maxFrameBytes: cap });
  const key = roomKey();
  const id = room();
  const daemon = await daemonIn(r.url, id, key);
  const credential = mintClientCredential(key, id, 'phone_one').credential;
  const phone = opened(await dial(r.url, { headers: { Authorization: 'Bearer ' + credential } }));
  assert.equal(JSON.parse(await nextMessage(daemon)).t, 'open');

  // Carried: the largest frame the relay accepts, wrapped, is still under the cap the daemon holds to.
  const fits = 'y'.repeat(cap - WRAP_OVERHEAD_BYTES);
  phone.send(fits);
  const wrapped = await nextMessage(daemon);
  assert.equal(JSON.parse(wrapped).d, fits);
  assert.ok(Buffer.byteLength(wrapped) <= cap, 'the wrapped frame fits the daemon socket');

  // Refused: under the socket cap, but too big once wrapped. The phone hears why; the daemon stays.
  const done = closed(phone);
  phone.send('z'.repeat(cap - 100));
  const close = await done;
  assert.equal(close.code, 1009);
  assert.equal(close.reason, FRAME_TOO_LARGE_REASON);
  assert.ok(r.logs.some((line) => line.includes('frame_too_large')));
  assert.equal(daemon.readyState, 1, 'the room is still open');
  const second = opened(await dial(r.url, { headers: { Authorization: 'Bearer ' + credential } }));
  for (;;) {
    const frame = JSON.parse(await nextMessage(daemon)) as { t: string; d?: string };
    if (frame.t === 'open') break;
  }
  second.send('after');
  for (;;) {
    const frame = JSON.parse(await nextMessage(daemon)) as { t: string; d?: string };
    if (frame.t === 'msg') {
      assert.equal(frame.d, 'after');
      break;
    }
  }
});

test('idle phones are closed; a dead daemon is dropped with its phones', async t => {
  const r = await relay(t, { pingMs: 100, idleMs: 150 });
  const key = roomKey();
  const id = room();
  const daemon = await daemonIn(r.url, id, key);
  const credential = mintClientCredential(key, id, 'phone_one').credential;
  const phone = opened(await dial(r.url, { headers: { Authorization: 'Bearer ' + credential } }));
  assert.equal((await closed(phone)).code, 4000);
  const phone2 = opened(await dial(r.url, { headers: { Authorization: 'Bearer ' + credential } }));
  const gone = closed(phone2);
  daemon.terminate();
  assert.equal((await gone).code, 1012);
  await waitFor(() => r.server.roomCount === 0, 'room dropped');
});

test('the server credential is refreshed over the connection; a bad refresh closes it', async t => {
  const r = await relay(t);
  const key = roomKey();
  const id = room();
  const daemon = await daemonIn(r.url, id, key);
  const fresh = issueServerCredential(signingKey, id, key.publicKey, Date.now());
  daemon.send(JSON.stringify({ t: 'refresh', credential: fresh.credential }));
  assert.equal((JSON.parse(await nextMessage(daemon)) as { t: string }).t, 'refreshed');
  const otherRoom = issueServerCredential(signingKey, room(), key.publicKey, Date.now());
  const done = closed(daemon);
  daemon.send(JSON.stringify({ t: 'refresh', credential: otherRoom.credential }));
  assert.equal((await done).code, 4001);
});

test('a second daemon for the same room replaces the first', async t => {
  const r = await relay(t);
  const key = roomKey();
  const id = room();
  const first = await daemonIn(r.url, id, key);
  const done = closed(first);
  await daemonIn(r.url, id, key);
  assert.equal((await done).code, 4009);
  assert.equal(r.server.roomCount, 1);
});

test('logs never carry frame contents or credentials', async t => {
  const r = await relay(t);
  const key = roomKey();
  const id = room();
  const daemon = await daemonIn(r.url, id, key);
  const credential = mintClientCredential(key, id, 'phone_one').credential;
  const phone = opened(await dial(r.url, { headers: { Authorization: 'Bearer ' + credential } }));
  await nextMessage(daemon);
  phone.send('FRAME-CONTENT-MARKER');
  await nextMessage(daemon);
  await dial(r.url + '?token=' + credential);
  const all = r.logs.join(' ');
  assert.ok(!all.includes('FRAME-CONTENT-MARKER'));
  assert.ok(!all.includes(credential.slice(0, 20)));
  assert.ok(!all.includes(id), 'room ids are shortened in logs');
});

test('settings from the environment', () => {
  assert.throws(() => optionsFromEnv({}), /RELAY_SIGNING_KEY/);
  assert.throws(() => optionsFromEnv({ RELAY_SIGNING_KEY: 'short' }), /RELAY_SIGNING_KEY/);
  const options = optionsFromEnv({ RELAY_SIGNING_KEY: signingKey, PORT: '9001', TRUST_PROXY: '1', MAX_CLIENTS_PER_ROOM: '4' });
  assert.equal(options.port, 9001);
  assert.equal(options.trustProxy, true);
  assert.equal(options.maxClientsPerRoom, 4);
  assert.throws(() => optionsFromEnv({ RELAY_SIGNING_KEY: signingKey, PORT: 'abc' }), /PORT/);
});
