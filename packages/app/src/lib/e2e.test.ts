import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { E2ESession, deriveSessionKeys as daemonKeys, makeServerNonce } from '@vigylx/daemon';
import { AppE2ESession, E2EError, deriveSessionKeys, fromBase64, toBase64, utf8Decode } from './e2e';
import { nodeAead } from './nodeAead.test';

// The app's envelope against the daemon's own implementation, not a copy.

function facts() {
  return {
    secret: randomBytes(32).toString('hex'),
    deviceId: 'dev_' + randomBytes(6).toString('hex'),
    timestamp: String(Date.now()),
    clientNonce: randomBytes(16).toString('hex'),
    serverNonce: makeServerNonce(),
  };
}

async function refused(promise: Promise<unknown>, reason: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => err instanceof E2EError && err.reason === reason);
}

test('the app derives the same keys as the daemon', () => {
  const f = facts();
  const app = deriveSessionKeys(f);
  const daemon = daemonKeys(f);
  assert.deepEqual(Buffer.from(app.clientToServer), daemon.clientToServer);
  assert.deepEqual(Buffer.from(app.serverToClient), daemon.serverToClient);
});

test('app and daemon round-trip both ways, including non-ASCII text', async () => {
  const f = facts();
  const app = new AppE2ESession(f, nodeAead);
  const daemon = E2ESession.fromHandshake(f, 'server');
  const command = JSON.stringify({ id: 'a', type: 'command', payload: { text: 'echo héllo ✓ 𝄞 MARKER' } });
  const sealed = await app.seal(command);
  assert.ok(!sealed.includes('MARKER'));
  assert.equal(daemon.open(sealed), command);
  const reply = JSON.stringify({ id: 'a', type: 'success', payload: { message: 'ok ✓' } });
  assert.equal(await app.open(daemon.seal(reply)), reply);
});

test('tampered, replayed, reflected and wrongly keyed frames are refused', async () => {
  const f = facts();
  const app = new AppE2ESession(f, nodeAead);
  const daemon = E2ESession.fromHandshake(f, 'server');
  const frame = daemon.seal('{"id":"x","type":"ping","payload":{}}');
  const envelope = JSON.parse(frame) as { v: number; n: string; c: string };
  const body = Buffer.from(envelope.c, 'base64');
  body[2] = body[2]! ^ 1;
  await refused(app.open(JSON.stringify({ ...envelope, c: body.toString('base64') })), 'auth');
  assert.equal(await app.open(frame), '{"id":"x","type":"ping","payload":{}}');
  await refused(app.open(frame), 'replay');
  // The app's own frame, reflected back by a relay: wrong direction.
  await refused(app.open(await app.seal('mine')), 'nonce');
  const stranger = new AppE2ESession({ ...f, secret: randomBytes(32).toString('hex') }, nodeAead);
  await refused(stranger.open(daemon.seal('for the real device')), 'auth');
  await refused(app.open('{"id":"1","type":"success","payload":{"message":"plaintext"}}'), 'malformed');
});

test('frames far behind the window are refused, recent out-of-order ones accepted', async () => {
  const f = facts();
  const app = new AppE2ESession(f, nodeAead);
  const daemon = E2ESession.fromHandshake(f, 'server');
  const frames = Array.from({ length: 40 }, (_, i) => daemon.seal('f' + i));
  assert.equal(await app.open(frames[39]!), 'f39');
  assert.equal(await app.open(frames[20]!), 'f20');
  await refused(app.open(frames[5]!), 'replay');
});

test('base64 and UTF-8 helpers match Node', () => {
  for (let n = 0; n < 20; n++) {
    const bytes = new Uint8Array(randomBytes(n));
    assert.equal(toBase64(bytes), Buffer.from(bytes).toString('base64'));
    assert.deepEqual(fromBase64(Buffer.from(bytes).toString('base64')), bytes);
  }
  assert.equal(fromBase64('AQJ='), undefined, 'non-canonical');
  assert.equal(fromBase64('A-I='), undefined);
  const text = 'a é ✓ 𝄞';
  assert.equal(utf8Decode(new Uint8Array(Buffer.from(text, 'utf8'))), text);
  assert.throws(() => utf8Decode(new Uint8Array([0xe2, 0x9c])), E2EError);
});
