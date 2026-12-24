import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from './index';
import { loadConfig, type Config } from './config';
import { openDatabase } from './db';
import { deriveKey, hashKey } from './keys';
import { RELAY_LIMIT_PER_KEY, SERVER_SIGNING_PREFIX, issueServerCredential, roomFor } from './relay';
import type { Mailer, StripeClient } from './webhook';

// Built at run time: no key-shaped literal in the source.
const signingKey = randomBytes(32).toString('hex');
const baseEnv = {
  STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
  STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team',
  LICENSE_KEY_SECRET: 'a'.repeat(32),
  SMTP_HOST: 'smtp.example.test', SMTP_USER: 'test', SMTP_PASS: 'test',
  PUBLIC_URL: 'https://example.test/',
};
const withRelay = loadConfig({ ...baseEnv, RELAY_SIGNING_KEY: signingKey });
const withoutRelay = loadConfig(baseEnv);
const now = new Date('2026-12-24T12:00:00.000Z');
const serverId = 'srv_' + randomBytes(8).toString('hex');
const clientKey = (generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string }).x;

async function setup(t: TestContext, config: Config) {
  const db = openDatabase(':memory:');
  const insert = db.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until, active)
    VALUES (?, ?, ?, 'pro', 1, ?, ?)`);
  const valid = deriveKey(config.licenseKeySecret, 'sub_relay_ok');
  const lapsed = deriveKey(config.licenseKeySecret, 'sub_relay_lapsed');
  const cancelled = deriveKey(config.licenseKeySecret, 'sub_relay_cancelled');
  insert.run(hashKey(valid), 'sub_relay_ok', 'a@example.test', '2027-01-24T12:00:00.000Z', 1);
  insert.run(hashKey(lapsed), 'sub_relay_lapsed', 'b@example.test', '2026-12-01T12:00:00.000Z', 1);
  insert.run(hashKey(cancelled), 'sub_relay_cancelled', 'c@example.test', '2027-01-24T12:00:00.000Z', 0);
  const mailer: Mailer = { sendMail: async () => undefined };
  const server = createServer({ config, db, stripe: {} as StripeClient, mailer, clock: () => now });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });
  const post = async (body: unknown) => {
    const response = await fetch('http://127.0.0.1:' + address.port + '/relay/credential', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() as Record<string, unknown> };
  };
  return { post, valid, lapsed, cancelled };
}

test('a valid licence gets a short-lived server credential bound to its room and key', async t => {
  const h = await setup(t, withRelay);
  const reply = await h.post({ key: h.valid, serverId, clientKey });
  assert.equal(reply.status, 200);
  const room = roomFor(signingKey, { subscription_id: 'sub_relay_ok' }, serverId);
  assert.equal(reply.body['room'], room);
  assert.equal(reply.body['expiresAt'], now.getTime() + 15 * 60 * 1000);
  const [payload, signature] = String(reply.body['credential']).split('.');
  const expected = createHmac('sha256', signingKey).update(SERVER_SIGNING_PREFIX + payload).digest('base64url');
  assert.equal(signature, expected);
  const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as Record<string, unknown>;
  assert.deepEqual(claims, { v: 1, room, role: 'server', exp: (now.getTime() + 15 * 60 * 1000) / 1000, ck: clientKey });
  // The licence key itself is never in the reply.
  assert.ok(!JSON.stringify(reply.body).includes(h.valid));
});

test('the room depends on the subscription and server id, not on anything the caller names', () => {
  const a = roomFor(signingKey, { subscription_id: 'sub_a' }, serverId);
  assert.notEqual(a, roomFor(signingKey, { subscription_id: 'sub_b' }, serverId));
  assert.notEqual(a, roomFor(signingKey, { subscription_id: 'sub_a' }, 'srv_' + '0'.repeat(16)));
  assert.match(a, new RegExp('^r[A-Za-z0-9_-]{31}$'));
  const issued = issueServerCredential(signingKey, a, clientKey, now.getTime());
  assert.equal(issued.room, a);
});

test('unknown, lapsed and cancelled licences are refused; bad shapes are 400', async t => {
  const h = await setup(t, withRelay);
  const unknown = deriveKey(withRelay.licenseKeySecret, 'sub_nobody');
  for (const key of [unknown, h.lapsed, h.cancelled]) {
    const reply = await h.post({ key, serverId, clientKey });
    assert.equal(reply.status, 403);
    assert.equal(reply.body['credential'], undefined);
  }
  assert.equal((await h.post({ key: h.valid, serverId: 'not-a-server', clientKey })).status, 400);
  assert.equal((await h.post({ key: h.valid, serverId, clientKey: 'short' })).status, 400);
  assert.equal((await h.post({ serverId, clientKey })).status, 400);
});

test('rate limited per licence key', async t => {
  const h = await setup(t, withRelay);
  for (let i = 0; i < RELAY_LIMIT_PER_KEY; i++) {
    assert.equal((await h.post({ key: h.valid, serverId, clientKey })).status, 200);
  }
  const limited = await h.post({ key: h.valid, serverId, clientKey });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.retryAfter) >= 1);
  // Another licence still gets through.
  assert.equal((await h.post({ key: h.lapsed, serverId, clientKey })).status, 403);
});

test('off when RELAY_SIGNING_KEY is unset or too short', async t => {
  const h = await setup(t, withoutRelay);
  assert.equal((await h.post({ key: h.valid, serverId, clientKey })).status, 404);
  const short = loadConfig({ ...baseEnv, RELAY_SIGNING_KEY: 'too-short' });
  assert.equal(short.relaySigningKey, undefined);
});
