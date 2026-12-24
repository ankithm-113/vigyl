import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import Stripe from 'stripe';
import { loadConfig, type Config } from './config';
import { bySubscription, openDatabase } from './db';
import { createServer } from './index';
import { deriveKey, hashKey } from './keys';
import { isAccentColor, isDisplayName, logoUrl, parseOrgFields, MAX_LOGO_URL } from './msp';
import { GITHUB } from './portal';
import type { Mailer, StripeClient } from './webhook';

// MSP mode (Month 16 feature 57). Fixtures are built at run time so no
// token-shaped literal sits in this file.
const fake = (prefix: string) => [prefix, randomBytes(18).toString('base64url')].join('_');
const webhookSecret = fake('whsec');
const env = {
  STRIPE_SECRET_KEY: 'test', STRIPE_WEBHOOK_SECRET: webhookSecret,
  STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team', STRIPE_PRICE_MSP: 'price_msp',
  LICENSE_KEY_SECRET: 'a'.repeat(32), SMTP_HOST: 'smtp.example.test',
  SMTP_USER: 'test', SMTP_PASS: 'test', PUBLIC_URL: 'https://example.test/',
  GITHUB_CLIENT_ID: 'Iv1.fixture', GITHUB_CLIENT_SECRET: randomBytes(20).toString('hex'),
  ADMIN_KEY: 'k'.repeat(32),
};
const now = Date.parse('2026-12-25T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const SESSION = '__Host-vigyl_session';
const STATE = '__Host-vigyl_oauth_state';
const ORIGIN = 'https://example.test';
const sdk = new Stripe('test');

type Mail = Parameters<Mailer['sendMail']>[0];

async function setup(t: TestContext, config: Config = loadConfig(env)) {
  const db = openDatabase(':memory:');
  let time = now;
  const mails: Mail[] = [];
  const flags = { failMail: false };
  let emails: { email: string; verified: boolean }[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === GITHUB.token) return Response.json({ access_token: fake('gho'), token_type: 'bearer' });
    if (url === GITHUB.api + '/user/emails') return Response.json(emails);
    throw new Error('Unexpected fetch');
  }) as typeof fetch;
  let retrieved = { id: 'sub_msp_new', status: 'active' as Stripe.Subscription.Status,
    items: { data: [{ price: { id: 'price_msp' }, quantity: 2, current_period_end: (now + 30 * DAY) / 1000 }] } };
  const unexpected = (): never => { throw new Error('Unexpected external call'); };
  const stripe: StripeClient = {
    webhooks: sdk.webhooks, subscriptions: { retrieve: async () => retrieved },
    prices: { retrieve: unexpected }, checkout: { sessions: { create: unexpected } },
  };
  const server = createServer({
    config, db, stripe, clock: () => new Date(time),
    mailer: { sendMail: async message => {
      if (flags.failMail) throw new Error('fixture failure');
      mails.push(message);
    } },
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

  async function signIn(email: string): Promise<string> {
    emails = [{ email, verified: true }];
    const started = await fetch(base + '/auth/github', { method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const done = await fetch(base + '/auth/github/callback?code=fixture&state=' + state,
      { redirect: 'manual', headers: { Cookie: STATE + '=' + state } });
    assert.equal(done.status, 303);
    const set = done.headers.getSetCookie().find(line => line.startsWith(SESSION + '='))!;
    return set.split(';')[0]!;
  }

  async function api(path: string, options: { cookie?: string; body?: object; csrf?: string; method?: string;
      headers?: Record<string, string>; raw?: string } = {}) {
    const post = options.body !== undefined || options.raw !== undefined;
    const response = await fetch(base + path, {
      method: options.method ?? (post ? 'POST' : 'GET'),
      headers: {
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(post ? { 'Content-Type': 'application/json', Origin: ORIGIN } : {}),
        ...(options.csrf ? { 'X-CSRF-Token': options.csrf } : {}),
        ...options.headers,
      },
      body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Record<string, any>,
      headers: response.headers };
  }

  function mspLicence(subscription: string, email: string, options: { seats?: number; active?: number;
      until?: number } = {}): string {
    db.prepare(`INSERT INTO licenses (key_hash, subscription_id, customer_id, email, plan, seats, valid_until, active)
      VALUES (?, ?, ?, ?, 'msp', ?, ?, ?)`).run(hashKey(deriveKey(config.licenseKeySecret, subscription)), subscription,
      'cus_' + subscription, email, options.seats ?? 10, new Date(options.until ?? now + 30 * DAY).toISOString(),
      options.active ?? 1);
    return deriveKey(config.licenseKeySecret, subscription);
  }

  // Signed in, with the csrf token and the one account handle.
  async function owner(email: string) {
    const cookie = await signIn(email);
    const list = await api('/account/msp', { cookie });
    assert.equal(list.status, 200);
    return { cookie, csrf: list.body.csrf as string, accounts: list.body.accounts as any[] };
  }

  const validate = async (key: string) => (await api('/license/validate', { body: { key } })).body;
  const keyFromMail = (mail: Mail | undefined) => mail?.text.split(String.fromCharCode(10))[2]?.trim() ?? '';

  return { db, base, api, signIn, mspLicence, owner, validate, mails, flags, keyFromMail, config,
    advance: (ms: number) => { time += ms; },
    setSubscription: (value: typeof retrieved) => { retrieved = value; } };
}

test('branding: display name, https logo of bounded length and #rrggbb colour are checked', () => {
  assert.equal(isDisplayName('Acme Ops'), true);
  assert.equal(isDisplayName(''), false);
  assert.equal(isDisplayName(' padded'), false);
  assert.equal(isDisplayName('x'.repeat(81)), false);
  assert.equal(isDisplayName('bell' + String.fromCharCode(7)), false);
  assert.equal(isDisplayName('next' + String.fromCharCode(10) + 'line'), false);
  assert.equal(isDisplayName('c1' + String.fromCharCode(0x85)), false);
  assert.equal(isDisplayName(42), false);

  assert.equal(logoUrl('https://cdn.example.test/logo.png'), 'https://cdn.example.test/logo.png');
  for (const bad of ['http://cdn.example.test/logo.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA',
    'https://user:pass@cdn.example.test/logo.png', 'https://cdn.example.test/' + 'a'.repeat(MAX_LOGO_URL), 'logo.png',
    '', 7]) {
    assert.equal(logoUrl(bad), undefined, String(bad).slice(0, 40));
  }

  assert.equal(isAccentColor('#1a2B3c'), true);
  for (const bad of ['#abc', 'red', '#gggggg', '1a2b3c', '#1a2b3c4', '#1a2b3', undefined]) {
    assert.equal(isAccentColor(bad), false, String(bad));
  }

  assert.deepEqual(parseOrgFields({ display_name: 'Acme' }, false), { ok: true, fields: { display_name: 'Acme', seats: 1 } });
  assert.equal(parseOrgFields({}, false).ok, false);
  assert.deepEqual(parseOrgFields({ logo_url: null, accent_color: '#ABCDEF' }, true),
    { ok: true, fields: { logo_url: null, accent_color: '#abcdef' } });
  for (const bad of [{ seats: 0 }, { seats: 1.5 }, { seats: 1001 }, { active: 'yes' }, { accent_color: 'blue' },
    { logo_url: 'http://x.example.test/a.png' }, { display_name: '' }]) {
    assert.equal(parseOrgFields(bad, true).ok, false, JSON.stringify(bad));
  }
  // Fixed messages: the value sent is never echoed.
  const echoed = parseOrgFields({ accent_color: 'planted-colour-value' }, true);
  assert.ok(!echoed.ok && !echoed.error.includes('planted'));
  assert.equal(parseOrgFields({ display_name: 'A', active: true }, false).ok, false);
});

test('an MSP creates client orgs up to its limit; each key validates with its own org and branding only', async t => {
  const h = await setup(t);
  const mspKey = h.mspLicence('sub_msp_a', 'owner@example.test', { seats: 2 });
  const { cookie, csrf, accounts } = await h.owner('owner@example.test');
  assert.equal(accounts.length, 1);
  assert.deepEqual({ ...accounts[0], account: undefined }, { account: undefined, active: true,
    valid_until: new Date(now + 30 * DAY).toISOString().slice(0, 10), org_limit: 2, orgs_active: 0, orgs: [] });

  const created = await h.api('/account/msp/orgs', { cookie, csrf, body: { account: accounts[0].account,
    display_name: 'Acme Ops', logo_url: 'https://cdn.example.test/acme.png', accent_color: '#FF6600', seats: 5 } });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.key_sent_to, 'owner@example.test');
  assert.equal(h.mails.length, 1);
  assert.equal(h.mails[0]!.to, 'owner@example.test');
  const acmeKey = h.keyFromMail(h.mails[0]);
  assert.match(acmeKey, /^vgl_/);
  // The key, its hash and the MSP's ids are never in the response.
  for (const secret of [acmeKey, hashKey(acmeKey), mspKey, 'sub_msp_a', 'cus_']) assert.ok(!created.text.includes(secret));
  const acme = created.body.org;
  assert.deepEqual({ ...acme, id: undefined, created_at: undefined, updated_at: undefined }, {
    id: undefined, display_name: 'Acme Ops', logo_url: 'https://cdn.example.test/acme.png', accent_color: '#ff6600',
    seats: 5, active: true, created_at: undefined, updated_at: undefined });

  h.advance(1000);
  const second = await h.api('/account/msp/orgs', { cookie, csrf,
    body: { account: accounts[0].account, display_name: 'Beta Labs' } });
  assert.equal(second.status, 201);
  const betaKey = h.keyFromMail(h.mails[1]);
  const third = await h.api('/account/msp/orgs', { cookie, csrf,
    body: { account: accounts[0].account, display_name: 'Gamma' } });
  assert.equal(third.status, 409);
  assert.equal(h.mails.length, 2);

  const reply = await h.validate(acmeKey);
  assert.deepEqual(reply, {
    valid: true, plan: 'team', validUntil: new Date(now + 30 * DAY).toISOString(), seats: 5,
    org: { id: acme.id, name: 'Acme Ops' },
    branding: { display_name: 'Acme Ops', logo_url: 'https://cdn.example.test/acme.png', accent_color: '#ff6600' },
  });
  // A client licence never reveals the MSP or its other clients.
  const text = JSON.stringify(reply);
  for (const other of ['Beta', second.body.org.id, 'owner@', 'sub_msp_a', 'cus_', mspKey]) {
    assert.ok(!text.includes(other), other);
  }
  assert.deepEqual((await h.validate(betaKey)).branding, { display_name: 'Beta Labs' });
  // The MSP's own key works on its own servers as TEAM.
  assert.deepEqual(await h.validate(mspKey), { valid: true, plan: 'team',
    validUntil: new Date(now + 30 * DAY).toISOString(), seats: 10 });

  const usage = await h.api('/account/msp/orgs/' + acme.id + '/usage', { cookie });
  assert.deepEqual(usage.body, { org: acme.id, active: true, seats: 5, validations_last_30_days: 1,
    days_validated_last_30_days: 1, key_rotations_last_30_days: 0, plugins_purchased: 0 });
});

test('update and rotate: branding checked, old key refused at once, rotations limited', async t => {
  const h = await setup(t);
  h.mspLicence('sub_msp_a', 'owner@example.test');
  const { cookie, csrf, accounts } = await h.owner('owner@example.test');
  const created = await h.api('/account/msp/orgs', { cookie, csrf, body: { account: accounts[0].account, display_name: 'Acme' } });
  const id = created.body.org.id as string;
  const first = h.keyFromMail(h.mails[0]);

  assert.equal((await h.api('/account/msp/orgs/' + id, { cookie, csrf, body: { accent_color: 'orange' } })).status, 400);
  assert.equal((await h.api('/account/msp/orgs/' + id, { cookie, csrf,
    body: { logo_url: 'http://cdn.example.test/a.png' } })).status, 400);
  const updated = await h.api('/account/msp/orgs/' + id, { cookie, csrf,
    body: { display_name: 'Acme Corp', accent_color: '#00aa00', seats: 3 } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.org.display_name, 'Acme Corp');
  assert.deepEqual((await h.validate(first)).branding, { display_name: 'Acme Corp', accent_color: '#00aa00' });

  const rotated = await h.api('/account/msp/orgs/' + id + '/rotate', { cookie, csrf, body: {} });
  assert.equal(rotated.status, 200);
  const second = h.keyFromMail(h.mails[1]);
  assert.notEqual(second, first);
  assert.ok(!rotated.text.includes(second));
  assert.deepEqual(await h.validate(first), { valid: false });
  assert.equal((await h.validate(second)).valid, true);
  assert.equal((await h.api('/account/msp/orgs/' + id + '/rotate', { cookie, csrf, body: {} })).status, 200);
  assert.equal((await h.api('/account/msp/orgs/' + id + '/rotate', { cookie, csrf, body: {} })).status, 200);
  assert.equal((await h.api('/account/msp/orgs/' + id + '/rotate', { cookie, csrf, body: {} })).status, 429);

  // Switching an org off refuses its key; the MSP licence lapsing refuses every client key.
  const latest = h.keyFromMail(h.mails.at(-1));
  assert.equal((await h.api('/account/msp/orgs/' + id, { cookie, csrf, body: { active: false } })).status, 200);
  assert.deepEqual(await h.validate(latest), { valid: false });
  assert.equal((await h.api('/account/msp/orgs/' + id, { cookie, csrf, body: { active: true } })).status, 200);
  assert.equal((await h.validate(latest)).valid, true);
  h.db.prepare("UPDATE licenses SET active = 0 WHERE subscription_id = 'sub_msp_a'").run();
  assert.deepEqual(await h.validate(latest), { valid: false });
  assert.equal((await h.api('/account/msp/orgs/' + id, { cookie, csrf, body: { seats: 2 } })).status, 403);
});

test('isolation: one MSP can never list, read, change or rotate the orgs of another MSP', async t => {
  const h = await setup(t);
  h.mspLicence('sub_msp_a', 'owner@example.test');
  h.mspLicence('sub_msp_b', 'other@example.test');
  const a = await h.owner('owner@example.test');
  const created = await h.api('/account/msp/orgs', { cookie: a.cookie, csrf: a.csrf,
    body: { account: a.accounts[0].account, display_name: 'Acme' } });
  const id = created.body.org.id as string;
  const acmeKey = h.keyFromMail(h.mails[0]);
  const before = JSON.stringify(h.db.prepare('SELECT * FROM msp_orgs').all());

  const b = await h.owner('other@example.test');
  assert.equal(b.accounts.length, 1);
  assert.deepEqual(b.accounts[0].orgs, []);
  const listed = await h.api('/account/msp', { cookie: b.cookie });
  assert.ok(!listed.text.includes(id) && !listed.text.includes('Acme') && !listed.text.includes('owner@'));
  for (const attempt of [
    h.api('/account/msp/orgs/' + id + '/usage', { cookie: b.cookie }),
    h.api('/account/msp/orgs/' + id, { cookie: b.cookie, csrf: b.csrf, body: { display_name: 'Taken' } }),
    h.api('/account/msp/orgs/' + id, { cookie: b.cookie, csrf: b.csrf, body: { active: false } }),
    h.api('/account/msp/orgs/' + id + '/rotate', { cookie: b.cookie, csrf: b.csrf, body: {} }),
  ]) {
    const response = await attempt;
    assert.equal(response.status, 404);
    assert.deepEqual(response.body, { error: 'No such client org on this sign-in' });
  }
  // A's account handle means nothing in B's session.
  const foreign = await h.api('/account/msp/orgs', { cookie: b.cookie, csrf: b.csrf,
    body: { account: a.accounts[0].account, display_name: 'Planted' } });
  assert.equal(foreign.status, 404);
  // A's csrf token does not work with B's cookie.
  assert.equal((await h.api('/account/msp/orgs/' + id, { cookie: b.cookie, csrf: a.csrf, body: {} })).status, 403);
  assert.equal(JSON.stringify(h.db.prepare('SELECT * FROM msp_orgs').all()), before);
  assert.equal(h.mails.length, 1);
  assert.equal((await h.validate(acmeKey)).valid, true);

  // A pro customer signed in has no MSP accounts and reaches nothing.
  h.db.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until)
    VALUES ('hash_pro', 'sub_pro', 'pro@example.test', 'pro', 1, ?)`).run(new Date(now + DAY).toISOString());
  const pro = await h.owner('pro@example.test');
  assert.deepEqual(pro.accounts, []);
  assert.equal((await h.api('/account/msp/orgs/' + id + '/usage', { cookie: pro.cookie })).status, 404);
});

test('the MSP API needs a portal session, its csrf token, JSON and our own origin', async t => {
  const h = await setup(t);
  h.mspLicence('sub_msp_a', 'owner@example.test');
  const { cookie, csrf, accounts } = await h.owner('owner@example.test');
  const body = { account: accounts[0].account, display_name: 'Acme' };
  assert.equal((await h.api('/account/msp')).status, 401);
  assert.equal((await h.api('/account/msp', { cookie: SESSION + '=' + 'x'.repeat(43) })).status, 401);
  assert.equal((await h.api('/account/msp/orgs', { csrf, body })).status, 401);
  assert.equal((await h.api('/account/msp/orgs', { cookie, body })).status, 403);
  assert.equal((await h.api('/account/msp/orgs', { cookie, csrf: 'y'.repeat(43), body })).status, 403);
  assert.equal((await h.api('/account/msp/orgs', { cookie, csrf, body, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await h.api('/account/msp/orgs', { cookie, csrf, raw: 'account=x',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await h.api('/account/msp/orgs', { cookie, csrf, raw: '[1]' })).status, 400);
  assert.equal((await h.api('/account/msp/other', { cookie })).status, 404);
  assert.equal((await h.api('/account/msp', { cookie, method: 'DELETE' })).status, 404);
  assert.equal(h.mails.length, 0);
  const list = await h.api('/account/msp', { cookie });
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.equal(list.headers.get('x-content-type-options'), 'nosniff');
});

test('without the portal configured there is no MSP API', async t => {
  const { GITHUB_CLIENT_ID: _id, GITHUB_CLIENT_SECRET: _secret, ...rest } = env;
  const h = await setup(t, loadConfig(rest));
  assert.equal((await h.api('/account/msp')).status, 404);
});

test('a lower MSP quantity stops the newest client orgs validating first; a key mail failure says rotate', async t => {
  const h = await setup(t);
  h.mspLicence('sub_msp_a', 'owner@example.test', { seats: 2 });
  const { cookie, csrf, accounts } = await h.owner('owner@example.test');
  const keys: string[] = [];
  for (const name of ['One', 'Two']) {
    await h.api('/account/msp/orgs', { cookie, csrf, body: { account: accounts[0].account, display_name: name } });
    keys.push(h.keyFromMail(h.mails.at(-1)));
    h.advance(1000);
  }
  h.db.prepare("UPDATE licenses SET seats = 1 WHERE subscription_id = 'sub_msp_a'").run();
  assert.equal((await h.validate(keys[0]!)).valid, true);
  assert.deepEqual(await h.validate(keys[1]!), { valid: false });

  h.db.prepare("UPDATE licenses SET seats = 3 WHERE subscription_id = 'sub_msp_a'").run();
  h.flags.failMail = true;
  const failed = await h.api('/account/msp/orgs', { cookie, csrf, body: { account: accounts[0].account, display_name: 'Three' } });
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /Rotate/);
});

test('the msp price issues an msp licence of ten client orgs per unit; admin metrics count MSP orgs', async t => {
  const h = await setup(t);
  const object = { id: 'cs_msp', mode: 'subscription', metadata: { plan: 'msp' }, customer_details: { email: 'msp@example.test' },
    subscription: 'sub_msp_new', customer: 'cus_msp' };
  const payload = JSON.stringify({ id: 'evt_msp', type: 'checkout.session.completed', data: { object } });
  const unsigned = await h.api('/webhooks/stripe', { raw: payload });
  assert.equal(unsigned.status, 400);
  assert.equal(bySubscription(h.db, 'sub_msp_new'), undefined);
  const signed = await h.api('/webhooks/stripe', { raw: payload,
    headers: { 'stripe-signature': sdk.webhooks.generateTestHeaderString({ payload, secret: webhookSecret }) } });
  assert.equal(signed.status, 200);
  const licence = bySubscription(h.db, 'sub_msp_new')!;
  assert.equal(licence.plan, 'msp');
  assert.equal(licence.seats, 20);
  assert.match(h.mails[0]!.subject, /MSP/);

  const { cookie, csrf, accounts } = await h.owner('msp@example.test');
  await h.api('/account/msp/orgs', { cookie, csrf, body: { account: accounts[0].account, display_name: 'One' } });
  await h.api('/account/msp/orgs', { cookie, csrf, body: { account: accounts[0].account, display_name: 'Two' } });
  const second = (await h.api('/account/msp', { cookie })).body.accounts[0].orgs[1].id;
  await h.api('/account/msp/orgs/' + second, { cookie, csrf, body: { active: false } });
  const metrics = await fetch(h.base + '/admin/metrics', { headers: { Authorization: 'Bearer ' + 'k'.repeat(32) } });
  const body = await metrics.json() as Record<string, any>;
  assert.deepEqual(body.by_plan.msp, { active: 1 });
  assert.deepEqual(body.msp_orgs, { total: 2, active: 1 });
  assert.ok(!JSON.stringify(body).includes('@'));
});
