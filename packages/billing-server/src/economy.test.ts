import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Stripe from 'stripe';
import { signUsageReport, type UsageMeterReport } from '@vigylx/daemon';
import { loadConfig, type Config } from './config';
import { creditKey, creditTotal } from './credits';
import { openDatabase } from './db';
import { loadEconomyConfig } from './economy-config';
import { savingsFee, savingsLines, type PaidCallRunner } from './economy';
import { createServer } from './index';
import { deriveKey, hashKey } from './keys';
import type { StripeClient } from './webhook';

// Part 3 features 180-183. Fixtures are built at run time so no token-shaped
// literal sits in this file. No test reaches Stripe or a daemon: the paid-call
// runner is a fake and every Stripe call throws.
const fake = (prefix: string) => [prefix, randomBytes(18).toString('base64url')].join('_');
const adminKey = randomBytes(24).toString('base64url');
const daemonKey = 'vgk_' + randomBytes(32).toString('base64url');
const env = {
  STRIPE_SECRET_KEY: 'test', STRIPE_WEBHOOK_SECRET: fake('whsec'),
  STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_TEAM: 'price_team',
  LICENSE_KEY_SECRET: 'e'.repeat(32), SMTP_HOST: 'smtp.example.test',
  SMTP_USER: 'test', SMTP_PASS: 'test', PUBLIC_URL: 'https://example.test/', ADMIN_KEY: adminKey,
};
const now = Date.parse('2026-12-25T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const sdk = new Stripe('test');

function tempFile(t: TestContext, name: string, body: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'vigyl-p3-economy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(body));
  return file;
}

async function setup(t: TestContext, config: Config, runner?: PaidCallRunner) {
  const db = openDatabase(':memory:');
  const unexpected = (): never => { throw new Error('Unexpected external call'); };
  const stripe: StripeClient = {
    webhooks: sdk.webhooks, subscriptions: { retrieve: unexpected }, prices: { retrieve: unexpected },
    checkout: { sessions: { create: unexpected } },
  };
  const server = createServer({ config, db, stripe, clock: () => new Date(now), mailer: { sendMail: unexpected }, ...(runner ? { paidCallRunner: runner } : {}) });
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
  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(base + path, { method, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }), headers: { 'Content-Type': 'application/json', ...headers } });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as Record<string, any> };
  }
  const licence = (subscription: string) => {
    db.prepare(`INSERT INTO licenses (key_hash, subscription_id, customer_id, email, plan, seats, valid_until)
      VALUES (?, ?, ?, 'buyer@example.test', 'pro', 1, ?)`).run(hashKey(deriveKey(config.licenseKeySecret, subscription)),
      subscription, 'cus_' + subscription, new Date(now + 30 * DAY).toISOString());
    return deriveKey(config.licenseKeySecret, subscription);
  };
  const credits = (id: string, count: number) => {
    const key = creditKey(config.licenseKeySecret, id);
    db.prepare(`INSERT INTO credit_accounts (id, email, key_hash, used, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)`)
      .run(id, id + '@example.test', hashKey(key), new Date(now).toISOString(), new Date(now).toISOString());
    db.prepare(`INSERT INTO credit_purchases (session_id, account_id, pack, credits, amount, currency, purchased_at) VALUES (?, ?, '500', ?, 500, 'usd', ?)`)
      .run('cs_' + id, id, count, new Date(now).toISOString());
    return key;
  };
  return { db, call, licence, credits };
}

// ---- 180 ----------------------------------------------------------------------

function report(): UsageMeterReport {
  return {
    version: 1, workspace: '0123456789abcdef', period: '2026-12', generated_at: new Date(now).toISOString(),
    actions: { commands: 3, tool_calls: 1, approvals_granted: 1, purchases_paid: 0, total: 5 },
    tasks: { workflow_runs: 1, runbook_steps: 0, schedule_runs: 0, a2a_tasks: 0, delegations: 0, total: 1 },
    agent_time: { ms: 1200, approximate: false }, model: { calls: 2, errors: 0, tokens: 300 }, by_agent: {}, notes: [],
  };
}

test('a signed usage report is accepted for its licence; a changed or unknown one is not', async t => {
  const { call, licence, db } = await setup(t, loadConfig(env));
  const key = licence('sub_usage1');
  const signed = signUsageReport(report(), key);
  const ok = await call('POST', '/usage/report', signed);
  assert.equal(ok.status, 200);
  assert.equal((db.prepare('SELECT count(*) AS n FROM usage_reports').get() as { n: number }).n, 1);
  const tampered = { ...signed, report: { ...signed.report, actions: { ...signed.report.actions, total: 1 } } };
  assert.equal((await call('POST', '/usage/report', tampered)).status, 403);
  const stranger = signUsageReport(report(), 'vgl_' + 'z'.repeat(43));
  assert.equal((await call('POST', '/usage/report', stranger)).status, 403);
  assert.equal((await call('POST', '/usage/report', { report: {} })).status, 400);
});

// ---- 181 ----------------------------------------------------------------------

const PAID_ENV = { PAID_CALL_PRODUCTS: 'audit_server:5:status,metrics_now:2:metrics', PAID_CALL_DAEMON_URL: 'https://daemon.example.test', PAID_CALL_DAEMON_KEY: daemonKey };

test('pay-per-call products must be read-only capabilities', () => {
  assert.equal(loadEconomyConfig({ ...PAID_ENV, PAID_CALL_PRODUCTS: 'restart:5:commands' }).paidCalls, undefined);
  assert.equal(loadEconomyConfig({ ...PAID_ENV, PAID_CALL_PRODUCTS: 'audit:5:status,run:1:commands:run' }).paidCalls, undefined);
  assert.equal(loadEconomyConfig({ ...PAID_ENV, PAID_CALL_DAEMON_URL: 'http://daemon.example.test' }).paidCalls, undefined);
  assert.deepEqual(loadEconomyConfig(PAID_ENV).paidCalls?.products.map(p => p.capability), ['status', 'metrics']);
});

test('a paid call deducts credits, refuses at zero, refunds a failed run and never takes parameters', async t => {
  const ran: string[] = [];
  let fail = false;
  const runner: PaidCallRunner = async capability => {
    ran.push(capability);
    if (fail) throw new Error('down');
    return { ok: true };
  };
  const { call, credits, db } = await setup(t, loadConfig({ ...env, ...PAID_ENV }), runner);
  const key = credits('cr_AAAAAAAAAAAAAAAA', 12);
  const auth = { Authorization: 'Bearer ' + key };

  const prices = await call('GET', '/v1/paid/prices');
  assert.equal(prices.status, 200);
  assert.deepEqual(prices.body.products.map((p: { id: string }) => p.id), ['audit_server', 'metrics_now']);

  assert.equal((await call('POST', '/v1/paid/audit_server', {})).status, 401);
  const first = await call('POST', '/v1/paid/audit_server', {}, auth);
  assert.equal(first.status, 200);
  assert.equal(first.body.balance, 7);
  assert.equal((await call('POST', '/v1/paid/audit_server', {}, auth)).body.balance, 2);
  const broke = await call('POST', '/v1/paid/audit_server', {}, auth);
  assert.equal(broke.status, 402);
  assert.equal(broke.body.balance, 2);
  assert.equal(ran.length, 2, 'a refused call runs nothing');

  // Anything in the body is refused before a credit is touched.
  const write = await call('POST', '/v1/paid/metrics_now', { command: 'rm -rf /' }, auth);
  assert.equal(write.status, 400);
  assert.equal(ran.length, 2);
  assert.equal((await call('GET', '/v1/paid/audit_server', undefined, auth)).status, 405);

  fail = true;
  const failed = await call('POST', '/v1/paid/metrics_now', {}, auth);
  assert.equal(failed.status, 502);
  assert.equal(failed.body.balance, 2, 'refunded');

  const usage = await call('GET', '/v1/paid/usage', undefined, auth);
  assert.deepEqual(usage.body.products, [{ product: 'audit_server', calls: 2, credits: 10 }]);
  assert.equal(usage.body.refunded_calls, 1);
  // The daemon sees the same balance: paid calls come off the licence reply's total.
  assert.equal(creditTotal(db, 'cr_AAAAAAAAAAAAAAAA'), 2);
  assert.ok(ran.every(capability => capability === 'status' || capability === 'metrics'));
});

test('a subscription key cannot spend: paid calls take a credits key', async t => {
  const { call, licence } = await setup(t, loadConfig({ ...env, ...PAID_ENV }), async () => ({}));
  const key = licence('sub_paid1');
  assert.equal((await call('POST', '/v1/paid/audit_server', {}, { Authorization: 'Bearer ' + key })).status, 401);
});

test('pay-per-call is absent without its settings', async t => {
  const { call } = await setup(t, loadConfig(env));
  assert.equal((await call('GET', '/v1/paid/prices')).status, 404);
});

// ---- 182 ----------------------------------------------------------------------

const DIGEST = 'a'.repeat(64);

test('agent listings show the declared split and reviews; only licence holders review', async t => {
  const listings = tempFile(t, 'listings.json', { listings: [
    { name: 'ssl-guardian', version: '1.0.0', title: 'SSL guardian', description: 'Certificates.', author: 'alice', category: 'security', digest: DIGEST, price_cents: 0, author_share_bps: 8000 },
    { name: 'pg-oncall', version: '1.0.0', title: 'Postgres on-call', description: 'Postgres.', author: 'bob', category: 'databases', digest: DIGEST, price_cents: 1999, author_share_bps: 9000, plugin: 'pg-oncall' },
  ] });
  const registry = tempFile(t, 'registry.json', { version: 1, plugins: [{ name: 'pg-oncall', price_cents: 1999, stripe_price: 'price_pg', author: 'bob', author_payout_share: 0.7 }] });
  const { call, licence, credits } = await setup(t, loadConfig({ ...env, AGENT_LISTINGS_PATH: listings, PLUGIN_REGISTRY_PATH: registry }));
  const list = await call('GET', '/marketplace/agents');
  // pg-oncall declares 90% but its plugin pays 70%: it is not listed.
  assert.deepEqual(list.body.agents.map((a: { name: string }) => a.name), ['ssl-guardian']);
  assert.deepEqual(list.body.agents[0].revenue_split, { author_bps: 8000, vigyl_bps: 2000, payouts: 'recorded here, paid by hand' });

  const key = licence('sub_review1');
  assert.equal((await call('POST', '/marketplace/agents/ssl-guardian/reviews', { key, rating: 6 })).status, 400);
  assert.equal((await call('POST', '/marketplace/agents/ssl-guardian/reviews', { key: credits('cr_BBBBBBBBBBBBBBBB', 1), rating: 5 })).status, 403);
  assert.equal((await call('POST', '/marketplace/agents/ssl-guardian/reviews', { key, rating: 4, text: 'Caught an expiry.' })).status, 200);
  assert.equal((await call('POST', '/marketplace/agents/ssl-guardian/reviews', { key, rating: 2, text: 'Changed my mind.' })).status, 200);
  const one = await call('GET', '/marketplace/agents/ssl-guardian');
  assert.deepEqual(one.body.rating, { count: 1, average: 2 });
  assert.equal(JSON.stringify(one.body).includes('sub_review1'), false, 'who wrote a review is not shown');
  assert.equal((await call('GET', '/marketplace/agents/pg-oncall')).status, 404);
});

// ---- 183 ----------------------------------------------------------------------

const BEFORE = { lines: [{ service: 'EC2', amount_cents: 100_000 }, { service: 'S3', amount_cents: 20_000 }, { service: 'RDS', amount_cents: 30_000 }] };
const AFTER = { lines: [{ service: 'EC2', amount_cents: 70_000 }, { service: 'S3', amount_cents: 25_000 }, { service: 'Lambda', amount_cents: 1_000 }] };

test('the savings calculation is line by line, and the fee is a share of positive savings only', () => {
  const { lines, saved } = savingsLines(BEFORE.lines, AFTER.lines);
  assert.deepEqual(lines, [
    { service: 'EC2', before_cents: 100_000, after_cents: 70_000, saved_cents: 30_000 },
    { service: 'Lambda', before_cents: 0, after_cents: 1_000, saved_cents: -1_000 },
    { service: 'RDS', before_cents: 30_000, after_cents: 0, saved_cents: 30_000 },
    { service: 'S3', before_cents: 20_000, after_cents: 25_000, saved_cents: -5_000 },
  ]);
  assert.equal(saved, 54_000);
  assert.equal(savingsFee(54_000, 2000), 10_800);
  assert.equal(savingsFee(-10, 2000), 0);
  assert.equal(savingsFee(7, 2000), 1, 'rounded down');
});

test('savings share: verified bills only, the customer confirms the exact figure, and only then an invoice', async t => {
  const { call, licence, db } = await setup(t, loadConfig({ ...env, SAVINGS_SHARE_BPS: '2000' }));
  const key = licence('sub_savings1');
  const claim = { key, accept_share_bps: 2000, period: '2026-12', currency: 'usd', source: 'customer_supplied', before: BEFORE, after: AFTER };
  const invoices = () => (db.prepare('SELECT count(*) AS n FROM savings_invoices').get() as { n: number }).n;

  assert.equal((await call('POST', '/savings/claims', { ...claim, accept_share_bps: undefined })).status, 400, 'the plan is opted into');
  assert.equal((await call('POST', '/savings/claims', { ...claim, source: 'estimate' })).status, 400);
  assert.equal((await call('POST', '/savings/claims', { ...claim, source: 'forecast' })).status, 400);
  const estimated = { lines: [{ service: 'EC2', amount_cents: 70_000, estimated: true }] };
  assert.equal((await call('POST', '/savings/claims', { ...claim, after: estimated })).status, 400);

  const made = await call('POST', '/savings/claims', claim);
  assert.equal(made.status, 200);
  assert.equal(made.body.status, 'awaiting_confirmation');
  assert.equal(made.body.saved_cents, 54_000);
  assert.equal(made.body.fee_cents, 10_800);
  assert.equal(made.body.lines.length, 4);
  assert.equal(invoices(), 0, 'nothing is invoiced before the customer confirms');

  const id = made.body.id as string;
  const other = licence('sub_savings2');
  assert.equal((await call('GET', '/savings/claims/' + id, undefined, { Authorization: 'Bearer ' + other })).status, 404);
  assert.equal((await call('GET', '/savings/claims/' + id, undefined, { Authorization: 'Bearer ' + key })).body.saved_cents, 54_000);

  assert.equal((await call('POST', '/savings/claims/' + id + '/confirm', { key, figure_cents: 60_000 })).status, 400);
  assert.equal((await call('POST', '/savings/claims/' + id + '/confirm', { key: other, figure_cents: 54_000 })).status, 404);
  assert.equal(invoices(), 0);
  const confirmed = await call('POST', '/savings/claims/' + id + '/confirm', { key, figure_cents: 54_000 });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(confirmed.body.invoice, { fee_cents: 10_800, currency: 'usd', status: 'ready' });
  assert.equal(invoices(), 1);
  assert.equal((await call('POST', '/savings/claims/' + id + '/confirm', { key, figure_cents: 54_000 })).status, 409);
  assert.equal((await call('POST', '/savings/claims', claim)).status, 409, 'a confirmed month is final');

  assert.equal((await call('GET', '/savings/invoices')).status, 401);
  const listed = await call('GET', '/savings/invoices', undefined, { Authorization: 'Bearer ' + adminKey });
  assert.equal(listed.body.invoices.length, 1);
});

test('a disputed claim is never invoiced', async t => {
  const { call, licence, db } = await setup(t, loadConfig({ ...env, SAVINGS_SHARE_BPS: '2000' }));
  const key = licence('sub_savings3');
  const made = await call('POST', '/savings/claims', { key, accept_share_bps: 2000, period: '2026-11', currency: 'usd', source: 'customer_approved_export', before: BEFORE, after: AFTER });
  const disputed = await call('POST', '/savings/claims/' + made.body.id + '/dispute', { key });
  assert.equal(disputed.body.status, 'disputed');
  assert.equal((await call('POST', '/savings/claims/' + made.body.id + '/confirm', { key, figure_cents: 54_000 })).status, 409);
  assert.equal((db.prepare('SELECT count(*) AS n FROM savings_invoices').get() as { n: number }).n, 0);
});

test('savings share is absent without SAVINGS_SHARE_BPS', async t => {
  const { call, licence } = await setup(t, loadConfig(env));
  assert.equal((await call('POST', '/savings/claims', { key: licence('sub_x') })).status, 404);
});
