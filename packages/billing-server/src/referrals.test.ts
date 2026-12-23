import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Stripe from 'stripe';
import { loadConfig, type Config } from './config';
import { openDatabase } from './db';
import { createServer, REFERRAL_REDIRECT_LIMIT } from './index';
import { deriveKey, hashKey } from './keys';
import { GITHUB } from './portal';
import { checkReferralCoupon, codeFor, CREDIT_CAP, creditKey, generateCode, isReferralCode } from './referrals';
import type { StripeClient } from './webhook';

// Key-shaped values are built at run time so no token-shaped literal sits in the source.
const fake = (prefix: string) => [prefix, 'test', randomBytes(12).toString('hex')].join('_');
const webhookSecret = ['whsec', randomBytes(16).toString('hex')].join('_');
const COUPON = 'vigyl-referral-20';
const baseEnv = {
  STRIPE_SECRET_KEY: fake('sk'), STRIPE_WEBHOOK_SECRET: webhookSecret,
  STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team',
  STRIPE_PRICE_PRO_ANNUAL: 'price_pro_year', STRIPE_PRICE_TEAM_ANNUAL: 'price_team_year',
  LICENSE_KEY_SECRET: 'a'.repeat(32), SMTP_HOST: 'smtp.example.test', SMTP_USER: 'test', SMTP_PASS: 'test',
  PUBLIC_URL: 'https://example.test/', GITHUB_CLIENT_ID: 'Iv1.fixture', GITHUB_CLIENT_SECRET: randomBytes(20).toString('hex'),
};
const onConfig = loadConfig({ ...baseEnv, STRIPE_REFERRAL_COUPON: COUPON });
const offConfig = loadConfig(baseEnv);
const sdk = new Stripe(onConfig.stripeSecretKey);
const DAY = 24 * 60 * 60 * 1000;
const start = Date.parse('2026-12-24T12:00:00.000Z');
const periodEnd = (start + 30 * DAY) / 1000;
const SESSION = '__Host-vigyl_session';

type Sub = { id: string; status: Stripe.Subscription.Status; customer: string;
  items: { data: { price: { id: string }; quantity: number; current_period_end: number }[] } };
type BalanceCall = { customer: string; params: { amount: number; currency: string; description: string;
  metadata: Record<string, string> }; key: string };

async function setup(t: TestContext, config: Config = onConfig) {
  const db = openDatabase(':memory:');
  let time = start;
  const subs = new Map<string, Sub>();
  const checkouts: Stripe.Checkout.SessionCreateParams[] = [];
  const balance: BalanceCall[] = [];
  const stored: { id: string; metadata: Record<string, string> }[] = [];
  const flags = { failBalance: false, loseResponse: false };
  const prices: Record<string, { unit_amount: number; currency: string; recurring: { interval: 'month' | 'year' } }> = {
    price_pro: { unit_amount: 2900, currency: 'usd', recurring: { interval: 'month' } },
    price_team: { unit_amount: 7900, currency: 'usd', recurring: { interval: 'month' } },
    price_pro_year: { unit_amount: 29000, currency: 'usd', recurring: { interval: 'year' } },
    price_team_year: { unit_amount: 79000, currency: 'usd', recurring: { interval: 'year' } },
  };
  const stripe: StripeClient = {
    webhooks: sdk.webhooks,
    subscriptions: { retrieve: async id => {
      const sub = subs.get(id);
      if (!sub) throw new Error('no such subscription');
      return sub;
    } },
    prices: { retrieve: async id => prices[id]! },
    checkout: { sessions: { create: async params => {
      checkouts.push(params);
      return { url: 'https://checkout.example.test/session' };
    } } },
    customers: {
      createBalanceTransaction: async (customer, params, options) => {
        balance.push({ customer, params, key: options.idempotencyKey });
        if (flags.failBalance) throw new Error('fixture failure');
        const entry = { id: 'cbtxn_' + balance.length, metadata: params.metadata };
        stored.push(entry);
        // Stripe made the credit but the reply never arrived.
        if (flags.loseResponse) throw new Error('fixture lost response');
        return entry;
      },
      listBalanceTransactions: async () => ({ data: [...stored] }),
    },
  };
  const github = { emails: [{ email: 'referrer@example.test', verified: true }] };
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === GITHUB.token) return Response.json({ access_token: randomBytes(16).toString('hex') });
    if (url === GITHUB.api + '/user/emails') return Response.json(github.emails);
    throw new Error('Unexpected fetch ' + url);
  }) as typeof fetch;
  const server = createServer({ config, db, stripe, clock: () => new Date(time),
    mailer: { sendMail: async () => undefined }, github: { fetch: fakeFetch } });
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

  const insert = db.prepare(`INSERT INTO licenses (key_hash, subscription_id, customer_id, email, plan, seats, valid_until, active)
    VALUES (?, ?, ?, ?, 'pro', 1, ?, ?)`);
  // A paying referrer: licence row plus its Stripe subscription.
  function referrer(id = 'sub_ref', email = 'referrer@example.test', options: { price?: string; active?: number;
      status?: Stripe.Subscription.Status; customer?: string } = {}) {
    const customer = options.customer ?? 'cus_' + id;
    insert.run(hashKey(deriveKey(config.licenseKeySecret, id)), id, customer, email,
      new Date(time + 30 * DAY).toISOString(), options.active ?? 1);
    subs.set(id, { id, status: options.status ?? 'active', customer,
      items: { data: [{ price: { id: options.price ?? 'price_pro' }, quantity: 1, current_period_end: periodEnd }] } });
    return codeFor(db, id, new Date(time).toISOString());
  }

  const deliver = async (id: string, type: string, object: object) => {
    const payload = JSON.stringify({ id, type, data: { object } });
    const response = await fetch(base + '/webhooks/stripe', { method: 'POST', body: payload,
      headers: { 'Content-Type': 'application/json',
        'stripe-signature': sdk.webhooks.generateTestHeaderString({ payload, secret: webhookSecret }) } });
    return response.json();
  };
  // checkout.session.completed for a new subscription sold with code.
  function referred(sub: string, code: string | undefined, email = 'new@example.test', customer = 'cus_' + sub) {
    subs.set(sub, { id: sub, status: 'active', customer,
      items: { data: [{ price: { id: 'price_pro' }, quantity: 1, current_period_end: periodEnd }] } });
    return deliver('evt_checkout_' + sub, 'checkout.session.completed', {
      mode: 'subscription', metadata: { plan: 'pro', ...(code ? { referral_code: code } : {}) },
      customer_details: { email }, subscription: sub, customer,
    });
  }
  function paid(sub: string, invoice: string, amount: number, reason = 'subscription_create', event = 'evt_' + invoice) {
    return deliver(event, 'invoice.paid', { id: invoice, billing_reason: reason, amount_paid: amount,
      parent: { subscription_details: { subscription: sub } }, lines: { data: [{ period: { end: periodEnd } }] } });
  }
  const referral = (sub: string) => db.prepare('SELECT * FROM referrals WHERE referred_subscription_id = ?').get(sub) as
    { id: number; status: string; reason: string | null; amount: number | null; balance_transaction_id: string | null;
      attempted_at: string | null } | undefined;
  const dump = () => JSON.stringify(['referral_codes', 'referrals', 'licenses', 'stripe_events', 'first_invoices']
    .map(table => db.prepare('SELECT * FROM ' + table).all()));

  function request(path: string, options: { method?: string; cookie?: string; form?: Record<string, string>;
      json?: object } = {}) {
    return fetch(base + path, {
      method: options.method ?? (options.form || options.json ? 'POST' : 'GET'), redirect: 'manual',
      headers: {
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(options.json ? { 'Content-Type': 'application/json' } : {}),
      },
      body: options.form ? new URLSearchParams(options.form).toString() : options.json ? JSON.stringify(options.json) : undefined,
    });
  }
  async function signIn(emails?: { email: string; verified: boolean }[]) {
    if (emails) github.emails = emails;
    const begin = await request('/auth/github', { form: {} });
    const state = new URL(begin.headers.get('location')!).searchParams.get('state')!;
    const back = await request('/auth/github/callback?code=fixture&state=' + state,
      { cookie: '__Host-vigyl_oauth_state=' + state });
    const set = back.headers.getSetCookie().find(line => line.startsWith(SESSION + '='))!;
    return SESSION + '=' + set.split(';')[0]!.slice(SESSION.length + 1);
  }

  return { db, base, subs, checkouts, balance, stored, flags, referrer, referred, paid, deliver, referral, dump,
    request, signIn, advance: (ms: number) => { time += ms; }, now: () => time };
}

test('codes are ref_ plus eight of [a-z0-9], unbiased by rejection sampling, unique, one per subscription', () => {
  for (let i = 0; i < 200; i++) assert.ok(isReferralCode(generateCode()));
  // Bytes 252 to 255 are dropped; 0 and 36 are a, 26 is 0, 35, 71 and 251 are 9.
  const bytes = [252, 253, 254, 255, 0, 35, 251, 36, 25, 26, 71, 1];
  assert.equal(generateCode(size => Buffer.from(bytes.splice(0, size))), 'ref_a99az09b');
  for (const bad of ['ref_ABCDEFGH', 'ref_abc', 'ref_abcdefghi', 'REF_abcdefgh', 'ref-abcdefgh', ' ref_abcdefgh', 1]) {
    assert.equal(isReferralCode(bad), false, String(bad));
  }
  const db = openDatabase(':memory:');
  try {
    const now = new Date(start).toISOString();
    const fixed = (code: string) => () => Buffer.from(code.split('').map(c => '0123456789'.includes(c)
      ? 26 + Number(c) : c.charCodeAt(0) - 97));
    assert.equal(codeFor(db, 'sub_a', now, fixed('aaaaaaaa')), 'ref_aaaaaaaa');
    assert.equal(codeFor(db, 'sub_a', now, fixed('bbbbbbbb')), 'ref_aaaaaaaa', 'one code per subscription');
    // The same random output for another subscription collides, so it draws again.
    const draws = ['aaaaaaaa', 'aaaaaaaa', 'cccccccc'];
    assert.equal(codeFor(db, 'sub_b', now, () => fixed(draws.shift()!)()), 'ref_cccccccc');
    assert.throws(() => codeFor(db, 'sub_c', now, fixed('aaaaaaaa')), /unique referral code/);
  } finally {
    db.close();
  }
});

test('GET /r/<code> checks the format only and 303s to its own /pricing?ref=, writing nothing', async t => {
  const h = await setup(t);
  const code = h.referrer();
  const before = h.dump();
  for (const candidate of [code, 'ref_zzzzzzzz']) {
    const response = await h.request('/r/' + candidate);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/pricing?ref=' + candidate);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const bad of ['ref_ABCDEFGH', 'ref_abc', code + 'x', code + '/x', 'https:%2F%2Fevil.test', '']) {
    const response = await h.request('/r/' + bad);
    assert.equal(response.status, 404, bad);
    assert.equal(response.headers.get('location'), null);
  }
  assert.equal(h.dump(), before, 'no database write');
});

test('GET /r is rate limited in one rolling window, and the window rolls', async t => {
  const h = await setup(t);
  for (let i = 0; i < REFERRAL_REDIRECT_LIMIT; i++) assert.equal((await h.request('/r/ref_abcdefgh')).status, 303);
  const limited = await h.request('/r/ref_abcdefgh');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  h.advance(61_000);
  assert.equal((await h.request('/r/ref_abcdefgh')).status, 303);
});

test('/pricing keeps a well-formed ref in every plan form, and a refused form keeps it too', async t => {
  const h = await setup(t);
  const page = await (await h.request('/pricing?ref=ref_abcdefgh')).text();
  assert.equal(page.match(/name="ref" value="ref_abcdefgh"/g)?.length, 2);
  assert.ok(page.includes('no promotion-code field'));
  const plain = await (await h.request('/pricing')).text();
  assert.ok(!plain.includes('name="ref"'));
  assert.ok(plain.includes('Have a promotion code?'));
  const bad = await (await h.request('/pricing?ref=' + encodeURIComponent('"><script>'))).text();
  assert.ok(!bad.includes('name="ref"') && !bad.includes('<script>'));
  const refused = await h.request('/checkout', { form: { plan: 'pro', email: 'not-an-email', ref: 'ref_abcdefgh' } });
  assert.equal(refused.status, 400);
  assert.ok((await refused.text()).includes('name="ref" value="ref_abcdefgh"'));
});

test('checkout with a valid code carries the referral coupon and no promotion-code field (JSON and form)', async t => {
  const h = await setup(t);
  const code = h.referrer();
  const expected = {
    mode: 'subscription', customer_email: 'new@example.test', line_items: [{ price: 'price_pro', quantity: 1 }],
    success_url: 'https://example.test/activated?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: 'https://example.test/pricing?ref=' + code,
    metadata: { plan: 'pro', referral_code: code }, discounts: [{ coupon: COUPON }],
  };
  const json = await h.request('/checkout', { json: { plan: 'pro', email: 'new@example.test', ref: code } });
  assert.equal(json.status, 200);
  assert.deepEqual(h.checkouts.at(-1), expected);
  const form = await h.request('/checkout', { form: { plan: 'pro', email: 'new@example.test', ref: code } });
  assert.equal(form.status, 303);
  assert.deepEqual(h.checkouts.at(-1), expected);
  await h.request('/checkout', { json: { plan: 'pro', email: 'new@example.test', billing: 'annual', ref: code } });
  assert.deepEqual(h.checkouts.at(-1), { ...expected, line_items: [{ price: 'price_pro_year', quantity: 1 }],
    metadata: { plan: 'pro', billing: 'annual', referral_code: code } });
});

test('an unknown, inactive, expired, self or client-made discount gets the plain checkout, with the same reply', async t => {
  const h = await setup(t);
  const plain = {
    mode: 'subscription', customer_email: 'new@example.test', line_items: [{ price: 'price_pro', quantity: 1 }],
    success_url: 'https://example.test/activated?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: 'https://example.test/pricing', metadata: { plan: 'pro' }, allow_promotion_codes: true,
  };
  const inactive = h.referrer('sub_gone', 'gone@example.test', { active: 0 });
  const expired = h.referrer('sub_old', 'old@example.test');
  h.db.prepare("UPDATE licenses SET valid_until = '2026-01-01T00:00:00.000Z' WHERE subscription_id = 'sub_old'").run();
  const own = h.referrer('sub_me', 'NEW@example.test');
  const baseline = await (await h.request('/checkout', { json: { plan: 'pro', email: 'new@example.test' } })).json();
  assert.deepEqual(h.checkouts.at(-1), plain);
  const cases: object[] = [{ ref: 'ref_zzzzzzzz' }, { ref: inactive }, { ref: expired }, { ref: own },
    { ref: 'REF_ABCDEFGH' }, { ref: ['x'] }, { discounts: [{ coupon: 'free' }] }, { ref: 'ref_zzzzzzzz', coupon: COUPON }];
  for (const extra of cases) {
    const response = await h.request('/checkout', { json: { plan: 'pro', email: 'new@example.test', ...extra } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), baseline, JSON.stringify(extra));
    assert.deepEqual(h.checkouts.at(-1), plain, JSON.stringify(extra));
  }
});

test('with STRIPE_REFERRAL_COUPON unset: links 404, ref is ignored, no portal section', async t => {
  const h = await setup(t, offConfig);
  const code = h.referrer();
  assert.equal((await h.request('/r/' + code)).status, 404);
  assert.ok(!(await (await h.request('/pricing?ref=' + code)).text()).includes('name="ref"'));
  await h.request('/checkout', { json: { plan: 'pro', email: 'new@example.test', ref: code } });
  assert.equal(h.checkouts.at(-1)!.allow_promotion_codes, true);
  assert.equal(h.checkouts.at(-1)!.discounts, undefined);
  const page = await (await h.request('/account', { cookie: await h.signIn() })).text();
  assert.ok(page.includes('PRO') && !page.includes('Referrals') && !page.includes('/r/'));
});

test("the first paid invoice credits the referrer once; replays and later invoices do not", async t => {
  const h = await setup(t);
  const code = h.referrer();
  await h.referred('sub_new', code);
  assert.equal(h.referral('sub_new')?.status, 'pending');
  assert.equal(h.balance.length, 0, 'checkout completion alone credits nothing');
  await h.paid('sub_new', 'in_first', 2320);
  const row = h.referral('sub_new')!;
  assert.equal(row.status, 'credited');
  assert.equal(row.amount, 2900);
  assert.equal(row.balance_transaction_id, 'cbtxn_1');
  assert.deepEqual(h.balance, [{ customer: 'cus_sub_ref', key: creditKey({ id: row.id, referred_subscription_id: 'sub_new' }),
    params: { amount: -2900, currency: 'usd', description: 'Vigyl referral credit',
      metadata: { vigyl_referral: 'vigyl-referral-' + row.id + '-sub_new' } } }]);
  assert.deepEqual(await h.paid('sub_new', 'in_first', 2320), { received: true, duplicate: true });
  await h.paid('sub_new', 'in_second', 2900, 'subscription_cycle');
  await h.referred('sub_new', code);
  assert.equal(h.balance.length, 1);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM referrals').get()!.n, 1);
});

test('an annual referrer is credited the annual price divided by 12, rounded down', async t => {
  const h = await setup(t);
  const code = h.referrer('sub_ref', 'referrer@example.test', { price: 'price_pro_year' });
  await h.referred('sub_new', code);
  await h.paid('sub_new', 'in_first', 2320);
  assert.equal(h.balance[0]!.params.amount, -2416);
});

test('an invoice.paid that arrives before the checkout still qualifies it; a zero first invoice never does', async t => {
  const h = await setup(t);
  const code = h.referrer();
  await h.paid('sub_early', 'in_early', 2320);
  await h.referred('sub_early', code);
  assert.equal(h.referral('sub_early')?.status, 'credited');
  await h.referred('sub_free', code);
  await h.paid('sub_free', 'in_free', 0);
  assert.deepEqual([h.referral('sub_free')?.status, h.referral('sub_free')?.reason], ['not_credited', 'unpaid']);
  await h.paid('sub_free', 'in_free_2', 2900, 'subscription_cycle');
  await h.paid('sub_zero', 'in_zero', 0);
  await h.referred('sub_zero', code);
  assert.deepEqual([h.referral('sub_zero')?.status, h.referral('sub_zero')?.reason], ['not_credited', 'unpaid']);
  assert.equal(h.balance.length, 1);
});

test('only the subscription_create invoice is the first one: a later invoice arriving first never qualifies', async t => {
  const h = await setup(t);
  const code = h.referrer();
  await h.referred('sub_late', code);
  // Stripe events can arrive out of order: a renewal or an update invoice seen before the first one must not credit.
  await h.paid('sub_late', 'in_cycle', 2900, 'subscription_cycle');
  await h.paid('sub_late', 'in_update', 1500, 'subscription_update');
  assert.equal(h.referral('sub_late')?.status, 'pending');
  assert.equal(h.balance.length, 0);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM first_invoices WHERE subscription_id = ?').get('sub_late')!.n, 0);
  await h.paid('sub_late', 'in_first', 2320);
  assert.equal(h.referral('sub_late')?.status, 'credited');
  assert.equal(h.balance.length, 1);
});

test('self-referral by email or by Stripe customer id is recorded and not credited', async t => {
  const h = await setup(t);
  const code = h.referrer();
  await h.referred('sub_self_mail', code, 'Referrer@Example.test');
  await h.paid('sub_self_mail', 'in_a', 2320);
  await h.referred('sub_self_cus', code, 'other@example.test', 'cus_sub_ref');
  await h.paid('sub_self_cus', 'in_b', 2320);
  for (const sub of ['sub_self_mail', 'sub_self_cus']) {
    assert.deepEqual([h.referral(sub)?.status, h.referral(sub)?.reason], ['not_credited', 'self'], sub);
  }
  assert.equal(h.balance.length, 0);
});

test('an inactive referrer is not credited, in our records or in Stripe', async t => {
  const h = await setup(t);
  const code = h.referrer();
  await h.referred('sub_one', code);
  h.db.prepare("UPDATE licenses SET active = 0 WHERE subscription_id = 'sub_ref'").run();
  await h.paid('sub_one', 'in_one', 2320);
  assert.deepEqual([h.referral('sub_one')?.status, h.referral('sub_one')?.reason], ['not_credited', 'cancelled']);
  h.db.prepare("UPDATE licenses SET active = 1 WHERE subscription_id = 'sub_ref'").run();
  h.subs.get('sub_ref')!.status = 'canceled';
  await h.referred('sub_two', code);
  await h.paid('sub_two', 'in_two', 2320);
  assert.deepEqual([h.referral('sub_two')?.status, h.referral('sub_two')?.reason], ['not_credited', 'cancelled']);
  assert.equal(h.balance.length, 0);
});

test('a subscription cancelled before its first payment ends its referral', async t => {
  const h = await setup(t);
  const code = h.referrer();
  await h.referred('sub_quit', code);
  await h.deliver('evt_quit', 'customer.subscription.deleted', { id: 'sub_quit' });
  await h.paid('sub_quit', 'in_late', 2320);
  assert.deepEqual([h.referral('sub_quit')?.status, h.referral('sub_quit')?.reason], ['not_credited', 'cancelled']);
  assert.equal(h.balance.length, 0);
});

test('the 13th credit within 365 days is recorded but not credited; older credits fall out of the window', async t => {
  const h = await setup(t);
  const code = h.referrer();
  for (let i = 1; i <= CREDIT_CAP; i++) {
    await h.referred('sub_n' + i, code, 'n' + i + '@example.test');
    await h.paid('sub_n' + i, 'in_n' + i, 2320);
    h.advance(DAY);
  }
  assert.equal(h.balance.length, CREDIT_CAP);
  await h.referred('sub_over', code, 'over@example.test');
  await h.paid('sub_over', 'in_over', 2320);
  assert.deepEqual([h.referral('sub_over')?.status, h.referral('sub_over')?.reason], ['not_credited', 'cap']);
  assert.equal(h.balance.length, CREDIT_CAP);
  // 365 days after the first credit it no longer counts.
  h.advance(365 * DAY - CREDIT_CAP * DAY + 1000);
  h.subs.get('sub_ref')!.items.data[0]!.current_period_end = (h.now() + 30 * DAY) / 1000;
  h.db.prepare('UPDATE licenses SET valid_until = ? WHERE subscription_id = ?')
    .run(new Date(h.now() + 30 * DAY).toISOString(), 'sub_ref');
  await h.referred('sub_later', code, 'later@example.test');
  await h.paid('sub_later', 'in_later', 2320);
  assert.equal(h.referral('sub_later')?.status, 'credited');
});

test('a Stripe failure leaves the referral pending; the next paid invoice retries with the same key', async t => {
  const h = await setup(t);
  const code = h.referrer();
  await h.referred('sub_new', code);
  h.flags.failBalance = true;
  assert.deepEqual(await h.paid('sub_new', 'in_first', 2320), { received: true });
  assert.equal(h.referral('sub_new')?.status, 'pending');
  assert.ok(h.referral('sub_new')?.attempted_at);
  h.flags.failBalance = false;
  await h.paid('sub_new', 'in_second', 2900, 'subscription_cycle');
  assert.equal(h.referral('sub_new')?.status, 'credited');
  assert.equal(h.balance.length, 2);
  assert.equal(h.balance[0]!.key, h.balance[1]!.key);
  assert.deepEqual(h.balance[0]!.params, h.balance[1]!.params);
});

test('a credit Stripe made whose reply was lost is found by its key, not made twice', async t => {
  const h = await setup(t);
  const code = h.referrer();
  await h.referred('sub_new', code);
  h.flags.loseResponse = true;
  await h.paid('sub_new', 'in_first', 2320);
  assert.equal(h.referral('sub_new')?.status, 'pending');
  h.flags.loseResponse = false;
  await h.paid('sub_new', 'in_second', 2900, 'subscription_cycle');
  assert.equal(h.referral('sub_new')?.status, 'credited');
  assert.equal(h.referral('sub_new')?.balance_transaction_id, 'cbtxn_1');
  assert.equal(h.balance.length, 1, 'no second create');
});

test("the portal shows the code, link and counts on the signed-in user's own licences only", async t => {
  const h = await setup(t);
  const code = h.referrer();
  const other = h.referrer('sub_other', 'someone@example.test');
  h.referrer('sub_expired', 'referrer@example.test', { active: 0 });
  await h.referred('sub_new', code);
  await h.paid('sub_new', 'in_first', 2320);
  await h.referred('sub_wait', code, 'wait@example.test');
  const page = await (await h.request('/account', { cookie: await h.signIn() })).text();
  assert.ok(page.includes('<code>' + code + '</code>'));
  assert.ok(page.includes('<code>https://example.test/r/' + code + '</code>'));
  assert.ok(page.includes('<dt>Referred</dt><dd>2</dd>'));
  assert.ok(page.includes('<dt>Credited</dt><dd>1</dd>'));
  assert.ok(page.includes('<dt>Pending</dt><dd>1</dd>'));
  assert.ok(!page.includes(other), "another customer's code is not shown");
  assert.equal(page.match(/<h3>Referrals<.h3>/g)?.length, 1, 'an inactive licence has no referral section');
  assert.ok(!page.includes('sub_') && !page.includes('cus_') && !page.includes('vgl_'));
  // A first view makes the code; another user's licence never gets one from this session.
  const stranger = await (await h.request('/account', { cookie: await h.signIn([{ email: 'x@example.test', verified: true }]) })).text();
  assert.ok(!stranger.includes('ref_'));
});

test('an older database gains the referral tables on start; a second start changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vigyl-ref-'));
  try {
    const path = join(dir, 'billing.db');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE licenses (key_hash TEXT PRIMARY KEY, subscription_id TEXT UNIQUE NOT NULL, customer_id TEXT,
      email TEXT NOT NULL, plan TEXT NOT NULL CHECK(plan IN ('pro','team')), seats INTEGER NOT NULL, team_id TEXT,
      valid_until TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, email_sent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT, updated_at TEXT);
      CREATE TABLE stripe_events (event_id TEXT PRIMARY KEY, type TEXT, processed_at TEXT);
      INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until)
        VALUES ('h1', 'sub_old', 'old@example.test', 'pro', 1, '2027-01-01T00:00:00.000Z');`);
    old.close();
    const tables = (db: DatabaseSync) => (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') ORDER BY name")
      .all() as { name: string }[]).map(row => row.name).join(',');
    let db = openDatabase(path);
    const after = tables(db);
    for (const name of ['referral_codes', 'referrals', 'first_invoices', 'referrals_referrer']) assert.ok(after.includes(name), name);
    const code = codeFor(db, 'sub_old', new Date(start).toISOString());
    db.close();
    db = openDatabase(path);
    assert.equal(tables(db), after);
    assert.equal(codeFor(db, 'sub_old', new Date(start).toISOString()), code);
    assert.equal(db.prepare('SELECT count(*) AS n FROM licenses').get()!.n, 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the start-up coupon check names what is wrong and never throws', async () => {
  const coupon = (value: object | Error) => ({ coupons: { retrieve: async () => {
    if (value instanceof Error) throw value;
    return value;
  } } });
  assert.deepEqual(await checkReferralCoupon(coupon({ valid: true, percent_off: 20, duration: 'repeating',
    duration_in_months: 3 }), COUPON), []);
  assert.equal((await checkReferralCoupon(coupon({ valid: true, percent_off: 20, duration: 'once',
    duration_in_months: null }), COUPON)).length, 1);
  assert.equal((await checkReferralCoupon(coupon({ valid: false, percent_off: 40, duration: 'forever' }), COUPON)).length, 3);
  assert.match((await checkReferralCoupon(coupon(new Error('No such coupon')), COUPON))[0]!, /could not be read/);
});

test('an unusual STRIPE_REFERRAL_COUPON value leaves referrals off', () => {
  assert.equal(loadConfig({ ...baseEnv, STRIPE_REFERRAL_COUPON: 'bad coupon' }).stripeReferralCoupon, undefined);
  assert.equal(loadConfig({ ...baseEnv, STRIPE_REFERRAL_COUPON: '  ' }).stripeReferralCoupon, undefined);
  assert.equal(onConfig.stripeReferralCoupon, COUPON);
});
