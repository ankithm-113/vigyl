import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Stripe from 'stripe';
import { BillingManager } from '@vigylx/daemon';
import { createServer } from './index';
import { loadConfig, planForPrice, type Config } from './config';
import { bySubscription, openDatabase } from './db';
import { deriveKey, hashKey } from './keys';
import type { Mailer, StripeClient } from './webhook';

const baseEnv = {
  STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
  STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team',
  LICENSE_KEY_SECRET: 'a'.repeat(32),
  SMTP_HOST: 'smtp.example.test', SMTP_USER: 'test', SMTP_PASS: 'test',
  PUBLIC_URL: 'https://example.test/',
};
const config = loadConfig(baseEnv);
const annualConfig = loadConfig({ ...baseEnv,
  STRIPE_PRICE_PRO_ANNUAL: 'price_pro_year', STRIPE_PRICE_TEAM_ANNUAL: 'price_team_year',
  WEB_ORIGINS: 'https://vigyl.dev, https://www.vigyl.dev/' });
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

async function setup(t: TestContext, serverConfig: Config = config) {
  const db = openDatabase(':memory:');
  const mails: Parameters<Mailer['sendMail']>[0][] = [];
  const attempts: Parameters<Mailer['sendMail']>[0][] = [];
  const checkouts: Stripe.Checkout.SessionCreateParams[] = [];
  const flags = { failMail: false, failCheckout: false, failRetrieve: false, failPrices: false };
  type Price = Awaited<ReturnType<StripeClient['prices']['retrieve']>>;
  const priceValues: Record<string, Price & { nickname?: string }> = {
    price_pro: { unit_amount: 2900, currency: 'usd', recurring: { interval: 'month' } },
    price_team: { unit_amount: 7900, currency: 'usd', recurring: { interval: 'month' } },
    price_pro_year: { unit_amount: 29000, currency: 'usd', recurring: { interval: 'year' } },
    price_team_year: { unit_amount: 79000, currency: 'usd', recurring: { interval: 'year' } },
    price_enterprise: { unit_amount: 12300, currency: 'usd', recurring: { interval: 'month' } },
    price_enterprise_year: { unit_amount: 45600, currency: 'usd', recurring: { interval: 'year' } },
  };
  const priceRetrievals: string[] = [];
  let checkoutUrl: string | null = 'https://checkout.example.test/session';
  let clockNow = now;
  let retrieved: Awaited<ReturnType<StripeClient['subscriptions']['retrieve']>> = subscription();
  let retrievals = 0;
  const stripe: StripeClient = {
    webhooks: sdk.webhooks,
    subscriptions: { retrieve: async () => {
      retrievals++;
      if (flags.failRetrieve) throw new Error('fixture failure');
      return retrieved;
    } },
    prices: { retrieve: async id => {
      priceRetrievals.push(id);
      if (flags.failPrices) throw new Error('fixture price failure');
      return priceValues[id]!;
    } },
    checkout: { sessions: { create: async params => {
      checkouts.push(params);
      if (flags.failCheckout) throw new Error('fixture failure');
      return { url: checkoutUrl };
    } } },
  };
  const mailer: Mailer = { sendMail: async message => {
    attempts.push(message);
    if (flags.failMail) throw new Error('fixture failure');
    mails.push(message);
  } };
  const server = createServer({ config: serverConfig, db, stripe, mailer, clock: () => clockNow });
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
    priceRetrievals, priceValues,
    setCheckoutUrl: (value: string | null) => { checkoutUrl = value; },
    advanceClock: (ms: number) => { clockNow = new Date(clockNow.getTime() + ms); },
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


function assertHtml(response: Response, status: number, cacheControl = 'no-store'): void {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('content-security-policy'),
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self' https://checkout.stripe.com; base-uri 'none'; frame-ancestors 'none'");
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), cacheControl);
}

function postForm(url: string, plan: string, email: string): Promise<Response> {
  return fetch(url + '/checkout', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: new URLSearchParams({ plan, email }),
  });
}

test('pricing renders Stripe prices and plain forms, with a ten-minute cache', async t => {
  const h = await setup(t);
  const response = await fetch(h.url + '/pricing?x=1');
  assertHtml(response, 200, 'public, max-age=300');
  const body = await response.text();
  for (const text of [
    'USD 29.00 / month', 'USD 79.00 / month', '100 commands a month', '1 device seat',
    'All seven integrations', 'Self-hosted', 'npm install -g @vigylx/cli',
    'Unlimited commands', 'Licence seats (default 1)', 'Team invites', 'Default 10 seats',
    'Have a promotion code? Enter it on the checkout page.', 'vigyl license activate &lt;key&gt;',
    'AGPL-3.0', 'https://github.com/ankithm-113/vigyl',
    'name="plan" value="pro"', 'name="plan" value="team"',
  ]) assert.ok(body.includes(text), text);
  assert.equal(body.split('<form method="POST" action="/checkout" enctype="application/x-www-form-urlencoded">').length, 3);
  assert.equal(body.split('name="email" type="email" required maxlength="254" autocomplete="email"').length, 3);
  assert.ok(!body.includes('<script'));
  assert.deepEqual(h.priceRetrievals, ['price_pro', 'price_team']);
  h.priceValues.price_pro!.unit_amount = 3500;
  h.advanceClock(9 * 60 * 1000);
  assert.equal(await (await fetch(h.url + '/pricing')).text(), body);
  assert.deepEqual(h.priceRetrievals, ['price_pro', 'price_team']);
  h.advanceClock(60 * 1000 + 1);
  const refreshed = await (await fetch(h.url + '/pricing')).text();
  assert.ok(refreshed.includes('USD 35.00 / month'));
  assert.deepEqual(h.priceRetrievals, ['price_pro', 'price_team', 'price_pro', 'price_team']);
});

test('pricing remains available when Stripe price retrieval fails or fields are missing', async t => {
  const h = await setup(t);
  h.flags.failPrices = true;
  const response = await fetch(h.url + '/pricing');
  assertHtml(response, 200, 'public, max-age=300');
  assert.equal((await response.text()).split('Price shown at checkout').length, 3);
  h.flags.failPrices = false;
  // A failure is retried after one minute, not ten.
  h.advanceClock(60 * 1000);
  assert.ok((await (await fetch(h.url + '/pricing')).text()).includes('USD 29.00 / month'));
  h.priceValues.price_pro!.unit_amount = null;
  h.advanceClock(10 * 60 * 1000);
  const missing = await fetch(h.url + '/pricing');
  assertHtml(missing, 200, 'public, max-age=300');
  const body = await missing.text();
  assert.ok(body.includes('Price shown at checkout'));
  assert.ok(body.includes('USD 79.00 / month'));
  h.priceValues.price_pro = { unit_amount: 2900, currency: '', recurring: null };
  h.advanceClock(10 * 60 * 1000);
  assert.ok((await (await fetch(h.url + '/pricing')).text()).includes('Price shown at checkout'));
});

test('pricing escapes Stripe currency and never displays the nickname', async t => {
  const h = await setup(t);
  h.priceValues.price_pro!.currency = '<script>&';
  h.priceValues.price_pro!.nickname = '<script>nickname</script>';
  const response = await fetch(h.url + '/pricing');
  assertHtml(response, 200, 'public, max-age=300');
  const body = await response.text();
  assert.ok(body.includes('&lt;SCRIPT&gt;&amp; 29.00 / month'));
  assert.ok(!body.toLowerCase().includes('<script'));
  assert.ok(!body.includes('nickname'));
});

test('activated page ignores session IDs and is never cached', async t => {
  const h = await setup(t);
  const response = await fetch(h.url + '/activated?session_id=' + encodeURIComponent('<script>unique-session</script>'));
  assertHtml(response, 200);
  const body = await response.text();
  for (const text of ['Payment received', 'address used at checkout', 'within a minute', 'spam',
    'vigyl license activate &lt;key&gt;', 'vigyl license status', 'href="/pricing"']) {
    assert.ok(body.includes(text), text);
  }
  assert.ok(!body.includes('unique-session'));
  assert.ok(!body.includes('session_id'));
  assert.ok(!body.includes('<script'));
  assert.equal(h.priceRetrievals.length, 0);
  assert.equal(h.retrievals(), 0);
  assert.equal(h.checkouts.length, 0);
});

test('root redirects to pricing; other methods and existing exact paths stay restricted', async t => {
  const h = await setup(t);
  const response = await fetch(h.url + '/?x=1', { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/pricing');
  for (const path of ['/pricing', '/activated']) {
    const head = await fetch(h.url + path, { method: 'HEAD' });
    assert.equal(head.status, 404);
    assert.equal(await head.text(), '');
    assert.deepEqual(await h.request(path, 'POST'), { status: 404, body: { error: 'Not found' } });
    assert.deepEqual(await h.request(path, 'PUT'), { status: 404, body: { error: 'Not found' } });
  }
  assert.deepEqual(await h.request('/health?x=1'), { status: 404, body: { error: 'Not found' } });
  assert.deepEqual(await h.request('/checkout?x=1', 'POST', '{}'), { status: 404, body: { error: 'Not found' } });
});

test('form checkout uses the same Stripe parameters as JSON and redirects with 303', async t => {
  const h = await setup(t);
  for (const plan of ['pro', 'team']) {
    const email = 'owner+test@example.test';
    const response = await postForm(h.url, plan, email);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), 'https://checkout.example.test/session');
    assert.equal(await response.text(), '');
    const formParams = h.checkouts.at(-1);
    assert.deepEqual(await h.request('/checkout', 'POST', JSON.stringify({ plan, email })),
      { status: 200, body: { url: 'https://checkout.example.test/session' } });
    assert.deepEqual(formParams, h.checkouts.at(-1));
    assert.deepEqual(formParams, {
      mode: 'subscription', line_items: [{ price: 'price_' + plan, quantity: 1 }],
      customer_email: email, metadata: { plan },
      success_url: 'https://example.test/activated?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://example.test/pricing', allow_promotion_codes: true,
    });
  }
  assert.equal(h.priceRetrievals.length, 0);
});

test('invalid form checkout shows pricing without reflecting input or calling Stripe', async t => {
  const h = await setup(t);
  for (const [plan, email] of [['pro', 'invalid-unique-email'], ['free', 'unique@example.test']]) {
    const response = await postForm(h.url, plan!, email!);
    assertHtml(response, 400);
    const body = await response.text();
    assert.ok(body.includes('Enter a valid email address.'));
    assert.ok(body.includes('Vigyl / Pricing'));
    assert.ok(body.includes('Price shown at checkout'));
    assert.ok(!body.includes(email!));
  }
  assert.equal(h.checkouts.length, 0);
  assert.equal(h.priceRetrievals.length, 0);
  await (await fetch(h.url + '/pricing')).text();
  const cached = await postForm(h.url, 'pro', 'bad');
  assertHtml(cached, 400);
  assert.ok((await cached.text()).includes('USD 29.00 / month'));
  assert.deepEqual(h.priceRetrievals, ['price_pro', 'price_team']);
  assert.equal(h.checkouts.length, 0);
});

test('form checkout rejects non-HTTPS, malformed and credentialed URLs and Stripe failures', async t => {
  const h = await setup(t);
  for (const url of ['http://checkout.example.test/session', 'javascript:void(0)',
    'https://user:password@checkout.example.test/session', 'not a URL', null]) {
    h.setCheckoutUrl(url);
    const response = await postForm(h.url, 'pro', 'owner@example.test');
    assertHtml(response, 502);
    assert.equal(response.headers.get('location'), null);
    const body = await response.text();
    assert.ok(body.includes('Checkout is not available right now. Nothing was charged.'));
    assert.ok(body.includes('href="/pricing"'));
  }
  h.flags.failCheckout = true;
  const failure = await postForm(h.url, 'team', 'owner@example.test');
  assertHtml(failure, 502);
  assert.ok((await failure.text()).includes('Checkout is not available right now. Nothing was charged.'));
});

test('oversized form checkout returns the existing 413 JSON response', async t => {
  const h = await setup(t);
  const response = await postForm(h.url, 'pro', 'x'.repeat(4096));
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: 'Request body too large' });
  assert.equal(h.checkouts.length, 0);
  assert.equal(h.priceRetrievals.length, 0);
});

test('non-form content types retain the original JSON checkout behavior', async t => {
  const h = await setup(t);
  h.setCheckoutUrl('http://checkout.example.test/session');
  const response = await fetch(h.url + '/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ plan: 'pro', email: 'owner@example.test' }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(await response.text(), '{"url":"http://checkout.example.test/session"}');
});

const yearEnd = Date.parse('2027-12-03T12:00:00.000Z') / 1000;
const nextYearEnd = Date.parse('2028-12-03T12:00:00.000Z') / 1000;
const sessionParams = (plan: string, price: string, email: string, metadata: object) => ({
  mode: 'subscription', line_items: [{ price, quantity: 1 }],
  customer_email: email, metadata,
  success_url: 'https://example.test/activated?session_id={CHECKOUT_SESSION_ID}',
  cancel_url: 'https://example.test/pricing', allow_promotion_codes: true,
});

function postBillingForm(url: string, fields: Record<string, string>): Promise<Response> {
  return fetch(url + '/checkout', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
}

test('annual JSON and form checkout use the annual price id and record billing in metadata', async t => {
  const h = await setup(t, annualConfig);
  for (const plan of ['pro', 'team']) {
    const email = 'owner@example.test';
    const expected = sessionParams(plan, 'price_' + plan + '_year', email, { plan, billing: 'annual' });
    assert.deepEqual(await h.request('/checkout', 'POST', JSON.stringify({ plan, email, billing: 'annual' })),
      { status: 200, body: { url: 'https://checkout.example.test/session' } });
    assert.deepEqual(h.checkouts.at(-1), expected);
    const response = await postBillingForm(h.url, { plan, billing: 'annual', email });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), 'https://checkout.example.test/session');
    assert.deepEqual(h.checkouts.at(-1), expected);
  }
  assert.equal(h.priceRetrievals.length, 0);
});

test("absent or explicit monthly billing keeps today's exact monthly session", async t => {
  const h = await setup(t, annualConfig);
  for (const plan of ['pro', 'team']) {
    const email = 'owner@example.test';
    const expected = sessionParams(plan, 'price_' + plan, email, { plan });
    const absent = await fetch(h.url + '/checkout', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plan, email }) });
    assert.equal(absent.status, 200);
    assert.equal(await absent.text(), '{"url":"https://checkout.example.test/session"}');
    assert.deepEqual(h.checkouts.at(-1), expected);
    await h.request('/checkout', 'POST', JSON.stringify({ plan, email, billing: 'monthly' }));
    assert.deepEqual(h.checkouts.at(-1), expected);
    assert.equal((await postBillingForm(h.url, { plan, billing: 'monthly', email })).status, 303);
    assert.deepEqual(h.checkouts.at(-1), expected);
    assert.equal((await postBillingForm(h.url, { plan, email })).status, 303);
    assert.deepEqual(h.checkouts.at(-1), expected);
  }
});

test('annual billing for a plan without an annual price is refused before Stripe', async t => {
  const proOnly = loadConfig({ ...baseEnv, STRIPE_PRICE_PRO_ANNUAL: 'price_pro_year' });
  const h = await setup(t, proOnly);
  assert.deepEqual(await h.request('/checkout', 'POST', JSON.stringify({ plan: 'team', email: 'owner@example.test', billing: 'annual' })),
    { status: 400, body: { error: 'Annual billing is not available for this plan' } });
  const response = await postBillingForm(h.url, { plan: 'team', billing: 'annual', email: 'unique-team@example.test' });
  assertHtml(response, 400);
  const body = await response.text();
  assert.ok(body.includes('Annual billing is not available for this plan.'));
  assert.ok(!body.includes('unique-team'));
  assert.equal(h.checkouts.length, 0);
  assert.equal(h.priceRetrievals.length, 0);
  // With no annual prices at all, annual is refused for both plans.
  const none = await setup(t);
  for (const plan of ['pro', 'team']) {
    assert.equal((await none.request('/checkout', 'POST', JSON.stringify({ plan, email: 'owner@example.test', billing: 'annual' }))).status, 400);
  }
  assert.equal(none.checkouts.length, 0);
});

test('an unknown billing value is a 400 that never echoes the input', async t => {
  const h = await setup(t, annualConfig);
  for (const billing of ['yearly', 'ANNUAL', '', null, 12, ['annual'], { annual: true }]) {
    assert.deepEqual(await h.request('/checkout', 'POST', JSON.stringify({ plan: 'pro', email: 'owner@example.test', billing })),
      { status: 400, body: { error: 'Invalid billing period' } });
  }
  const response = await postBillingForm(h.url, { plan: 'pro', billing: '<b>unique-billing</b>', email: 'owner@example.test' });
  assertHtml(response, 400);
  const body = await response.text();
  assert.ok(body.includes('Invalid billing period.'));
  assert.ok(!body.includes('unique-billing'));
  assert.equal(h.checkouts.length, 0);
  assert.equal(h.priceRetrievals.length, 0);
});

test('pricing shows annual prices and a monthly-default choice only when configured', async t => {
  const plain = await setup(t);
  const without = await (await fetch(plain.url + '/pricing')).text();
  assert.ok(!without.includes('name="billing"'));
  assert.ok(!without.includes('Annual'));
  assert.deepEqual(plain.priceRetrievals, ['price_pro', 'price_team']);

  const h = await setup(t, annualConfig);
  const response = await fetch(h.url + '/pricing');
  assertHtml(response, 200, 'public, max-age=300');
  const body = await response.text();
  for (const text of ['USD 29.00 / month', 'USD 79.00 / month', 'Annual: USD 290.00 / year', 'Annual: USD 790.00 / year']) {
    assert.ok(body.includes(text), text);
  }
  assert.equal(body.split('<input type="radio" name="billing" value="monthly" checked>').length, 3);
  assert.equal(body.split('<input type="radio" name="billing" value="annual">').length, 3);
  assert.ok(!body.includes('<script'));
  assert.deepEqual(h.priceRetrievals.slice().sort(), ['price_pro', 'price_pro_year', 'price_team', 'price_team_year']);
  // Cached for ten minutes like the monthly prices.
  await (await fetch(h.url + '/pricing')).text();
  assert.equal(h.priceRetrievals.length, 4);

  const proOnly = await setup(t, loadConfig({ ...baseEnv, STRIPE_PRICE_PRO_ANNUAL: 'price_pro_year' }));
  const partial = await (await fetch(proOnly.url + '/pricing')).text();
  assert.equal(partial.split('name="billing" value="annual"').length, 2);
  assert.ok(partial.includes('Annual: USD 290.00 / year'));
  assert.ok(!partial.includes('790.00'));
});

test('pricing escapes annual Stripe strings and falls back when they fail', async t => {
  const h = await setup(t, annualConfig);
  h.priceValues.price_team_year!.currency = '<img src=x>&';
  const body = await (await fetch(h.url + '/pricing')).text();
  assert.ok(body.includes('Annual: &lt;IMG SRC=X&gt;&amp; 790.00 / year'));
  assert.ok(!body.toLowerCase().includes('<img'));
  const failing = await setup(t, annualConfig);
  failing.flags.failPrices = true;
  const fallback = await (await fetch(failing.url + '/pricing')).text();
  assert.equal(fallback.split('Price shown at checkout').length, 5);
  // An invalid form never fetches prices, even the annual ones.
  const cold = await setup(t, annualConfig);
  assert.equal((await postBillingForm(cold.url, { plan: 'pro', billing: 'annual', email: 'bad' })).status, 400);
  assert.equal(cold.priceRetrievals.length, 0);
});

test('annual subscriptions issue the same plan and seats as monthly, valid for the paid year', async t => {
  const h = await setup(t, annualConfig);
  h.setSubscription(subscription('price_pro_year', 1, 'active', yearEnd));
  assert.deepEqual(await h.issue('evt_year', checkout({ metadata: { plan: 'pro', billing: 'annual' } })), ok);
  assert.equal(h.row()?.plan, 'pro');
  assert.equal(h.row()?.seats, 1);
  assert.equal(h.row()?.valid_until, new Date(yearEnd * 1000).toISOString());
  assert.equal(h.row()?.key_hash, hashKey(key));
  assert.ok(h.mails[0]?.text.includes('vigyl license activate ' + key));
  assert.deepEqual(await h.validate(key), { status: 200,
    body: { valid: true, plan: 'pro', seats: 1, validUntil: new Date(yearEnd * 1000).toISOString() } });
  // Renewal a year later extends by the invoice's yearly period.
  assert.deepEqual(await h.deliver('evt_year_paid', 'invoice.paid', {
    parent: { subscription_details: { subscription: 'sub_one' } },
    lines: { data: [{ period: { end: nextYearEnd } }] },
  }), ok);
  assert.equal(h.row()?.valid_until, new Date(nextYearEnd * 1000).toISOString());
  // A renewal invoice without line periods falls back to the subscription's own year.
  h.setSubscription(subscription('price_pro_year', 1, 'active', nextYearEnd));
  assert.deepEqual(await h.deliver('evt_year_paid_legacy', 'invoice.paid', { subscription: 'sub_one' }), ok);
  assert.equal(h.row()?.valid_until, new Date(nextYearEnd * 1000).toISOString());
  // A plan change to TEAM annual through the subscription is recognised too.
  assert.deepEqual(await h.deliver('evt_year_team', 'customer.subscription.updated',
    subscription('price_team_year', 1, 'active', nextYearEnd)), ok);
  assert.equal(h.row()?.plan, 'team');
  assert.equal(h.row()?.seats, 10);
  assert.equal(h.mails.length, 1);
});

test('team annual checkout yields ten seats and a year of validity', async t => {
  const h = await setup(t, annualConfig);
  h.setSubscription(subscription('price_team_year', 1, 'active', yearEnd));
  assert.deepEqual(await h.issue('evt_team_year', checkout({ metadata: { plan: 'team', billing: 'annual' } })), ok);
  assert.equal(h.row()?.plan, 'team');
  assert.equal(h.row()?.seats, 10);
  assert.equal(h.row()?.valid_until, new Date(yearEnd * 1000).toISOString());
});

test('the price id decides the plan: tampered or missing metadata cannot upgrade PRO to TEAM', async t => {
  const h = await setup(t, annualConfig);
  h.setSubscription(subscription('price_pro', 1, 'active', periodEnd));
  assert.deepEqual(await h.issue('evt_tampered', checkout({ metadata: { plan: 'team' } })), ok);
  assert.equal(h.row()?.plan, 'pro');
  assert.equal(h.row()?.seats, 1);
  h.setSubscription(subscription('price_pro_year', 1, 'active', yearEnd));
  assert.deepEqual(await h.issue('evt_missing', checkout({ metadata: {} })), ok);
  assert.equal(h.row()?.plan, 'pro');
  assert.equal(h.row()?.valid_until, new Date(yearEnd * 1000).toISOString());
  assert.equal(h.count('licenses'), 1);
});

test('a checkout whose price is not configured issues nothing', async t => {
  const h = await setup(t, annualConfig);
  h.setSubscription(subscription('price_unknown', 1, 'active', yearEnd));
  assert.deepEqual(await h.issue('evt_unknown_price', checkout({ metadata: { plan: 'team' } })), ok);
  assert.equal(h.count('licenses'), 0);
  assert.equal(h.count('stripe_events'), 1);
  assert.equal(h.mails.length, 0);
  // Annual prices that are not configured are unknown prices as well.
  const plain = await setup(t);
  plain.setSubscription(subscription('price_pro_year', 1, 'active', yearEnd));
  assert.deepEqual(await plain.issue('evt_unconfigured', checkout()), ok);
  assert.equal(plain.count('licenses'), 0);
});

async function cors(url: string, method: string, path: string, origin?: string, body?: string) {
  return fetch(url + path, { method, body,
    headers: { 'Content-Type': 'application/json', ...(origin === undefined ? {} : { Origin: origin }) } });
}

const corsNames = ['access-control-allow-origin', 'access-control-allow-methods',
  'access-control-allow-headers', 'access-control-max-age', 'access-control-allow-credentials', 'vary'];
const corsOf = (response: Response) => Object.fromEntries(corsNames.flatMap(name => {
  const value = response.headers.get(name);
  return value === null ? [] : [[name, value]];
}));

test('licence validation allows only listed web origins, with a 204 preflight', async t => {
  const h = await setup(t, annualConfig);
  await h.issue();
  const allowed = (origin: string) => ({ 'access-control-allow-origin': origin, vary: 'Origin',
    'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'Content-Type',
    'access-control-max-age': '600' });
  for (const origin of ['https://vigyl.dev', 'https://www.vigyl.dev']) {
    const response = await cors(h.url, 'POST', '/license/validate', origin, JSON.stringify({ key }));
    assert.equal(response.status, 200);
    assert.deepEqual(corsOf(response), allowed(origin));
    assert.equal(((await response.json()) as { valid: boolean }).valid, true);
    const preflight = await cors(h.url, 'OPTIONS', '/license/validate', origin);
    assert.equal(preflight.status, 204);
    assert.deepEqual(corsOf(preflight), allowed(origin));
    assert.equal(await preflight.text(), '');
  }
  // Errors on the route stay readable by the allowed page.
  const malformed = await cors(h.url, 'POST', '/license/validate', 'https://vigyl.dev', '{}');
  assert.equal(malformed.status, 400);
  assert.equal(corsOf(malformed)['access-control-allow-origin'], 'https://vigyl.dev');
  for (const origin of ['https://evil.test', 'http://vigyl.dev', 'https://vigyl.dev.evil.test',
    'https://VIGYL.dev', 'null', '*', 'https://vigyl.dev/']) {
    const response = await cors(h.url, 'POST', '/license/validate', origin, JSON.stringify({ key }));
    assert.equal(response.status, 200);
    assert.deepEqual(corsOf(response), {}, origin);
    const preflight = await cors(h.url, 'OPTIONS', '/license/validate', origin);
    assert.equal(preflight.status, 204);
    assert.deepEqual(corsOf(preflight), {}, origin);
  }
  const bare = await cors(h.url, 'OPTIONS', '/license/validate');
  assert.equal(bare.status, 204);
  assert.deepEqual(corsOf(bare), {});
});

test('no other route ever sends CORS headers, even to a listed origin', async t => {
  const h = await setup(t, annualConfig);
  const origin = 'https://vigyl.dev';
  const checks: [string, string, string?][] = [
    ['GET', '/health'], ['GET', '/pricing'], ['GET', '/activated'], ['GET', '/'],
    ['POST', '/checkout', JSON.stringify({ plan: 'pro', email: 'owner@example.test' })],
    ['POST', '/webhooks/stripe', '{}'], ['OPTIONS', '/checkout'], ['OPTIONS', '/webhooks/stripe'],
    ['OPTIONS', '/license/validate?x=1'], ['POST', '/license/validate?x=1', '{}'], ['GET', '/license/validate'],
  ];
  for (const [method, path, body] of checks) {
    const response = await fetch(h.url + path, { method, body, redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Origin: origin } });
    assert.deepEqual(corsOf(response), {}, method + ' ' + path);
    if (method === 'OPTIONS') assert.equal(response.status, 404, method + ' ' + path);
  }
  // Without WEB_ORIGINS nothing is allowed at all.
  const plain = await setup(t);
  const response = await cors(plain.url, 'POST', '/license/validate', origin, JSON.stringify({ key }));
  assert.deepEqual(corsOf(response), {});
});

test('config: annual prices optional, duplicate price ids refused, invalid WEB_ORIGINS ignored', t => {
  assert.equal(config.stripePriceProAnnual, undefined);
  assert.equal(config.stripePriceTeamAnnual, undefined);
  assert.deepEqual(config.webOrigins, []);
  assert.equal(loadConfig({ ...baseEnv, STRIPE_PRICE_PRO_ANNUAL: '  ' }).stripePriceProAnnual, undefined);
  assert.equal(annualConfig.stripePriceTeamAnnual, 'price_team_year');
  for (const duplicate of [{ STRIPE_PRICE_PRO_ANNUAL: 'price_pro' }, { STRIPE_PRICE_TEAM_ANNUAL: 'price_team' },
    { STRIPE_PRICE_PRO_ANNUAL: 'price_x', STRIPE_PRICE_TEAM_ANNUAL: 'price_x' }, { STRIPE_PRICE_TEAM: 'price_pro' }]) {
    assert.throws(() => loadConfig({ ...baseEnv, ...duplicate }), /different price id/);
  }
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  const parsed = loadConfig({ ...baseEnv, WEB_ORIGINS: [
    'https://vigyl.dev', 'http://insecure.test', 'https://site.test/path', 'https://user:pw@creds.test',
    '*', 'not a url', 'https://query.test/?a=1', 'https://hash.test/#x', 'https://port.test:8443',
    ' https://vigyl.dev/ ', '', 'https://UPPER.test',
  ].join(',') });
  assert.deepEqual(parsed.webOrigins, ['https://vigyl.dev', 'https://port.test:8443']);
  assert.equal(warnings.length, 1);
  assert.ok(String(warnings[0]?.[0]).includes('Ignoring 8 invalid WEB_ORIGINS entries'));
});

// Enterprise (Month 6 Day 6): optional, offered only with its monthly price.
const enterpriseConfig = loadConfig({ ...baseEnv,
  STRIPE_PRICE_ENTERPRISE: 'price_enterprise', STRIPE_PRICE_ENTERPRISE_ANNUAL: 'price_enterprise_year' });
const enterpriseMonthlyOnly = loadConfig({ ...baseEnv, STRIPE_PRICE_ENTERPRISE: 'price_enterprise' });
const keyFor = (id: string) => deriveKey(config.licenseKeySecret, id);

test('config: Enterprise prices are optional, annual needs monthly, and every price id must differ', () => {
  assert.equal(config.stripePriceEnterprise, undefined);
  assert.equal(config.stripePriceEnterpriseAnnual, undefined);
  assert.equal(enterpriseConfig.stripePriceEnterprise, 'price_enterprise');
  assert.equal(enterpriseConfig.stripePriceEnterpriseAnnual, 'price_enterprise_year');
  assert.equal(loadConfig({ ...baseEnv, STRIPE_PRICE_ENTERPRISE: ' ' }).stripePriceEnterprise, undefined);
  assert.throws(() => loadConfig({ ...baseEnv, STRIPE_PRICE_ENTERPRISE_ANNUAL: 'price_enterprise_year' }),
    /STRIPE_PRICE_ENTERPRISE_ANNUAL needs STRIPE_PRICE_ENTERPRISE/);
  for (const duplicate of [{ STRIPE_PRICE_ENTERPRISE: 'price_pro' }, { STRIPE_PRICE_ENTERPRISE: 'price_team' },
    { STRIPE_PRICE_ENTERPRISE: 'price_x', STRIPE_PRICE_ENTERPRISE_ANNUAL: 'price_x' },
    { STRIPE_PRICE_TEAM_ANNUAL: 'price_y', STRIPE_PRICE_ENTERPRISE: 'price_e', STRIPE_PRICE_ENTERPRISE_ANNUAL: 'price_y' },
    { STRIPE_PRICE_PRO_ANNUAL: 'price_z', STRIPE_PRICE_ENTERPRISE: 'price_z' }]) {
    assert.throws(() => loadConfig({ ...baseEnv, ...duplicate }), /different price id/);
  }
  assert.deepEqual(planForPrice(enterpriseConfig, 'price_enterprise'), { plan: 'enterprise', billing: 'monthly' });
  assert.deepEqual(planForPrice(enterpriseConfig, 'price_enterprise_year'), { plan: 'enterprise', billing: 'annual' });
  assert.deepEqual(planForPrice(enterpriseConfig, 'price_team'), { plan: 'team', billing: 'monthly' });
  assert.equal(planForPrice(config, 'price_enterprise'), undefined);
});

test('Enterprise JSON and form checkout use its price ids and metadata, monthly and annual', async t => {
  const h = await setup(t, enterpriseConfig);
  const email = 'owner@example.test';
  for (const [billing, price, metadata] of [
    ['monthly', 'price_enterprise', { plan: 'enterprise' }],
    ['annual', 'price_enterprise_year', { plan: 'enterprise', billing: 'annual' }],
  ] as const) {
    const expected = sessionParams('enterprise', price, email, metadata);
    assert.deepEqual(await h.request('/checkout', 'POST', JSON.stringify({ plan: 'enterprise', email, billing })),
      { status: 200, body: { url: 'https://checkout.example.test/session' } });
    assert.deepEqual(h.checkouts.at(-1), expected);
    const response = await postBillingForm(h.url, { plan: 'enterprise', billing, email });
    assert.equal(response.status, 303);
    assert.deepEqual(h.checkouts.at(-1), expected);
  }
  // No billing field (the mobile app) is monthly, exactly as for PRO and TEAM.
  await h.request('/checkout', 'POST', JSON.stringify({ plan: 'enterprise', email }));
  assert.deepEqual(h.checkouts.at(-1), sessionParams('enterprise', 'price_enterprise', email, { plan: 'enterprise' }));
  assert.equal(h.priceRetrievals.length, 0);
});

test('Enterprise checkout is a 400 with no Stripe call when it is not configured', async t => {
  const h = await setup(t);
  for (const billing of ['monthly', 'annual', undefined]) {
    assert.deepEqual(await h.request('/checkout', 'POST',
      JSON.stringify({ plan: 'enterprise', email: 'owner@example.test', billing })),
    { status: 400, body: { error: 'This plan is not available' } });
  }
  const response = await postBillingForm(h.url, { plan: 'enterprise', email: 'unique-enterprise@example.test' });
  assertHtml(response, 400);
  const body = await response.text();
  assert.ok(body.includes('This plan is not available.'));
  assert.ok(!body.includes('unique-enterprise'));
  assert.ok(!body.includes('ENTERPRISE'));
  assert.equal(h.checkouts.length, 0);
  assert.equal(h.priceRetrievals.length, 0);
  // Monthly only: annual Enterprise is refused like any plan without an annual price.
  const monthly = await setup(t, enterpriseMonthlyOnly);
  assert.deepEqual(await monthly.request('/checkout', 'POST',
    JSON.stringify({ plan: 'enterprise', email: 'owner@example.test', billing: 'annual' })),
  { status: 400, body: { error: 'Annual billing is not available for this plan' } });
  assert.equal(monthly.checkouts.length, 0);
});

test('an Enterprise subscription issues enterprise with unlimited seats, and its email promises support only', async t => {
  const h = await setup(t, enterpriseConfig);
  h.setSubscription(subscription('price_enterprise', 1, 'active', periodEnd));
  assert.deepEqual(await h.issue('evt_enterprise', checkout({ metadata: { plan: 'enterprise' } })), ok);
  assert.equal(h.row()?.plan, 'enterprise');
  assert.equal(h.row()?.seats, 0);
  assert.deepEqual(await h.validate(key), { status: 200,
    body: { valid: true, plan: 'enterprise', seats: null, validUntil: new Date(periodEnd * 1000).toISOString() } });
  assert.equal(h.mails.length, 1);
  const mail = h.mails[0]!;
  assert.equal(mail.subject, 'Your Vigyl ENTERPRISE license key');
  const lines = mail.text.split(String.fromCharCode(10));
  assert.ok(lines.includes('  ' + key));
  assert.ok(lines.includes('  vigyl license activate ' + key));
  assert.ok(lines.includes('Priority email support: reply to this email.'));
  // The key is random text; check every other word of the email.
  const words = mail.text.split(key).join('');
  assert.ok(!words.includes('SLA'));
  assert.ok(!/uptime/i.test(words));
  assert.ok(!words.includes('99'));
  // Metadata saying TEAM cannot turn an Enterprise price into TEAM either.
  h.setSubscription(subscription('price_enterprise_year', 1, 'active', yearEnd));
  assert.deepEqual(await h.issue('evt_enterprise_year', checkout({ metadata: { plan: 'team', billing: 'annual' } })), ok);
  assert.equal(h.row()?.plan, 'enterprise');
  assert.equal(h.row()?.seats, 0);
  assert.equal(h.row()?.valid_until, new Date(yearEnd * 1000).toISOString());
});

test('PRO and TEAM emails have no priority support line', async t => {
  const h = await setup(t, enterpriseConfig);
  assert.deepEqual(await h.issue(), ok);
  assert.ok(!h.mails[0]!.text.includes('Priority'));
});

test('tampered metadata saying enterprise on a TEAM price stays TEAM with ten seats', async t => {
  const h = await setup(t, enterpriseConfig);
  h.setSubscription(subscription('price_team', 1, 'active', periodEnd));
  assert.deepEqual(await h.issue('evt_tampered_enterprise', checkout({ metadata: { plan: 'enterprise' } })), ok);
  assert.equal(h.row()?.plan, 'team');
  assert.equal(h.row()?.seats, 10);
  assert.equal(((await h.validate(key)).body as { seats: unknown }).seats, 10);
  assert.ok(!h.mails[0]!.text.includes('Priority'));
  // Without Enterprise configured, its price id is unknown and issues nothing.
  const plain = await setup(t);
  plain.setSubscription(subscription('price_enterprise', 1, 'active', periodEnd));
  assert.deepEqual(await plain.issue('evt_unconfigured_enterprise', checkout({ metadata: { plan: 'enterprise' } })), ok);
  assert.equal(plain.count('licenses'), 0);
});

test('a TEAM subscription moved to the Enterprise price becomes enterprise, and back', async t => {
  const h = await setup(t, enterpriseConfig);
  h.setSubscription(subscription('price_team', 1, 'active', periodEnd));
  await h.issue('evt_team', checkout({ metadata: { plan: 'team' } }));
  assert.deepEqual(await h.deliver('evt_up', 'customer.subscription.updated',
    subscription('price_enterprise', 1, 'active', nextEnd)), ok);
  assert.equal(h.row()?.plan, 'enterprise');
  assert.equal(h.row()?.seats, 0);
  assert.equal(((await h.validate(key)).body as { seats: unknown }).seats, null);
  assert.deepEqual(await h.deliver('evt_down', 'customer.subscription.updated',
    subscription('price_team', 1, 'active', nextEnd)), ok);
  assert.equal(h.row()?.plan, 'team');
  assert.equal(h.row()?.seats, 10);
});

test('/license/validate shapes for PRO, TEAM and Enterprise', async t => {
  const h = await setup(t, enterpriseConfig);
  const until = new Date(periodEnd * 1000).toISOString();
  for (const [id, price, quantity] of [['sub_pro', 'price_pro', 2], ['sub_team', 'price_team', 1],
    ['sub_enterprise', 'price_enterprise', 5]] as const) {
    h.setSubscription(subscription(price, quantity, 'active', periodEnd));
    assert.deepEqual(await h.issue('evt_' + id, checkout({ subscription: id })), ok);
  }
  h.db.prepare('UPDATE licenses SET team_id = ? WHERE subscription_id = ?').run('team_fixture', 'sub_enterprise');
  assert.deepEqual(await h.validate(keyFor('sub_pro')),
    { status: 200, body: { valid: true, plan: 'pro', validUntil: until, seats: 2 } });
  assert.deepEqual(await h.validate(keyFor('sub_team')),
    { status: 200, body: { valid: true, plan: 'team', validUntil: until, seats: 10 } });
  assert.deepEqual(await h.validate(keyFor('sub_enterprise')),
    { status: 200, body: { valid: true, plan: 'enterprise', validUntil: until, seats: null, teamId: 'team_fixture' } });
  // The PRO reply is byte for byte what it was before Enterprise existed.
  const raw = await (await fetch(h.url + '/license/validate', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: keyFor('sub_pro') }) })).text();
  assert.equal(raw, JSON.stringify({ valid: true, plan: 'pro', validUntil: until, seats: 2 }));
  h.db.prepare('UPDATE licenses SET active = 0 WHERE subscription_id = ?').run('sub_enterprise');
  assert.deepEqual(await h.validate(keyFor('sub_enterprise')), invalid);
});

test('pricing shows the Enterprise card with its Stripe prices only when configured', async t => {
  const plain = await setup(t);
  const without = await (await fetch(plain.url + '/pricing')).text();
  assert.ok(!without.includes('ENTERPRISE'));
  assert.ok(!without.includes('value="enterprise"'));
  assert.deepEqual(plain.priceRetrievals, ['price_pro', 'price_team']);

  const h = await setup(t, enterpriseConfig);
  const body = await (await fetch(h.url + '/pricing')).text();
  const start = body.indexOf('<h2>ENTERPRISE</h2>');
  assert.ok(start > 0);
  const card = body.slice(start, body.indexOf('</section>', start));
  for (const text of ['USD 123.00 / month', 'Annual: USD 456.00 / year', '<li>Unlimited commands</li>',
    '<li>Unlimited seats</li>', '<li>Team invites</li>', '<li>Priority email support</li>',
    '<input type="hidden" name="plan" value="enterprise">', 'Choose ENTERPRISE',
    '<input type="radio" name="billing" value="annual">']) {
    assert.ok(card.includes(text), text);
  }
  assert.ok(!body.includes('SLA'));
  assert.ok(!/uptime/i.test(body));
  assert.ok(!body.includes('99'));
  assert.deepEqual(h.priceRetrievals.slice().sort(), ['price_enterprise', 'price_enterprise_year', 'price_pro', 'price_team']);

  const monthly = await setup(t, enterpriseMonthlyOnly);
  const monthlyBody = await (await fetch(monthly.url + '/pricing')).text();
  const monthlyCard = monthlyBody.slice(monthlyBody.indexOf('<h2>ENTERPRISE</h2>'));
  assert.ok(monthlyCard.includes('USD 123.00 / month'));
  assert.ok(!monthlyCard.includes('Annual:'));
  assert.ok(!monthlyCard.includes('name="billing"'));
  // A failed price read falls back like the other plans.
  const failing = await setup(t, enterpriseConfig);
  failing.flags.failPrices = true;
  assert.equal((await (await fetch(failing.url + '/pricing')).text()).split('Price shown at checkout').length, 5);
});

test('live round trip: the real daemon activates an Enterprise key with no seat or command limit', async t => {
  const h = await setup(t, enterpriseConfig);
  h.setSubscription(subscription('price_enterprise', 1, 'active', periodEnd));
  assert.deepEqual(await h.issue('evt_live_enterprise', checkout({ metadata: { plan: 'enterprise' } })), ok);
  const delivered = h.mails[0]?.text.split(String.fromCharCode(10)).find(line => line.startsWith('  vgl_'))?.trim();
  assert.ok(delivered);
  const stateDir = mkdtempSync(join(tmpdir(), 'vigyl-billing-enterprise-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const billing = new BillingManager({ stateDir, billingUrl: h.url, now: () => now });
  await billing.init();
  const activated = await billing.activateLicense(delivered);
  assert.equal(activated.success, true, activated.message);
  assert.equal(billing.getUsageSummary().plan, 'enterprise');
  assert.equal(billing.getUsageSummary().limit, null);
  assert.equal(billing.seatLimit(), null);
  // The cached file reloads as Enterprise in a fresh manager, without asking the server.
  const fresh = new BillingManager({ stateDir, billingUrl: 'http://127.0.0.1:1', now: () => now });
  await fresh.init();
  assert.equal(fresh.getUsageSummary().plan, 'enterprise');
  assert.equal(fresh.seatLimit(), null);
});
