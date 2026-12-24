import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Stripe from 'stripe';
import { parseCreditPacks, parseDomains, parseExperts } from './business-config';
import { loadConfig, type Config } from './config';
import { creditKey, creditTotal } from './credits';
import { openDatabase } from './db';
import { createServer } from './index';
import { deriveKey, deriveOrgKey, hashKey } from './keys';
import { boardStatus, reportCsv, AMBER_AFTER_MS, RED_AFTER_MS } from './msp';
import { GITHUB } from './portal';
import { isStudentEmail, parseRepo } from './programs';
import type { Mailer, StripeClient } from './webhook';

// Part 2 features 109-114. Every secret-shaped fixture is built at run time:
// no token-shaped literal sits in this file.
const fake = (prefix: string) => [prefix, randomBytes(18).toString('base64url')].join('_');
const webhookSecret = fake(['wh', 'sec'].join(''));
const adminKey = 'k'.repeat(32);
const now = Date.parse('2026-12-25T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const SESSION = '__Host-vigyl_session';
const STATE = '__Host-vigyl_oauth_state';
const OSS_STATE = '__Host-vigyl_oss_state';
const ORIGIN = 'https://example.test';
const sdk = new Stripe('test');
const NL = String.fromCharCode(10);

function env(extra: Record<string, string> = {}) {
  return {
    STRIPE_SECRET_KEY: 'test', STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team', STRIPE_PRICE_MSP: 'price_msp',
    LICENSE_KEY_SECRET: 'a'.repeat(32), SMTP_HOST: 'smtp.example.test',
    SMTP_USER: 'test', SMTP_PASS: 'test', PUBLIC_URL: 'https://example.test/',
    GITHUB_CLIENT_ID: 'Iv1.fixture', GITHUB_CLIENT_SECRET: randomBytes(20).toString('hex'),
    ADMIN_KEY: adminKey,
    CREDIT_PACKS: '500:price_c500,2000:price_c2000',
    STUDENT_OSS_PROGRAM: 'on', STUDENT_DOMAINS: 'school.example',
    AFFILIATE_PROGRAM: 'on',
    ...extra,
  };
}

function expertsFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'vigyl-p2biz-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'experts.json');
  writeFileSync(file, JSON.stringify({ experts: [
    { id: 'ana', name: 'Ana Ops', skills: ['kubernetes', 'postgres'], rate: 'USD 120 / hour' },
  ] }));
  return file;
}

type Mail = Parameters<Mailer['sendMail']>[0];

async function setup(t: TestContext, extra: Record<string, string> = {}) {
  const config: Config = loadConfig(env({ EXPERTS_PATH: expertsFile(t), ...extra }));
  const db = openDatabase(':memory:');
  let time = now;
  const mails: Mail[] = [];
  const checkouts: Stripe.Checkout.SessionCreateParams[] = [];
  let emails: { email: string; verified: boolean }[] = [];
  let login = 'maintainer';
  let permissions: Record<string, boolean> = {};
  const githubCalls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    githubCalls.push(url);
    if (url === GITHUB.token) return Response.json({ access_token: fake('gho'), token_type: 'bearer' });
    if (url === GITHUB.api + '/user/emails') return Response.json(emails);
    if (url === GITHUB.api + '/user') return Response.json({ login });
    if (url.startsWith(GITHUB.api + '/repos/')) {
      return url.endsWith('/missing') ? new Response('{}', { status: 404 }) : Response.json({ permissions });
    }
    throw new Error('Unexpected fetch');
  }) as typeof fetch;
  let lineItems: { price: { id: string }; quantity: number }[] = [{ price: { id: 'price_c500' }, quantity: 1 }];
  let retrieved = { id: 'sub_new', status: 'active' as Stripe.Subscription.Status,
    items: { data: [{ price: { id: 'price_pro' }, quantity: 1, current_period_end: (now + 30 * DAY) / 1000 }] } };
  const unexpected = (): never => { throw new Error('Unexpected external call'); };
  const stripe: StripeClient = {
    webhooks: sdk.webhooks, subscriptions: { retrieve: async () => retrieved },
    prices: { retrieve: unexpected },
    checkout: { sessions: {
      create: async params => { checkouts.push(params); return { url: 'https://checkout.example.test/s' }; },
      listLineItems: async () => ({ data: lineItems }),
    } },
  };
  const server = createServer({
    config, db, stripe, clock: () => new Date(time),
    mailer: { sendMail: async message => { mails.push(message); } },
    github: { fetch: fakeFetch, endpoints: { ...GITHUB, timeoutMs: 50 } },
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
  const base = 'http://127.0.0.1:' + address.port;

  async function signIn(...addresses: string[]): Promise<string> {
    emails = addresses.map(email => ({ email, verified: true }));
    const started = await fetch(base + '/auth/github', { method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const done = await fetch(base + '/auth/github/callback?code=fixture&state=' + state,
      { redirect: 'manual', headers: { Cookie: STATE + '=' + state } });
    assert.equal(done.status, 303);
    return done.headers.getSetCookie().find(line => line.startsWith(SESSION + '='))!.split(';')[0]!;
  }

  const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
  async function page(path: string, cookie: string) {
    const response = await fetch(base + path, { headers: { Cookie: cookie }, redirect: 'manual' });
    return { status: response.status, text: await response.text() };
  }
  async function form(path: string, cookie: string, fields: Record<string, string>) {
    const response = await fetch(base + path, { method: 'POST', redirect: 'manual',
      headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString() });
    return { status: response.status, text: await response.text(), headers: response.headers };
  }
  async function json(path: string, body?: object, headers: Record<string, string> = {}) {
    const response = await fetch(base + path, { method: body === undefined && !headers.post ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let parsed: any = undefined;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    return { status: response.status, body: parsed, text, headers: response.headers };
  }
  function deliver(id: string, type: string, object: object, secret = webhookSecret) {
    const payload = JSON.stringify({ id, type, data: { object } });
    return json('/webhooks/stripe', JSON.parse(payload), {
      'stripe-signature': sdk.webhooks.generateTestHeaderString({ payload, secret }) });
  }
  const admin = (path: string, method = 'GET', body?: object) => json(path, body,
    { Authorization: 'Bearer ' + adminKey, ...(method === 'POST' ? { post: '1' } : {}) });
  const validate = async (key: string, extraBody: object = {}) => (await json('/license/validate', { key, ...extraBody })).body;
  const keyFromMail = (mail: Mail | undefined) => mail?.text.split(NL).map(line => line.trim()).find(line => line.startsWith('vgl_')) ?? '';

  function licence(subscription: string, email: string, plan = 'pro', customer: string | null = 'cus_' + subscription) {
    db.prepare(`INSERT INTO licenses (key_hash, subscription_id, customer_id, email, plan, seats, valid_until, active)
      VALUES (?, ?, ?, ?, ?, 10, ?, 1)`).run(hashKey(deriveKey(config.licenseKeySecret, subscription)), subscription,
      customer, email, plan, new Date(now + 30 * DAY).toISOString());
    return deriveKey(config.licenseKeySecret, subscription);
  }

  return { db, base, config, mails, checkouts, githubCalls, signIn, page, form, json, deliver, admin, validate, keyFromMail,
    licence, csrfOf,
    setPermissions: (value: Record<string, boolean>, user = 'maintainer') => { permissions = value; login = user; },
    setLineItems: (value: typeof lineItems) => { lineItems = value; },
    setSubscription: (value: typeof retrieved) => { retrieved = value; },
    advance: (ms: number) => { time += ms; } };
}

const creditSession = (id: string, email: string, overrides: object = {}) => ({
  id, object: 'checkout.session', mode: 'payment', payment_status: 'paid', amount_total: 900, currency: 'usd',
  customer_details: { email }, metadata: { kind: 'credits', pack: '500' }, payment_intent: 'pi_' + id, ...overrides,
});

// ---------------------------------------------------------------------------
// 109: credit packs
// ---------------------------------------------------------------------------

test('credit packs: config parsing refuses bad entries, repeats and plan prices', () => {
  assert.deepEqual(parseCreditPacks('500:price_a, 2000:price_b').map(pack => [pack.id, pack.credits, pack.stripePrice]),
    [['500', 500, 'price_a'], ['2000', 2000, 'price_b']]);
  for (const bad of ['0:price_a', 'x:price_a', '500', '500:price a', '500:price_a,500:price_b', '500:price_a,600:price_a']) {
    assert.throws(() => parseCreditPacks(bad), Error, bad);
  }
  const clash = loadConfig(env({ CREDIT_PACKS: '500:price_pro' }));
  assert.deepEqual(clash.business.creditPacks, []);
});

test('credit checkout: the pack decides the price; unknown packs and bad emails are refused', async t => {
  const h = await setup(t);
  const made = await h.json('/checkout/credits', { pack: '2000', email: 'buyer@example.test' });
  assert.equal(made.status, 200);
  assert.equal(made.body.url, 'https://checkout.example.test/s');
  const params = h.checkouts[0]!;
  assert.equal(params.mode, 'payment');
  assert.deepEqual(params.line_items, [{ price: 'price_c2000', quantity: 1 }]);
  assert.deepEqual(params.metadata, { kind: 'credits', pack: '2000' });
  assert.equal((await h.json('/checkout/credits', { pack: '999', email: 'buyer@example.test' })).status, 400);
  assert.equal((await h.json('/checkout/credits', { pack: '500', email: 'nope' })).status, 400);
  const pageText = await (await fetch(h.base + '/credits')).text();
  assert.match(pageText, /do not expire/);
});

test('credit webhook: signed events only; credits land on one account per email and its key validates', async t => {
  const h = await setup(t);
  // A forged signature changes nothing.
  const forged = await h.deliver('evt_forged', 'checkout.session.completed', creditSession('cs_1', 'Buyer@Example.test'),
    fake(['wh', 'sec'].join('')));
  assert.equal(forged.status, 400);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM credit_accounts').get()!.n, 0);

  assert.equal((await h.deliver('evt_1', 'checkout.session.completed', creditSession('cs_1', 'Buyer@Example.test'))).status, 200);
  const key = h.keyFromMail(h.mails[0]);
  assert.ok(key.startsWith('vgl_'));
  assert.equal(h.mails[0]!.to, 'buyer@example.test');
  const reply = await h.validate(key);
  assert.equal(reply.valid, true);
  assert.equal(reply.plan, 'free');
  assert.deepEqual(reply.credits, { total: 500 });
  assert.ok(Date.parse(reply.validUntil) > now);

  // A replay adds nothing; a second pack on the same email tops up the same key.
  await h.deliver('evt_1', 'checkout.session.completed', creditSession('cs_1', 'buyer@example.test'));
  h.setLineItems([{ price: { id: 'price_c2000' }, quantity: 1 }]);
  await h.deliver('evt_2', 'checkout.session.completed',
    creditSession('cs_2', 'buyer@example.test', { metadata: { kind: 'credits', pack: '2000' } }));
  assert.equal(h.keyFromMail(h.mails[1]), key);
  assert.deepEqual((await h.validate(key)).credits, { total: 2500 });

  // Metadata naming a bigger pack than the price paid adds nothing.
  h.setLineItems([{ price: { id: 'price_c500' }, quantity: 1 }]);
  await h.deliver('evt_3', 'checkout.session.completed',
    creditSession('cs_3', 'buyer@example.test', { metadata: { kind: 'credits', pack: '2000' } }));
  assert.deepEqual((await h.validate(key)).credits, { total: 2500 });
  // An unpaid session adds nothing either.
  await h.deliver('evt_4', 'checkout.session.completed', creditSession('cs_4', 'buyer@example.test', { payment_status: 'unpaid' }));
  assert.deepEqual((await h.validate(key)).credits, { total: 2500 });

  // The credits key is not any subscription's key.
  assert.notEqual(creditKey(h.config.licenseKeySecret, 'x'), deriveKey(h.config.licenseKeySecret, 'x'));
});

test('credit refunds take back only unused credits, never below zero, and replays take nothing more', async t => {
  const h = await setup(t);
  await h.deliver('evt_1', 'checkout.session.completed', creditSession('cs_1', 'buyer@example.test'));
  const key = h.keyFromMail(h.mails[0]);
  // The daemon reports 450 used; a lower report later never lowers it.
  await h.validate(key, { credits_used: 450 });
  await h.validate(key, { credits_used: 10 });
  assert.equal(h.db.prepare('SELECT used FROM credit_accounts').get()!.used, 450);

  const charge = { id: 'ch_1', object: 'charge', payment_intent: 'pi_cs_1', amount: 900, amount_refunded: 900, customer: null };
  await h.deliver('evt_r1', 'charge.refunded', charge);
  const purchase = h.db.prepare('SELECT removed, applied FROM credit_purchases').get()!;
  assert.equal(purchase.removed, 500);
  assert.equal(purchase.applied, 50);
  assert.deepEqual((await h.validate(key)).credits, { total: 450 });
  await h.deliver('evt_r2', 'charge.refunded', { ...charge, id: 'ch_1b' });
  assert.deepEqual((await h.validate(key)).credits, { total: 450 });
  assert.equal(h.db.prepare('SELECT applied FROM credit_purchases').get()!.applied, 50);
});

test('a partial credit refund takes its share, then the rest on a later full refund', async t => {
  const h = await setup(t);
  await h.deliver('evt_1', 'checkout.session.completed', creditSession('cs_1', 'buyer@example.test'));
  const key = h.keyFromMail(h.mails[0]);
  const charge = { id: 'ch_1', object: 'charge', payment_intent: 'pi_cs_1', amount: 900, amount_refunded: 450, customer: null };
  await h.deliver('evt_r1', 'charge.refunded', charge);
  assert.deepEqual((await h.validate(key)).credits, { total: 250 });
  await h.deliver('evt_r2', 'charge.refunded', { ...charge, amount_refunded: 900 });
  assert.deepEqual((await h.validate(key)).credits, { total: 0 });
});

// ---------------------------------------------------------------------------
// 110: student and open-source programme
// ---------------------------------------------------------------------------

test('student domains: .edu, .ac.<cc> and configured domains (and their subdomains) only', () => {
  const programs = { studentDomains: parseDomains('school.example, Uni.Example') };
  for (const email of ['a@mit.edu', 'a@cs.ox.ac.uk', 'a@school.example', 'a@cs.school.example', 'a@uni.example']) {
    assert.equal(isStudentEmail(email, programs), true, email);
  }
  for (const email of ['a@gmail.com', 'a@edu.example.com', 'a@notschool.example', 'a@ac.uk.example', 'no-at']) {
    assert.equal(isStudentEmail(email, programs), false, email);
  }
  assert.throws(() => parseDomains('bad domain'));
  assert.equal(parseRepo('https://github.com/acme/tool.git'), 'acme/tool');
  assert.equal(parseRepo('acme/tool/'), 'acme/tool');
  assert.equal(parseRepo('acme'), undefined);
  assert.equal(parseRepo('../../etc/passwd'), undefined);
});

async function ossApply(h: Awaited<ReturnType<typeof setup>>, cookie: string, repo: string, email: string) {
  const programs = await h.page('/account/programs', cookie);
  const started = await h.form('/account/programs/oss', cookie, { csrf: h.csrfOf(programs.text), repo, email });
  assert.equal(started.status, 303);
  const target = new URL(started.headers.get('location')!);
  assert.equal(target.searchParams.get('scope'), 'read:user');
  assert.equal(target.searchParams.get('redirect_uri'), 'https://example.test/auth/github/callback/oss');
  const state = target.searchParams.get('state')!;
  const done = await fetch(h.base + '/auth/github/callback/oss?code=fixture&state=' + state,
    { headers: { Cookie: cookie + '; ' + OSS_STATE + '=' + state } });
  return { status: done.status, text: await done.text() };
}

test('OSS: admin or maintain permission (asked of GitHub as the user) approves at once; write or read does not', async t => {
  const h = await setup(t);
  const cookie = await h.signIn('dev@example.test');
  h.setPermissions({ admin: false, maintain: true, push: true, pull: true });
  const passed = await ossApply(h, cookie, 'acme/tool', 'dev@example.test');
  assert.equal(passed.status, 200);
  assert.match(passed.text, /Approved/);
  assert.ok(h.githubCalls.includes(GITHUB.api + '/repos/acme/tool'));
  const reply = await h.validate(h.keyFromMail(h.mails.at(-1)));
  assert.equal(reply.plan, 'pro');
  assert.ok(Date.parse(reply.validUntil) >= now + 364 * DAY);
  const row = h.db.prepare("SELECT * FROM program_applications WHERE kind = 'oss'").get()!;
  assert.equal(row.status, 'approved');
  assert.equal(row.decided_by, 'auto');
  assert.equal(row.github_login, 'maintainer');
  // Only what a decision needs is stored: no token anywhere.
  assert.deepEqual(Object.keys(row).sort(), ['check_result', 'created_at', 'decided_at', 'decided_by', 'email', 'evidence',
    'github_login', 'id', 'kind', 'status'].sort());

  h.setPermissions({ admin: false, maintain: false, push: true, pull: true }, 'writer');
  const failed = await ossApply(h, cookie, 'acme/other', 'dev@example.test');
  assert.match(failed.text, /waits for a person/);
  const pending = h.db.prepare("SELECT status, check_result FROM program_applications WHERE evidence = 'acme/other'").get()!;
  assert.deepEqual({ ...pending }, { status: 'pending', check_result: 'failed' });
  h.setPermissions({ pull: true }, 'reader');
  await ossApply(h, cookie, 'acme/missing', 'dev@example.test');
  assert.equal(h.db.prepare("SELECT check_result FROM program_applications WHERE evidence = 'acme/missing'").get()!.check_result, 'failed');
});

test('OSS: a stolen or replayed state, or another session, cannot complete a check', async t => {
  const h = await setup(t);
  const cookie = await h.signIn('dev@example.test');
  h.setPermissions({ admin: true });
  const programs = await h.page('/account/programs', cookie);
  const started = await h.form('/account/programs/oss', cookie, { csrf: h.csrfOf(programs.text), repo: 'acme/tool', email: 'dev@example.test' });
  const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
  const other = await h.signIn('dev@example.test');
  const wrongSession = await fetch(h.base + '/auth/github/callback/oss?code=x&state=' + state,
    { headers: { Cookie: other + '; ' + OSS_STATE + '=' + state } });
  assert.equal(wrongSession.status, 400);
  // The state was used up by that attempt, so even the right session cannot replay it.
  const replay = await fetch(h.base + '/auth/github/callback/oss?code=x&state=' + state,
    { headers: { Cookie: cookie + '; ' + OSS_STATE + '=' + state } });
  assert.equal(replay.status, 400);
  assert.equal(h.db.prepare("SELECT count(*) AS n FROM licenses").get()!.n, 0);
});

test('OSS auto-approval can be turned off: a passing check then waits for an admin', async t => {
  const h = await setup(t, { OSS_AUTO_APPROVE: 'off' });
  const cookie = await h.signIn('dev@example.test');
  h.setPermissions({ admin: true });
  const result = await ossApply(h, cookie, 'acme/tool', 'dev@example.test');
  assert.match(result.text, /A person will review/);
  assert.equal(h.db.prepare("SELECT status FROM program_applications").get()!.status, 'pending');
});

test('students: a verified school email applies; only the admin key approves or rejects', async t => {
  const h = await setup(t);
  const cookie = await h.signIn('me@gmail.example', 'me@cs.school.example');
  const programs = await h.page('/account/programs', cookie);
  assert.match(programs.text, /me@cs.school.example/);
  const refused = await h.form('/account/programs/student', cookie, { csrf: h.csrfOf(programs.text), email: 'me@gmail.example' });
  assert.match(refused.text, /verified school email/);
  // An email not verified on this GitHub account cannot be named.
  const unverified = await h.form('/account/programs/student', cookie, { csrf: h.csrfOf(programs.text), email: 'x@mit.edu' });
  assert.match(unverified.text, /verified school email/);
  await h.form('/account/programs/student', cookie, { csrf: h.csrfOf(programs.text), email: 'me@cs.school.example' });
  const application = h.db.prepare("SELECT * FROM program_applications WHERE kind = 'student'").get()!;
  assert.equal(application.status, 'pending');
  assert.equal(application.evidence, 'cs.school.example');
  assert.equal(h.mails.length, 0);

  const noKey = await h.json('/admin/programs/' + application.id + '/approve', undefined, { post: '1' });
  assert.equal(noKey.status, 401);
  const list = await h.admin('/admin/programs');
  assert.equal(list.body.applications[0].id, application.id);
  const approved = await h.admin('/admin/programs/' + application.id + '/approve', 'POST');
  assert.equal(approved.status, 200);
  assert.equal(approved.body.key_sent, true);
  assert.equal((await h.validate(h.keyFromMail(h.mails[0]))).plan, 'pro');
  assert.equal((await h.admin('/admin/programs/' + application.id + '/approve', 'POST')).status, 409);

  // Renewal: a new application approved later extends the same licence by 12 months.
  const before = (await h.validate(h.keyFromMail(h.mails[0]))).validUntil;
  await h.form('/account/programs/student', cookie, { csrf: h.csrfOf(programs.text), email: 'me@cs.school.example' });
  const second = h.db.prepare("SELECT id FROM program_applications WHERE status = 'pending'").get()!;
  await h.admin('/admin/programs/' + second.id + '/approve', 'POST');
  const after = (await h.validate(h.keyFromMail(h.mails[0]))).validUntil;
  assert.ok(Date.parse(after) - Date.parse(before) >= 364 * DAY);
  assert.equal(h.keyFromMail(h.mails[1]), h.keyFromMail(h.mails[0]));

  await h.form('/account/programs/student', cookie, { csrf: h.csrfOf(programs.text), email: 'me@cs.school.example' });
  const third = h.db.prepare("SELECT id FROM program_applications WHERE status = 'pending'").get()!;
  assert.equal((await h.admin('/admin/programs/' + third.id + '/reject', 'POST')).status, 200);
  assert.equal(h.db.prepare('SELECT status FROM program_applications WHERE id = ?').get(third.id as string)!.status, 'rejected');
});

// ---------------------------------------------------------------------------
// 111: affiliates
// ---------------------------------------------------------------------------

const subscriptionCheckout = (email: string, code: string, customer: string) => ({
  id: 'cs_sub', object: 'checkout.session', mode: 'subscription', metadata: { plan: 'pro', affiliate_code: code },
  customer_details: { email }, subscription: 'sub_new', customer,
});
const invoice = (id: string, amount: number) => ({
  id, object: 'invoice', billing_reason: 'subscription_cycle', amount_paid: amount, currency: 'usd',
  parent: { subscription_details: { subscription: 'sub_new' } }, lines: { data: [{ period: { end: (now + 60 * DAY) / 1000 } }] },
});

async function joinedAffiliate(h: Awaited<ReturnType<typeof setup>>, email = 'creator@example.test') {
  const cookie = await h.signIn(email);
  const pageBefore = await h.page('/account/affiliate', cookie);
  const joined = await h.form('/account/affiliate/join', cookie, { csrf: h.csrfOf(pageBefore.text), email });
  const code = new RegExp('<code>(aff_[a-z0-9]{8})</code>').exec(joined.text)?.[1];
  assert.ok(code);
  return { cookie, code, id: h.db.prepare('SELECT id FROM affiliates WHERE code = ?').get(code)!.id as string };
}

test('affiliates: a referred customer earns the affiliate 20% of each payment; payouts are recorded by hand, admin only', async t => {
  const h = await setup(t);
  const affiliate = await joinedAffiliate(h);
  // The link and the checkout carry the code; the webhook attaches it.
  const link = await fetch(h.base + '/r/' + affiliate.code, { redirect: 'manual' });
  assert.equal(link.headers.get('location'), '/pricing?ref=' + affiliate.code);
  await h.json('/checkout', { plan: 'pro', email: 'customer@example.test', ref: affiliate.code });
  assert.equal(h.checkouts[0]!.metadata!.affiliate_code, affiliate.code);
  assert.equal(h.checkouts[0]!.allow_promotion_codes, true);
  await h.deliver('evt_c', 'checkout.session.completed', subscriptionCheckout('customer@example.test', affiliate.code, 'cus_c'));
  await h.deliver('evt_i1', 'invoice.paid', invoice('in_1', 2999));
  await h.deliver('evt_i1', 'invoice.paid', invoice('in_1', 2999));
  await h.deliver('evt_i2', 'invoice.paid', invoice('in_2', 2900));
  // floor(2999 * 0.2) + floor(2900 * 0.2) = 599 + 580.
  const report = await h.admin('/admin/affiliates');
  assert.equal(report.status, 200);
  assert.deepEqual(report.body.affiliates[0].money, [{ currency: 'usd', earned_cents: 1179, paid_cents: 0, owed_cents: 1179 }]);
  assert.equal(report.body.affiliates[0].referred, 1);
  assert.match(report.body.note, /made by hand/);

  // Not without the admin key.
  assert.equal((await h.json('/admin/affiliates')).status, 401);
  assert.equal((await h.json('/admin/affiliates/' + affiliate.id + '/payouts', { amount_cents: 1, currency: 'usd' })).status, 401);
  // Recording a manual payout lowers what is owed; it sends nothing anywhere.
  assert.equal((await h.admin('/admin/affiliates/' + affiliate.id + '/payouts', 'POST', { amount_cents: 1000, currency: 'usd' })).status, 200);
  assert.equal((await h.admin('/admin/affiliates/' + affiliate.id + '/payouts', 'POST', { amount_cents: -5, currency: 'usd' })).status, 400);
  const dashboard = await h.page('/account/affiliate', affiliate.cookie);
  assert.match(dashboard.text, /USD 11[.]79/);
  assert.match(dashboard.text, /USD 1[.]79/);

  // After the configured months, payments no longer earn.
  h.advance(370 * DAY);
  await h.deliver('evt_i3', 'invoice.paid', invoice('in_3', 2900));
  assert.equal((await h.admin('/admin/affiliates')).body.affiliates[0].money[0].earned_cents, 1179);
});

test('affiliates: self-referral by email, own Stripe customer or the same card earns nothing', async t => {
  const h = await setup(t);
  const affiliate = await joinedAffiliate(h);
  // The checkout drops the affiliate's own code for its own email.
  await h.json('/checkout', { plan: 'pro', email: 'Creator@example.test', ref: affiliate.code });
  assert.equal(h.checkouts[0]!.metadata!.affiliate_code, undefined);
  // A forged session that still names it is recorded as self and never earns.
  await h.deliver('evt_c', 'checkout.session.completed', subscriptionCheckout('creator@example.test', affiliate.code, 'cus_x'));
  await h.deliver('evt_i1', 'invoice.paid', invoice('in_1', 2900));
  assert.equal(h.db.prepare('SELECT status FROM affiliate_referrals').get()!.status, 'self');
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM affiliate_earnings').get()!.n, 0);
});

test('affiliates: a card fingerprint shared with an own licence of the affiliate voids the referral', async t => {
  const h = await setup(t);
  const affiliate = await joinedAffiliate(h);
  h.licence('sub_own', 'creator@example.test', 'pro', 'cus_own');
  await h.deliver('evt_c', 'checkout.session.completed', subscriptionCheckout('friend@example.test', affiliate.code, 'cus_friend'));
  await h.deliver('evt_i1', 'invoice.paid', invoice('in_1', 2900));
  assert.equal((await h.admin('/admin/affiliates')).body.affiliates[0].money[0].earned_cents, 580);
  const card = (customer: string, id: string) => ({ id, object: 'charge', customer, amount: 2900, amount_refunded: 0,
    payment_intent: 'pi_' + id, payment_method_details: { card: { fingerprint: 'fp_same' } } });
  await h.deliver('evt_ch1', 'charge.succeeded', card('cus_own', 'ch_own'));
  assert.equal(h.db.prepare('SELECT status FROM affiliate_referrals').get()!.status, 'active');
  await h.deliver('evt_ch2', 'charge.succeeded', card('cus_friend', 'ch_friend'));
  assert.equal(h.db.prepare('SELECT status FROM affiliate_referrals').get()!.status, 'self');
  assert.equal((await h.admin('/admin/affiliates')).body.affiliates[0].money[0].earned_cents, 0);
});

// ---------------------------------------------------------------------------
// 112: experts
// ---------------------------------------------------------------------------

test('experts: a portal request reaches only its own licence, without the note; cancelling removes it', async t => {
  const h = await setup(t);
  assert.deepEqual(parseExperts({ experts: [{ id: 'a', name: 'A', skills: [], rate: 'ask' }] }).length, 1);
  assert.throws(() => parseExperts({ experts: [{ id: 'A B', name: 'A', skills: [], rate: 'x' }] }));
  const key = h.licence('sub_cust', 'cust@example.test');
  const otherKey = h.licence('sub_other', 'other@example.test');
  const cookie = await h.signIn('cust@example.test');
  const experts = await h.page('/account/experts', cookie);
  assert.match(experts.text, /Ana Ops/);
  assert.match(experts.text, /payment is arranged then, not here/);
  const bad = await h.form('/account/experts/request', cookie, { csrf: h.csrfOf(experts.text), expert: 'ana',
    scope: 'root:everything', minutes: '60', email: 'cust@example.test' });
  assert.match(bad.text, /prod:write, tool:/);
  await h.form('/account/experts/request', cookie, { csrf: h.csrfOf(experts.text), expert: 'ana', scope: 'prod:write',
    minutes: '90', email: 'cust@example.test', note: 'db is on fire' });
  const reply = await h.validate(key);
  assert.equal(reply.expert_requests.length, 1);
  const request = reply.expert_requests[0];
  assert.deepEqual(Object.keys(request).sort(), ['expert', 'id', 'minutes', 'scope']);
  assert.deepEqual(request.expert, { id: 'ana', name: 'Ana Ops' });
  assert.equal(request.minutes, 90);
  assert.doesNotMatch(JSON.stringify(reply), /fire|cust@/);
  assert.equal((await h.validate(otherKey)).expert_requests, undefined);
  await h.form('/account/experts/cancel', cookie, { csrf: h.csrfOf(experts.text), id: request.id });
  assert.equal((await h.validate(key)).expert_requests, undefined);
  // Nothing in this flow touched Stripe.
  assert.equal(h.checkouts.length, 0);
});

// ---------------------------------------------------------------------------
// 114: MSP client health board
// ---------------------------------------------------------------------------

test('board status: red when silent over 72 h or with open incidents; amber over 26 h or failed checks', () => {
  const at = (ms: number) => new Date(now - ms).toISOString();
  const health = (age: number, incidents: number | null, failed: number | null) =>
    ({ last_validated_at: at(age), open_incidents: incidents, failed_checks: failed, reported_at: at(age) });
  assert.equal(boardStatus(undefined, now, true).status, 'red');
  assert.equal(boardStatus(health(0, 0, 0), now, false).status, 'off');
  assert.equal(boardStatus(health(RED_AFTER_MS + 1, 0, 0), now, true).status, 'red');
  assert.equal(boardStatus(health(1000, 2, 0), now, true).status, 'red');
  assert.equal(boardStatus(health(AMBER_AFTER_MS + 1, 0, 0), now, true).status, 'amber');
  assert.equal(boardStatus(health(1000, 0, 3), now, true).status, 'amber');
  assert.equal(boardStatus(health(1000, 0, 0), now, true).status, 'green');
  assert.equal(boardStatus(health(1000, null, null), now, true).status, 'green');
});

test('MSP board and report: counts only, no hostnames kept, CSV formula cells defused', async t => {
  const h = await setup(t);
  h.licence('sub_msp', 'msp@example.test', 'msp');
  const insertOrg = (id: string, name: string, created: string) => h.db.prepare(`INSERT INTO msp_orgs (id, msp_subscription_id,
    display_name, seats, key_hash, key_version, active, created_at, updated_at) VALUES (?, 'sub_msp', ?, 3, ?, 1, 1, ?, ?)`)
    .run(id, name, hashKey(deriveOrgKey(h.config.licenseKeySecret, id, 1)), created, created);
  insertOrg('org_aaaaaaaaaaaaaaaa', 'Acme', '2026-12-01T00:00:00.000Z');
  insertOrg('org_bbbbbbbbbbbbbbbb', '=HYPERLINK("x")', '2026-12-02T00:00:00.000Z');
  const acmeKey = deriveOrgKey(h.config.licenseKeySecret, 'org_aaaaaaaaaaaaaaaa', 1);
  const reply = await h.validate(acmeKey, { health_summary: { open_incidents: 0, failed_checks: 2,
    hostname: 'db01.internal.acme', hosts: ['web01'] } });
  assert.equal(reply.valid, true);
  const stored = h.db.prepare('SELECT * FROM msp_org_health').all();
  assert.doesNotMatch(JSON.stringify(stored), /db01|web01|internal/);

  const cookie = await h.signIn('msp@example.test');
  const board = await fetch(h.base + '/account/msp/board', { headers: { Cookie: cookie } });
  const body = await board.json() as { orgs: any[] };
  const acme = body.orgs.find(org => org.display_name === 'Acme');
  assert.equal(acme.status, 'amber');
  assert.equal(acme.failed_checks, 2);
  assert.equal(body.orgs.find(org => org.display_name !== 'Acme').status, 'red');
  assert.doesNotMatch(JSON.stringify(body), /db01|web01/);

  const csv = await fetch(h.base + '/account/msp/report?month=2026-12&format=csv', { headers: { Cookie: cookie } });
  assert.match(csv.headers.get('content-type')!, /text[/]csv/);
  const text = await csv.text();
  assert.match(text, /'=HYPERLINK/);
  assert.match(text, /Acme,amber,failed checks/);
  const md = await (await fetch(h.base + '/account/msp/report?month=2026-12&format=md', { headers: { Cookie: cookie } })).text();
  assert.match(md, /# Client health report, 2026-12/);
  assert.match(md, /1 amber, 1 red/);
  assert.equal((await fetch(h.base + '/account/msp/report?month=bad', { headers: { Cookie: cookie } })).status, 400);
  // Another sign-in sees none of these orgs.
  const stranger = await h.signIn('stranger@example.test');
  const empty = await (await fetch(h.base + '/account/msp/board', { headers: { Cookie: stranger } })).json() as { orgs: unknown[] };
  assert.deepEqual(empty.orgs, []);
  assert.equal(reportCsv([]).split(String.fromCharCode(13, 10))[0], 'org,status,reason,last_validated_at,open_incidents,failed_checks,validations,days_validated,key_rotations,renews');
});

test('every part 2 feature is off without its settings', async t => {
  const config = loadConfig({ ...env(), CREDIT_PACKS: '', STUDENT_OSS_PROGRAM: '', AFFILIATE_PROGRAM: '' });
  assert.deepEqual(config.business, { creditPacks: [], experts: [] });
  const noPortal = loadConfig({ ...env(), GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '' });
  assert.equal(noPortal.business.programs, undefined);
  assert.equal(noPortal.business.affiliate, undefined);
  assert.equal(loadConfig(env({ AFFILIATE_SHARE_PERCENT: '90' })).business.affiliate, undefined);
  assert.deepEqual(loadConfig(env({ AFFILIATE_SHARE_PERCENT: '15', AFFILIATE_MONTHS: '6' })).business.affiliate,
    { shareBps: 1500, months: 6 });
  const h = await setup(t, { CREDIT_PACKS: '', STUDENT_OSS_PROGRAM: 'off', AFFILIATE_PROGRAM: 'off', EXPERTS_PATH: '' });
  for (const path of ['/credits', '/account/programs', '/account/affiliate', '/account/experts']) {
    assert.equal((await fetch(h.base + path, { redirect: 'manual' })).status, 404, path);
  }
  assert.equal((await h.json('/checkout/credits', { pack: '500', email: 'a@example.test' })).status, 404);
});

test('the credit total is never negative, even when refunds took back more than one purchase bought', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vigyl-credits-total-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, 'billing.db'));
  const now = new Date().toISOString();
  db.prepare('INSERT INTO credit_accounts (id, email, key_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('acc1', 'buyer@example.test', 'h1', now, now);
  // 500 bought, then a refund on a pack whose credits were already used took back 700.
  db.prepare('INSERT INTO credit_purchases (session_id, account_id, pack, credits, amount, currency, applied, purchased_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('s1', 'acc1', '500', 500, 1000, 'usd', 700, now);
  assert.equal(creditTotal(db, 'acc1'), 0);
  db.close();
});
