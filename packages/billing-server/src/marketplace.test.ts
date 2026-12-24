import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Stripe from 'stripe';
import { loadConfig, type Config } from './config';
import { openDatabase } from './db';
import { createServer } from './index';
import { deriveKey, deriveOrgKey, hashKey } from './keys';
import { parsePaidPlugins } from './plugin-registry';
import type { StripeClient } from './webhook';

// Paid plugins and the payouts report (Month 16 feature 60). Fixtures are
// built at run time so no token-shaped literal sits in this file.
const fake = (prefix: string) => [prefix, randomBytes(18).toString('base64url')].join('_');
const webhookSecret = fake('whsec');
const adminKey = randomBytes(24).toString('base64url');
const env = {
  STRIPE_SECRET_KEY: 'test', STRIPE_WEBHOOK_SECRET: webhookSecret,
  STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team',
  LICENSE_KEY_SECRET: 'a'.repeat(32), SMTP_HOST: 'smtp.example.test',
  SMTP_USER: 'test', SMTP_PASS: 'test', PUBLIC_URL: 'https://example.test/', ADMIN_KEY: adminKey,
};
const now = Date.parse('2026-12-25T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const sdk = new Stripe('test');

const ENTRIES = [
  { name: 'free-one', description: 'Free', package: 'free-one' },
  { name: 'splunk', price_cents: 1999, stripe_price: 'price_splunk', author: 'alice' },
  { name: 'loki', price_cents: 999, stripe_price: 'price_loki', author: 'bob-dev', author_payout_share: 0.7 },
  { name: 'kafka', price_cents: 500, stripe_price: 'price_kafka', author: 'alice', author_payout_share: 1 },
];

function registryConfig(t: TestContext, entries: object[] = ENTRIES, extra: Record<string, string> = {}): Config {
  const dir = mkdtempSync(join(tmpdir(), 'vigyl-m16-registry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'registry.json');
  writeFileSync(file, JSON.stringify({ version: 1, plugins: entries }));
  return loadConfig({ ...env, PLUGIN_REGISTRY_PATH: file, ...extra });
}

async function setup(t: TestContext, config: Config) {
  const db = openDatabase(':memory:');
  const checkouts: Stripe.Checkout.SessionCreateParams[] = [];
  const unexpected = (): never => { throw new Error('Unexpected external call'); };
  const stripe: StripeClient = {
    webhooks: sdk.webhooks, subscriptions: { retrieve: unexpected }, prices: { retrieve: unexpected },
    checkout: { sessions: { create: async params => {
      checkouts.push(params);
      return { url: 'https://checkout.example.test/session' };
    } } },
  };
  const server = createServer({ config, db, stripe, clock: () => new Date(now), mailer: { sendMail: unexpected } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function post(path: string, body: string, headers: Record<string, string> = {}) {
    const response = await fetch(base + path, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...headers } });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Record<string, any> };
  }
  const licence = (subscription: string, plan = 'pro') => {
    db.prepare(`INSERT INTO licenses (key_hash, subscription_id, customer_id, email, plan, seats, valid_until)
      VALUES (?, ?, ?, 'buyer@example.test', ?, 1, ?)`).run(hashKey(deriveKey(config.licenseKeySecret, subscription)),
      subscription, 'cus_' + subscription, plan, new Date(now + 30 * DAY).toISOString());
    return deriveKey(config.licenseKeySecret, subscription);
  };
  const paid = (id: string, metadata: Record<string, string>, overrides: object = {}) => {
    const payload = JSON.stringify({ id: 'evt_' + id, type: 'checkout.session.completed', data: { object: {
      id: 'cs_' + id, mode: 'payment', payment_status: 'paid', amount_total: 1999, currency: 'usd', metadata, ...overrides,
    } } });
    return post('/webhooks/stripe', payload,
      { 'stripe-signature': sdk.webhooks.generateTestHeaderString({ payload, secret: webhookSecret }) });
  };
  const validate = async (key: string) => (await post('/license/validate', JSON.stringify({ key }))).body;
  const admin = async (path: string, key?: string) => {
    const response = await fetch(base + path, { headers: key ? { Authorization: 'Bearer ' + key } : {} });
    return { status: response.status, text: await response.text() };
  };
  const purchases = () => (db.prepare('SELECT count(*) AS n FROM plugin_purchases').get() as { n: number }).n;
  return { db, post, licence, paid, validate, admin, checkouts, purchases };
}

test('the registry: paid entries need a price id and an author; the share defaults to 0.8 and stays in 0..1', t => {
  assert.deepEqual(parsePaidPlugins({ plugins: ENTRIES }), [
    { name: 'splunk', priceCents: 1999, stripePrice: 'price_splunk', author: 'alice', shareBps: 8000 },
    { name: 'loki', priceCents: 999, stripePrice: 'price_loki', author: 'bob-dev', shareBps: 7000 },
    { name: 'kafka', priceCents: 500, stripePrice: 'price_kafka', author: 'alice', shareBps: 10000 },
  ]);
  const one = (entry: object) => () => parsePaidPlugins({ plugins: [{ name: 'x', price_cents: 100,
    stripe_price: 'price_x', author: 'alice', ...entry }] });
  assert.throws(one({ author_payout_share: 1.01 }), /0[.][.]1/);
  assert.throws(one({ author_payout_share: -0.1 }), /0[.][.]1/);
  assert.throws(one({ author_payout_share: '0.8' }), /0[.][.]1/);
  assert.throws(one({ price_cents: 0 }), /price_cents/);
  assert.throws(one({ price_cents: 9.5 }), /price_cents/);
  assert.throws(one({ stripe_price: undefined }), /stripe_price/);
  assert.throws(one({ stripe_price: 'price x' }), /stripe_price/);
  assert.throws(one({ author: '-bad' }), /author/);
  assert.throws(() => parsePaidPlugins({ plugins: [{ name: 'y', author_payout_share: 0.5 }] }), /no price_cents/);

  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  assert.deepEqual(registryConfig(t, [{ name: 'z', price_cents: 1, stripe_price: 'price_pro', author: 'a' }]).paidPlugins, []);
  assert.match(String(warnings.at(-1)), /own Stripe price/);
  assert.deepEqual(registryConfig(t, [{ name: 'z', price_cents: -1, stripe_price: 'price_z', author: 'a' }]).paidPlugins, []);
  assert.match(String(warnings.at(-1)), /Plugin sales disabled/);
  assert.deepEqual(loadConfig(env).paidPlugins, []);
});

test('plugin checkout: a current licence, the registry price id, metadata plugin; nothing else from the request', async t => {
  const h = await setup(t, registryConfig(t));
  const key = h.licence('sub_buyer');
  assert.equal((await h.post('/checkout/plugin', JSON.stringify({ plugin: 'free-one', key }))).status, 400);
  assert.equal((await h.post('/checkout/plugin', JSON.stringify({ plugin: 'nope', key }))).status, 400);
  assert.equal((await h.post('/checkout/plugin', JSON.stringify({ plugin: 'splunk', key: 'vgl_unknown_key' }))).status, 403);
  const ok = await h.post('/checkout/plugin', JSON.stringify({ plugin: 'splunk', key, price: 'price_pro', amount: 1 }));
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { url: 'https://checkout.example.test/session' });
  assert.deepEqual(h.checkouts, [{
    mode: 'payment', line_items: [{ price: 'price_splunk', quantity: 1 }],
    success_url: 'https://example.test/activated?session_id={CHECKOUT_SESSION_ID}', cancel_url: 'https://example.test/pricing',
    metadata: { plugin: 'splunk', licence_ref: 'sub:sub_buyer' },
  }]);
  // Without paid plugins the route does not exist.
  const plain = await setup(t, loadConfig(env));
  assert.equal((await plain.post('/checkout/plugin', JSON.stringify({ plugin: 'splunk', key }))).status, 404);
});

test('the signed webhook records a purchase; /license/validate then lists it; unsigned or unpaid records nothing', async t => {
  const h = await setup(t, registryConfig(t));
  const key = h.licence('sub_buyer');
  const payload = JSON.stringify({ id: 'evt_forged', type: 'checkout.session.completed', data: { object: {
    id: 'cs_forged', mode: 'payment', payment_status: 'paid', amount_total: 1999, currency: 'usd',
    metadata: { plugin: 'splunk', licence_ref: 'sub:sub_buyer' } } } });
  assert.equal((await h.post('/webhooks/stripe', payload)).status, 400);
  assert.equal((await h.post('/webhooks/stripe', payload, { 'stripe-signature': sdk.webhooks.generateTestHeaderString({
    payload, secret: fake('whsec') }) })).status, 400);
  assert.equal(h.purchases(), 0);

  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  await h.paid('unpaid', { plugin: 'splunk', licence_ref: 'sub:sub_buyer' }, { payment_status: 'unpaid' });
  await h.paid('unknown', { plugin: 'not-listed', licence_ref: 'sub:sub_buyer' });
  await h.paid('nobody', { plugin: 'splunk', licence_ref: 'sub:sub_nobody' });
  await h.paid('badref', { plugin: 'splunk', licence_ref: 'sub_buyer' });
  assert.equal(h.purchases(), 0);
  assert.equal(warnings.length, 4);
  assert.deepEqual(await h.validate(key), { valid: true, plan: 'pro',
    validUntil: new Date(now + 30 * DAY).toISOString(), seats: 1 });

  assert.deepEqual((await h.paid('one', { plugin: 'splunk', licence_ref: 'sub:sub_buyer' })).body, { received: true });
  assert.deepEqual((await h.paid('one', { plugin: 'splunk', licence_ref: 'sub:sub_buyer' })).body,
    { received: true, duplicate: true });
  assert.equal(h.purchases(), 1);
  assert.deepEqual((await h.validate(key)).plugins, ['splunk']);
  assert.equal((await h.post('/checkout/plugin', JSON.stringify({ plugin: 'splunk', key }))).status, 409);
  // Another licence has not bought it.
  const other = h.licence('sub_other');
  assert.equal((await h.validate(other)).plugins, undefined);
});

test('a client org licence buys plugins for itself; rotation keeps them', async t => {
  const h = await setup(t, registryConfig(t, ENTRIES, { STRIPE_PRICE_MSP: 'price_msp' }));
  h.licence('sub_msp', 'msp');
  h.db.prepare("UPDATE licenses SET seats = 10 WHERE subscription_id = 'sub_msp'").run();
  const id = 'org_' + 'A'.repeat(16);
  const at = new Date(now).toISOString();
  h.db.prepare(`INSERT INTO msp_orgs (id, msp_subscription_id, display_name, seats, key_hash, key_version, created_at, updated_at)
    VALUES (?, 'sub_msp', 'Acme', 2, ?, 2, ?, ?)`).run(id, hashKey(deriveOrgKey('a'.repeat(32), id, 2)), at, at);
  const orgKey = deriveOrgKey('a'.repeat(32), id, 2);
  assert.equal((await h.post('/checkout/plugin', JSON.stringify({ plugin: 'loki', key: orgKey }))).status, 200);
  assert.equal(h.checkouts[0]!.metadata!.licence_ref, 'org:' + id);
  await h.paid('org', { plugin: 'loki', licence_ref: 'org:' + id });
  assert.deepEqual((await h.validate(orgKey)).plugins, ['loki']);
  assert.equal((await h.validate(deriveOrgKey('a'.repeat(32), id, 1))).valid, false);
});

test('payouts: admin only, per author and currency, each sale rounded down at its recorded share', async t => {
  const h = await setup(t, registryConfig(t));
  h.licence('sub_a');
  h.licence('sub_b');
  await h.paid('1', { plugin: 'splunk', licence_ref: 'sub:sub_a' }, { amount_total: 1999 });
  await h.paid('2', { plugin: 'splunk', licence_ref: 'sub:sub_b' }, { amount_total: 1999 });
  await h.paid('3', { plugin: 'loki', licence_ref: 'sub:sub_a' }, { amount_total: 999 });
  await h.paid('4', { plugin: 'kafka', licence_ref: 'sub:sub_a' }, { amount_total: 500, currency: 'eur' });
  // A discounted sale counts what was actually paid.
  await h.paid('5', { plugin: 'loki', licence_ref: 'sub:sub_b' }, { amount_total: 333 });
  await h.paid('6', { plugin: 'loki', licence_ref: 'sub:sub_b' }, { amount_total: 999 });

  assert.equal((await h.admin('/admin/payouts')).status, 401);
  assert.equal((await h.admin('/admin/payouts', 'wrong')).status, 401);
  const report = await h.admin('/admin/payouts', adminKey);
  assert.equal(report.status, 200);
  const body = JSON.parse(report.text) as Record<string, unknown>;
  assert.deepEqual(body.authors, [
    // 1999 * 0.8 = 1599.2 twice: 1599 + 1599.
    { author: 'alice', currency: 'eur', sales: 1, gross_cents: 500, owed_cents: 500 },
    { author: 'alice', currency: 'usd', sales: 2, gross_cents: 3998, owed_cents: 3198 },
    // 699.3 + 233.1 + 699.3 = 1631.7, but each sale rounds down on its own: 699 + 233 + 699.
    { author: 'bob-dev', currency: 'usd', sales: 3, gross_cents: 2331, owed_cents: 1631 },
  ]);
  assert.deepEqual(body.totals, [
    { currency: 'eur', sales: 1, gross_cents: 500, owed_cents: 500 },
    { currency: 'usd', sales: 5, gross_cents: 6329, owed_cents: 4829 },
  ]);
  assert.match(String(body.note), /made by hand/);
  for (const secret of ['@', 'sub_', 'cus_', 'cs_', 'org:', adminKey, webhookSecret]) assert.ok(!report.text.includes(secret), secret);

  // Without ADMIN_KEY the report does not exist.
  const { ADMIN_KEY: _admin, ...rest } = env;
  const closed = await setup(t, { ...loadConfig(rest), paidPlugins: registryConfig(t).paidPlugins });
  assert.equal((await closed.admin('/admin/payouts', adminKey)).status, 404);
});
