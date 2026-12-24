import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  E2EError,
  E2ESession,
  REPLAY_WINDOW,
  decodeBase64,
  deriveSessionKeys,
  e2eInitFrame,
  frameNonce,
  makeServerNonce,
  nonceCounter,
  parseE2EInit,
  type HandshakeFacts,
} from './e2e';

function facts(overrides: Partial<HandshakeFacts> = {}): HandshakeFacts {
  return {
    // Built at run time: no secret-shaped literal in the source.
    secret: randomBytes(32).toString('hex'),
    deviceId: 'dev_' + randomBytes(6).toString('hex'),
    timestamp: String(Date.now()),
    clientNonce: randomBytes(16).toString('hex'),
    serverNonce: makeServerNonce(),
    ...overrides,
  };
}

function pair(f: HandshakeFacts = facts()): { client: E2ESession; server: E2ESession } {
  return { client: E2ESession.fromHandshake(f, 'client'), server: E2ESession.fromHandshake(f, 'server') };
}

function refused(fn: () => unknown, reason: string): void {
  assert.throws(fn, (err: unknown) => err instanceof E2EError && err.reason === reason);
}

describe('e2e envelope', () => {
  it('round-trips both ways, and the envelope carries no plaintext', () => {
    const { client, server } = pair();
    const command = JSON.stringify({ id: 'a1', type: 'command', payload: { text: 'echo MARKER-ROUNDTRIP' } });
    const sealed = client.seal(command);
    assert.ok(!sealed.includes('MARKER'));
    assert.deepEqual(Object.keys(JSON.parse(sealed) as object).sort(), ['c', 'n', 'v']);
    assert.equal(server.open(sealed), command);
    const reply = server.seal('{"type":"success"}');
    assert.equal(client.open(reply), '{"type":"success"}');
  });

  it('uses a separate key per direction: a frame cannot be reflected back', () => {
    const { client } = pair();
    const sealed = client.seal('hello');
    // The client's own frame, sent back to it, has the wrong direction byte.
    refused(() => client.open(sealed), 'nonce');
  });

  it('refuses a tampered ciphertext, tag or nonce', () => {
    const { client, server } = pair();
    const envelope = JSON.parse(client.seal('the real frame')) as { v: number; n: string; c: string };
    const body = Buffer.from(envelope.c, 'base64');
    body[0] = body[0]! ^ 1;
    refused(() => server.open(JSON.stringify({ ...envelope, c: body.toString('base64') })), 'auth');
    const tag = Buffer.from(envelope.c, 'base64');
    tag[tag.length - 1] = tag[tag.length - 1]! ^ 1;
    refused(() => server.open(JSON.stringify({ ...envelope, c: tag.toString('base64') })), 'auth');
    // Counter changed: still direction C, but the nonce is part of the tag.
    refused(() => server.open(JSON.stringify({ ...envelope, n: frameNonce('c2s', 7).toString('base64') })), 'auth');
    // The untouched frame still opens: a forgery did not move the window.
    assert.equal(server.open(JSON.stringify(envelope)), 'the real frame');
  });

  it('refuses a replayed frame', () => {
    const { client, server } = pair();
    const sealed = client.seal('once');
    assert.equal(server.open(sealed), 'once');
    refused(() => server.open(sealed), 'replay');
  });

  it('accepts out-of-order frames inside the window, refuses those behind it', () => {
    const { client, server } = pair();
    const frames = Array.from({ length: REPLAY_WINDOW + 5 }, (_, i) => client.seal('f' + i));
    // Deliver the newest first, then an older one inside the window.
    assert.equal(server.open(frames[REPLAY_WINDOW + 4]!), 'f' + (REPLAY_WINDOW + 4));
    assert.equal(server.open(frames[10]!), 'f10');
    refused(() => server.open(frames[10]!), 'replay');
    // Counter 4 is REPLAY_WINDOW behind the highest (36): out of the window.
    refused(() => server.open(frames[4]!), 'replay');
  });

  it('a different device key cannot decrypt', () => {
    const f = facts();
    const client = E2ESession.fromHandshake(f, 'client');
    const wrong = E2ESession.fromHandshake({ ...f, secret: randomBytes(32).toString('hex') }, 'server');
    refused(() => wrong.open(client.seal('secret stuff')), 'auth');
  });

  it('a different server nonce, client nonce or timestamp gives different keys', () => {
    const f = facts();
    const base = deriveSessionKeys(f);
    for (const change of [{ serverNonce: makeServerNonce() }, { clientNonce: randomBytes(16).toString('hex') }, { timestamp: '1' }, { deviceId: 'other_device' }]) {
      const other = deriveSessionKeys({ ...f, ...change });
      assert.notDeepEqual(other.clientToServer, base.clientToServer);
      assert.notDeepEqual(other.serverToClient, base.serverToClient);
    }
    assert.notDeepEqual(base.clientToServer, base.serverToClient);
  });

  it('refuses malformed envelopes, a wrong version and plaintext frames', () => {
    const { client, server } = pair();
    const envelope = JSON.parse(client.seal('x')) as { v: number; n: string; c: string };
    refused(() => server.open('not json'), 'malformed');
    refused(() => server.open('{"id":"1","type":"command","payload":{"text":"ls"}}'), 'malformed');
    refused(() => server.open(JSON.stringify({ ...envelope, v: 2 })), 'version');
    // A 9-byte nonce is valid base64 but not one of ours.
    refused(() => server.open(JSON.stringify({ ...envelope, n: envelope.n.slice(0, -4) })), 'nonce');
    refused(() => server.open(JSON.stringify({ ...envelope, c: 'AAAA' })), 'malformed');
    refused(() => server.open('[]'), 'malformed');
  });

  it('nonces carry a direction byte and a big-endian counter', () => {
    const nonce = frameNonce('s2c', 2 ** 32 + 5);
    assert.equal(nonce.length, 12);
    assert.equal(nonce[0], 0x53);
    assert.equal(nonceCounter(nonce, 's2c'), 2 ** 32 + 5);
    assert.equal(nonceCounter(nonce, 'c2s'), undefined);
  });

  it('decodes only canonical base64', () => {
    assert.deepEqual(decodeBase64('AQI='), Buffer.from([1, 2]));
    assert.equal(decodeBase64('AQI'), undefined);
    assert.equal(decodeBase64('AQJ='), undefined);
    assert.equal(decodeBase64('A-I='), undefined);
  });

  it('the init frame round-trips and refuses anything else', () => {
    const nonce = makeServerNonce();
    assert.equal(parseE2EInit(e2eInitFrame(nonce)), nonce);
    assert.equal(parseE2EInit(JSON.stringify({ type: 'e2e', v: 1, nonce: 'short' })), undefined);
    assert.equal(parseE2EInit(JSON.stringify({ type: 'hello', v: 1, nonce })), undefined);
    assert.equal(parseE2EInit('nope'), undefined);
  });
});
