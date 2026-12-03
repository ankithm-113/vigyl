import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Stripe from 'stripe';
import { BillingManager } from '@vigylx/daemon';
import { createServer } from './index';
import { loadConfig } from './config';
import { bySubscription, openDatabase } from './db';
import { deriveKey, hashKey } from './keys';
import type { Mailer, StripeClient } from './webhook';

const config = loadConfig({
  STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
  STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team',
  LICENSE_KEY_SECRET: 'a'.repeat(32),
  SMTP_HOST: 'smtp.example.test', SMTP_USER: 'test', SMTP_PASS: 'test',
  PUBLIC_URL: 'https://example.test/',
});
const sdk = new Stripe(config.stripeSecretKey);
const now = new Date('2026-12-03T12:00:00.000Z');
const periodEnd = Date.parse('2027-01-03T12:00:00.000Z') / 1000;
const nextEnd = Date.parse('2027-02-03T12:00:00.000Z') / 1000;
const subscription = (price = 'price_pro', quantity = 3, status: Stripe.Subscription.Status = 'active', end = periodEnd) =>
  ({ id: 'sub_one', status, items: { data: [{ price: { id: price }, quantity, current_period_end: end }] } });
const checkout = (overrides: object = {}) => ({
  mode: 'subscription', metadata: { plan: 'pro' }, customer_details: { email: 'owner@example.test' },
  subscription: { id: 'sub_one' }, customer: { id: 'cus_one' }, ...overrides,
});
const event = (id: string, type: string, object: object) => JSON.stringify({ id, type, data: { object } });
const sign = (payload: string, secret = config.stripeWebhookSecret) => sdk.webhooks.generateTestHeaderString({ payload, secret });

async function setup(t: TestContext) {
  const db = openDatabase(':memory:');
  const mails: Parameters<Mailer['sendMail']>[0][] = [];
  const attempts: Parameters<Mailer['sendMail']>[0][] = [];
  const checkouts: Stripe.Checkout.SessionCreateParams[] = [];
  const flags = { failMail: false, failCheckout: false, failRetrieve: false };
  let retrieved: Awaited<ReturnType<StripeClient['subscriptions']['retrieve']>> = subscription();
  let retrievals = 0;
  const stripe: StripeClient = {
    webhooks: sdk.webhooks,
    subscriptions: { retrieve: async () => {
      retrievals++;
      if (flags.failRetrieve) throw new Error('fixture failure');
      return retrieved;
    } },
    checkout: { sessions: { create: async params => {
      checkouts.push(params);
      if (flags.failCheckout) throw new Error('fixture failure');
      return { url: 'https://checkout.example.test/session' };
    } } },
  };
  const mailer: Mailer = { sendMail: async message => {
    attempts.push(message);
    if (flags.failMail) throw new Error('fixture failure');
    mails.push(message);
  } };
  const server = createServer({ config, db, stripe, mailer, clock: () => now });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
  });
  async function request(path: string, method = 'GET', body?: string, signature?: string) {
    const response = await fetch(url + path, {
      method, body,
      headers: { 'Content-Type': 'application/json', ...(signature === undefined ? {} : { 'stripe-signature': signature }) },
    });
    return { status: response.status, body: await response.json() };
  }
  const deliver = (id: string, type: string, object: object) => {
    const payload = event(id, type, object);
    return request('/webhooks/stripe', 'POST', payload, sign(payload));
  };
  const issue = (id = 'evt_checkout', object = checkout()) => deliver(id, 'checkout.session.completed', object);
  const validate = (key: unknown) => request('/license/validate', 'POST', JSON.stringify({ key }));
  const row = () => bySubscription(db, 'sub_one');
  const count = (table: 'licenses' | 'stripe_events') => db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n;
  return { db, mails, attempts, checkouts, flags, request, deliver, issue, validate, row, count, url,
    setSubscription: (value: typeof retrieved) => { retrieved = value; },
    retrievals: () => retrievals };
}

const ok = { status: 200, body: { received: true } };
const duplicate = { status: 200, body: { received: true, duplicate: true } };
const rejected = { status: 400, body: { error: 'Invalid webhook signature' } };
const invalid = { status: 200, body: { valid: false } };
const key = deriveKey(config.licenseKeySecret, 'sub_one');

test('raw signed webhook accepted; missing, wrong, and tampered signatures rejected', async t => {
  const h = await setup(t);
  const body = event('evt_other', 'unhandled.event', {});
  assert.deepEqual(await h.request('/webhooks/stripe', 'POST', body), rejected);
  assert.deepEqual(await h.request('/webhooks/stripe', 'POST', body, sign(body, 'whsec_wrong')), rejected);
  assert.deepEqual(await h.request('/webhooks/stripe', 'POST', body + ' ', sign(body)), rejected);
  const spaced = ' ' + body + String.fromCharCode(10);
  assert.deepEqual(await h.request('/webhooks/stripe', 'POST', spaced, sign(spaced)), ok);
  assert.deepEqual(await h.request('/webhooks/stripe', 'POST', spaced, sign(spaced)), duplicate);
  assert.equal(h.count('stripe_events'), 1);
  assert.equal(h.count('licenses'), 0);
});

test('checkout is idempotent by event and subscription, including concurrent deliveries', async t => {
  const h = await setup(t);
  const responses = await Promise.all([h.issue(), h.issue(), h.issue('evt_second')]);
  assert.equal(responses.filter(r => JSON.stringify(r) === JSON.stringify(duplicate)).length, 1);
  assert.equal(responses.filter(r => JSON.stringify(r) === JSON.stringify(ok)).length, 2);
  assert.equal(h.count('licenses'), 1);
  assert.equal(h.count('stripe_events'), 2);
  assert.equal(h.mails.length, 1);
  assert.equal(h.row()?.key_hash, hashKey(key));
  assert.equal(h.row()?.customer_id, 'cus_one');
  assert.equal(h.row()?.seats, 3);
  assert.equal(h.row()?.valid_until, new Date(periodEnd * 1000).toISOString());
  assert.ok(!JSON.stringify(h.row()).includes(key));
  assert.ok(h.mails[0]?.text.includes('vigyl license activate ' + key));
  assert.ok(h.mails[0]?.text.includes('https://vigyl.dev/docs'));
  assert.ok(h.mails[0]?.text.endsWith('Ankith, Nulldesk'));
  assert.equal(h.row()?.email_sent, 1);
  const retrievals = h.retrievals();
  assert.deepEqual(await h.issue(), duplicate);
  assert.equal(h.retrievals(), retrievals);
  assert.deepEqual(await h.issue('evt_third'), ok);
  assert.equal(h.mails.length, 1);
  assert.equal(h.row()?.key_hash, hashKey(key));
});

test('SMTP failure commits licence and event; duplicate does nothing; invoice retries same key', async t => {
  const h = await setup(t);
  h.flags.failMail = true;
  assert.deepEqual(await h.issue(), ok);
  assert.equal(h.count('licenses'), 1);
  assert.equal(h.count('stripe_events'), 1);
  assert.equal(h.row()?.email_sent, 0);
  h.flags.failMail = false;
  assert.deepEqual(await h.issue(), duplicate);
  assert.equal(h.attempts.length, 1);
  assert.deepEqual(await h.deliver('evt_paid', 'invoice.paid', {
    parent: { subscription_details: { subscription: { id: 'sub_one' } } },
    lines: { data: [{ period: { end: nextEnd } }] },
  }), ok);
  assert.equal(h.attempts.length, 2);
  assert.deepEqual(h.attempts[0], h.attempts[1]);
  assert.equal(h.mails.length, 1);
  assert.equal(h.row()?.email_sent, 1);
  assert.deepEqual(await h.issue('evt_later'), ok);
  assert.equal(h.attempts.length, 2);
});

test('later checkout retries unsuccessful email with the same key; legacy period and email fields work', async t => {
  const h = await setup(t);
  h.setSubscription({ id: 'sub_one', status: 'active', current_period_end: periodEnd,
    items: { data: [{ price: { id: 'price_pro' } }] } });
  h.flags.failMail = true;
  const old = checkout({ customer_details: null, customer_email: null,
    metadata: { plan: 'pro', email: 'legacy@example.test' }, subscription: 'sub_one', customer: 'cus_one' });
  assert.deepEqual(await h.issue('evt_old', old), ok);
  assert.equal(h.row()?.seats, 1);
  assert.equal(h.row()?.email, 'legacy@example.test');
  h.flags.failMail = false;
  assert.deepEqual(await h.issue('evt_retry', old), ok);
  assert.deepEqual(h.attempts[0], h.attempts[1]);
  assert.equal(h.mails.length, 1);
  assert.equal(h.row()?.email_sent, 1);
});

test('invalid checkout metadata or mode is recorded without minting; API failure can be retried', async t => {
  const h = await setup(t);
  assert.deepEqual(await h.issue('evt_bad', checkout({ metadata: { plan: 'free' } })), ok);
  assert.deepEqual(await h.issue('evt_mode', checkout({ mode: 'payment' })), ok);
  assert.equal(h.count('stripe_events'), 2);
  assert.equal(h.count('licenses'), 0);
  h.flags.failRetrieve = true;
  assert.equal((await h.issue()).status, 500);
  assert.equal(h.count('stripe_events'), 2);
  assert.equal(h.count('licenses'), 0);
  h.flags.failRetrieve = false;
  assert.deepEqual(await h.issue(), ok);
  assert.equal(h.count('stripe_events'), 3);
});

test('licence and event writes roll back together if recording fails', async t => {
  const h = await setup(t);
  h.db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON stripe_events BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
  assert.equal((await h.issue()).status, 500);
  assert.equal(h.count('licenses'), 0);
  assert.equal(h.count('stripe_events'), 0);
  assert.equal(h.mails.length, 0);
  h.db.exec('DROP TRIGGER reject_event');
  assert.deepEqual(await h.issue(), ok);
});

test('renewal extends expiry, updates change plan/seats/active and deletion revokes', async t => {
  const h = await setup(t);
  await h.issue();
  const paid = (id: string, until: number) => h.deliver(id, 'invoice.paid', {
    parent: { subscription_details: { subscription: 'sub_one' } },
    lines: { data: [{ period: { end: until } }] },
  });
  assert.deepEqual(await paid('evt_paid', nextEnd), ok);
  assert.equal(h.row()?.valid_until, new Date(nextEnd * 1000).toISOString());
  await paid('evt_old_invoice', periodEnd);
  assert.equal(h.row()?.valid_until, new Date(nextEnd * 1000).toISOString());
  const update = (id: string, value: object) => h.deliver(id, 'customer.subscription.updated', value);
  assert.deepEqual(await update('evt_team', subscription('price_team', 2, 'past_due', nextEnd)), ok);
  assert.equal(h.row()?.plan, 'team');
  assert.equal(h.row()?.seats, 10);
  assert.equal(h.row()?.active, 1);
  await update('evt_unknown', subscription('price_unknown', 9, 'trialing', nextEnd));
  assert.equal(h.row()?.plan, 'team');
  assert.equal(h.row()?.active, 1);
  await update('evt_unpaid', subscription('price_pro', 7, 'unpaid', nextEnd));
  assert.equal(h.row()?.plan, 'pro');
  assert.equal(h.row()?.seats, 7);
  assert.equal(h.row()?.active, 0);
  assert.deepEqual(await h.validate(key), invalid);
  // Older invoices put subscription on the invoice itself; no periods means retrieve.
  h.setSubscription(subscription('price_pro', 7, 'active', nextEnd));
  assert.deepEqual(await h.deliver('evt_paid_legacy', 'invoice.paid', { subscription: { id: 'sub_one' } }), ok);
  assert.equal(h.row()?.active, 1);
  assert.equal(h.row()?.valid_until, new Date(nextEnd * 1000).toISOString());
  assert.deepEqual(await h.deliver('evt_deleted', 'customer.subscription.deleted', { id: 'sub_one' }), ok);
  assert.deepEqual(await h.validate(key), invalid);
});

test('validation returns only contracted fields and consistent invalid responses', async t => {
  const h = await setup(t);
  await h.issue();
  const details = { valid: true, plan: 'pro', seats: 3, validUntil: new Date(periodEnd * 1000).toISOString() };
  assert.deepEqual(await h.validate(key), { status: 200, body: details });
  h.db.prepare('UPDATE licenses SET team_id = ?').run('team_fixture');
  assert.deepEqual(await h.validate(key), { status: 200, body: { ...details, teamId: 'team_fixture' } });
  assert.deepEqual(await h.validate('unknown_key'), invalid);
  for (const malformed of [null, 42, 'short', 'a'.repeat(201), 'invalid key', undefined]) {
    assert.deepEqual(await h.validate(malformed), { status: 400, body: { valid: false } });
  }
  assert.deepEqual(await h.request('/license/validate', 'POST', '{'), { status: 400, body: { valid: false } });
  h.db.prepare('UPDATE licenses SET valid_until = ?').run(now.toISOString());
  assert.deepEqual(await h.validate(key), invalid);
  h.db.prepare('UPDATE licenses SET valid_until = ?, active = 0').run(details.validUntil);
  assert.deepEqual(await h.validate(key), invalid);
});

test('checkout validates plan and email, uses matching prices and fixed Stripe failure response', async t => {
  const h = await setup(t);
  const create = (plan: unknown, email: unknown) => h.request('/checkout', 'POST', JSON.stringify({ plan, email }));
  for (const [plan, email] of [['free', 'owner@example.test'], ['pro', 'bad'], ['team', 'a@@b.test'],
    ['pro', 'a@b'], ['pro', 'a@.test'], ['pro', 'a b@example.test'], ['pro', 'a'.repeat(255) + '@b.test']]) {
    assert.equal((await create(plan, email)).status, 400);
  }
  assert.equal(h.checkouts.length, 0);
  for (const plan of ['pro', 'team']) {
    assert.deepEqual(await create(plan, 'owner@example.test'), { status: 200, body: { url: 'https://checkout.example.test/session' } });
    assert.deepEqual(h.checkouts.at(-1), {
      mode: 'subscription', line_items: [{ price: 'price_' + plan, quantity: 1 }],
      customer_email: 'owner@example.test', metadata: { plan },
      success_url: 'https://example.test/activated?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://example.test/pricing',
      allow_promotion_codes: true,
    });
  }
  h.flags.failCheckout = true;
  assert.deepEqual(await create('pro', 'owner@example.test'), { status: 502, body: { error: 'Could not create checkout session' } });
});

test('health, unknown routes, method restrictions and raw body limits', async t => {
  const h = await setup(t);
  assert.deepEqual(await h.request('/health'), { status: 200, body: { ok: true } });
  for (const [path, method] of [['/unknown', 'GET'], ['/checkout', 'GET'], ['/license/validate', 'GET'], ['/health', 'POST'], ['/webhooks/stripe', 'GET']] as const) {
    assert.deepEqual(await h.request(path, method), { status: 404, body: { error: 'Not found' } });
  }
  for (const path of ['/license/validate', '/checkout', '/webhooks/stripe']) {
    const size = path === '/webhooks/stripe' ? 1024 * 1024 : 4096;
    const raw = 'x'.repeat(size + 1);
    assert.deepEqual(await h.request(path, 'POST', raw), { status: 413, body: { error: 'Request body too large' } });
  }
  assert.equal(h.count('stripe_events'), 0);
});

test('live round trip: real daemon activates mailed key and rejects revoked key on revalidation', async t => {
  const h = await setup(t);
  assert.deepEqual(await h.issue(), ok);
  const delivered = h.mails[0]?.text.split(String.fromCharCode(10))
    .find(line => line.startsWith('  vgl_'))?.trim();
  assert.ok(delivered);
  const stateDir = mkdtempSync(join(tmpdir(), 'vigyl-billing-roundtrip-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let daemonNow = now;
  const options = { stateDir, billingUrl: h.url, now: () => daemonNow };
  const billing = new BillingManager(options);
  await billing.init();
  const activated = await billing.activateLicense(delivered);
  assert.equal(activated.success, true, activated.message);
  assert.equal(billing.getUsageSummary().plan, 'pro');
  assert.equal(billing.getUsageSummary().validUntil, new Date(periodEnd * 1000).toISOString());
  assert.deepEqual(await h.deliver('evt_deleted', 'customer.subscription.deleted', { id: 'sub_one' }), ok);
  daemonNow = new Date(now.getTime() + 25 * 60 * 60 * 1000);
  const fresh = new BillingManager(options);
  await fresh.init();
  assert.equal(fresh.getUsageSummary().plan, 'free');
  // An explicit invalidation should remove cached credentials, not be mistaken for malformed JSON.
  assert.equal(existsSync(join(stateDir, 'license.key')), false);
  assert.deepEqual(await fresh.activateLicense(delivered), { success: false, message: 'Invalid or expired license key.' });
});
