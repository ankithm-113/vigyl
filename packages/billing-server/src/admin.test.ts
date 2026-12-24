import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { loadConfig } from './config';
import { openDatabase } from './db';
import { createServer } from './index';
import { hashKey } from './keys';

const key = 'k'.repeat(32);
const auth = { Authorization: 'Bearer ' + key };
const path = '/admin/metrics';
const now = Date.parse('2026-12-17T12:00:00.123Z');
const hour = 60 * 60 * 1000;
const day = 24 * hour;
const iso = (offset: number) => new Date(now + offset).toISOString();

async function setup(t: TestContext, adminKey: string | undefined) {
  const config = loadConfig({
    STRIPE_SECRET_KEY: 'test', STRIPE_WEBHOOK_SECRET: 'test',
    STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team',
    LICENSE_KEY_SECRET: 'a'.repeat(32), SMTP_HOST: 'smtp.example.test',
    SMTP_USER: 'test', SMTP_PASS: 'test', WEB_ORIGINS: 'https://vigyl.dev', ADMIN_KEY: adminKey,
  });
  const db = openDatabase(':memory:');
  let time = now;
  const unexpected = (): never => { throw new Error('Unexpected external call'); };
  const server = createServer({
    config, db, clock: () => new Date(time), mailer: { sendMail: unexpected },
    stripe: {
      webhooks: { constructEvent: unexpected }, subscriptions: { retrieve: unexpected },
      prices: { retrieve: unexpected }, checkout: { sessions: { create: unexpected } },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  async function request(headers: Record<string, string> = {}, target = path, method = 'GET') {
    const response = await fetch(url + target, { method, headers: { Origin: 'https://vigyl.dev', ...headers } });
    response.headers.forEach((_, name) => assert.ok(!name.startsWith('access-control-'), name));
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response;
  }
  return { db, request, advanceClock: (ms: number) => { time += ms; } };
}

async function snapshot(response: Response) {
  const headers = new Headers(response.headers);
  headers.delete('date');
  return { status: response.status, headers: Object.fromEntries(headers), body: await response.text() };
}

test('unset, empty or short ADMIN_KEY gives the ordinary 404 and only configured short keys warn', async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  for (const value of [undefined, '', key.slice(1), ' '.repeat(32)]) {
    warnings.length = 0;
    const { request } = await setup(t, value);
    const unknown = await snapshot(await request({}, '/unknown'));
    assert.equal(unknown.status, 404);
    assert.deepEqual(await snapshot(await request()), unknown);
    assert.deepEqual(await snapshot(await request(auth)), unknown);
    if (value) assert.deepEqual(await snapshot(await request({ Authorization: 'Bearer ' + value })), unknown);
    assert.equal(warnings.length, value === undefined ? 0 : 1);
    if (value !== undefined) assert.match(String(warnings[0]), /ADMIN_KEY/);
    if (value) assert.ok(!JSON.stringify(warnings).includes(value));
  }
});

test('only GET on the metrics path exists, even with valid credentials', async t => {
  const { request } = await setup(t, key);
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD']) {
    const unknown = await snapshot(await request({}, '/unknown', method));
    assert.equal(unknown.status, 404);
    assert.deepEqual(await snapshot(await request({}, path, method)), unknown);
    assert.deepEqual(await snapshot(await request(auth, path, method)), unknown);
  }
  for (const target of ['/admin', '/admin/', '/admin/metrics/', '/admin/other']) {
    assert.equal((await request(auth, target)).status, 404);
  }
});

test('only the Authorization bearer header authenticates', async t => {
  const { request } = await setup(t, key);
  for (const response of [
    await request(), await request({ Authorization: 'Bearer wrong' }),
    await request({ Authorization: 'Basic ' + key }), await request({ 'X-Admin-Key': key }),
    await request({ Cookie: 'ADMIN_KEY=' + key }), await request({}, path + '?key=' + key),
  ]) {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    assert.deepEqual(await response.json(), { error: 'unauthorized' });
  }
});

test('short, long and correct tokens all use timingSafeEqual on two SHA-256 digests', async t => {
  const { request } = await setup(t, key);
  const compare = t.mock.method(crypto, 'timingSafeEqual');
  const sha = (value: string) => crypto.createHash('sha256').update(value).digest();
  for (const token of ['x', key + 'x', key]) {
    const response = await request({ Authorization: 'Bearer ' + token });
    assert.equal(response.status, token === key ? 200 : 401);
    assert.deepEqual(compare.mock.calls.at(-1)?.arguments, [sha(token), sha(key)]);
  }
});

test('metrics return only aggregate counts for active, expired and revoked licences', async t => {
  const { db, request } = await setup(t, key);
  const insert = db.prepare(`
    INSERT INTO licenses (key_hash, subscription_id, customer_id, email, team_id,
                          plan, seats, active, valid_until, email_sent, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const rows = [
    ['pro', 2, 1, 3, 0, -2],
    ['pro', 3, 1, 10, 1, -40],
    ['team', 10, 1, 20, 1, -1],
    ['pro', 9, 1, -1, 0, -4],
    ['team', 10, 0, 2, 0, -5],
    ['enterprise', 0, 1, 30, 1, -3],
    ['enterprise', 0, 0, 5, 1, -50],
  ] as const;
  rows.forEach(([plan, seats, active, until, sent, created], id) => {
    insert.run(hashKey('fixture' + id), 'sub_' + id, 'cus_' + id, 'owner@example.test', 'team_' + id,
      plan, seats, active, iso(until * day), sent, iso(created * day));
  });
  const event = db.prepare('INSERT INTO stripe_events (event_id, processed_at) VALUES (?, ?)');
  event.run('evt_recent', iso(-hour));
  event.run('evt_old', iso(-30 * hour));

  const response = await request(auth);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const body = await response.text();
  for (const secret of ['@', 'sub_', 'cus_', 'team_', 'evt_', key, ...rows.map((_, i) => hashKey('fixture' + i))]) {
    assert.ok(!body.includes(secret));
  }
  assert.deepEqual(JSON.parse(body), {
    licences: { active: 4, inactive: 3 },
    // Enterprise seats are unlimited: reported as null, never summed.
    by_plan: { pro: { active: 2, seats: 5 }, team: { active: 1, seats: 10 }, enterprise: { active: 1, seats: null },
      msp: { active: 0 } },
    msp_orgs: { total: 0, active: 0 },
    expiring_within_7_days: 1, email_not_sent: 1, new_last_30_days: 5, stripe_events_last_24h: 1,
    generated_at: iso(0), note: 'Revenue is in the Stripe dashboard; prices live only in Stripe.',
  });
});

test('empty plans have zero seats and UTC cutoffs include the last millisecond', async t => {
  const { db, request } = await setup(t, key);
  const empty = await (await request(auth)).json() as { by_plan: object };
  assert.deepEqual(empty.by_plan, { pro: { active: 0, seats: 0 }, team: { active: 0, seats: 0 },
    enterprise: { active: 0, seats: null }, msp: { active: 0 } });
  const insert = db.prepare(`
    INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until, created_at)
    VALUES (?, ?, 'test@example.test', 'pro', 1, ?, ?)
  `);
  insert.run('a', 'sub_a', iso(0), iso(-30 * day - 1));
  insert.run('b', 'sub_b', iso(7 * day), iso(-30 * day));
  insert.run('c', 'sub_c', iso(7 * day + 1), iso(1));
  const event = db.prepare('INSERT INTO stripe_events (event_id, processed_at) VALUES (?, ?)');
  event.run('a', iso(-day));
  event.run('b', iso(-day - 1));
  event.run('c', iso(1));
  assert.deepEqual(await (await request(auth)).json(), {
    licences: { active: 2, inactive: 1 },
    by_plan: { pro: { active: 2, seats: 2 }, team: { active: 0, seats: 0 }, enterprise: { active: 0, seats: null },
      msp: { active: 0 } },
    msp_orgs: { total: 0, active: 0 },
    expiring_within_7_days: 1, email_not_sent: 2, new_last_30_days: 1, stripe_events_last_24h: 1,
    generated_at: iso(0), note: 'Revenue is in the Stripe dashboard; prices live only in Stripe.',
  });
});

test('ten failures in a rolling minute block every client for one minute from the tenth', async t => {
  const { request, advanceClock } = await setup(t, key);
  assert.equal((await request()).status, 401);
  advanceClock(30_000);
  for (let i = 0; i < 8; i++) {
    assert.equal((await request({ Authorization: 'Bearer wrong' + i })).status, 401);
  }
  advanceClock(30_000);
  // The first failure has aged out. Eight remain, so it takes two more to lock out.
  assert.equal((await request()).status, 401);
  assert.equal((await request(auth)).status, 200);
  assert.equal((await request()).status, 401);
  const blocked = await request(auth);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.equal((await request({}, '/health')).status, 200);
  advanceClock(59_999);
  const last = await request();
  assert.equal(last.status, 429);
  assert.equal(last.headers.get('retry-after'), '1');
  advanceClock(1);
  assert.equal((await request(auth)).status, 200);
  assert.equal((await request()).status, 401);
});
