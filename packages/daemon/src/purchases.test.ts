import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog } from './audit-log';
import { logger } from './logger';
import {
  PurchaseService,
  formatAmount,
  loadPurchases,
  looksLikeCardNumber,
  parseAmount,
  parsePurchaseCommand,
  purchasesPath,
  savePurchases,
  setPurchaseBudget,
  type PaymentOrder,
  type PaymentOutcome,
  type PaymentProvider,
} from './purchases';
import { PurchasesConfigSchema, type PurchasesConfig } from './purchases-config';
import { StripePurchaseProvider, paymentIntentBody, purchaseProviderFor, type FetchLike } from './stripe-purchases';

let dir: string;
const APP_DEVICE = 'phone1';

class FakeProvider implements PaymentProvider {
  readonly name = 'fake';
  readonly orders: PaymentOrder[] = [];
  outcome: PaymentOutcome = { ok: true, reference: 'ref_000001', status: 'succeeded' };
  async pay(order: PaymentOrder): Promise<PaymentOutcome> {
    this.orders.push(order);
    return this.outcome;
  }
}

function config(extra: Partial<Record<string, unknown>> = {}): PurchasesConfig {
  return PurchasesConfigSchema.parse({
    enabled: true,
    provider: 'stripe',
    payees: [{ name: 'certs-vendor', stripe_account: 'acct_TESTONLY01' }, { name: 'cloud-co', stripe_account: 'acct_TESTONLY02' }],
    ...extra,
  });
}

function service(options: { cfg?: () => PurchasesConfig; provider?: PaymentProvider | undefined; devices?: string[]; pushed?: unknown[] } = {}) {
  const provider = 'provider' in options ? options.provider : new FakeProvider();
  const devices = options.devices ?? [APP_DEVICE];
  const audits: unknown[] = [];
  const svc = new PurchaseService({
    config: options.cfg ?? (() => config()),
    stateDir: dir,
    provider: () => provider,
    appApprovers: () => devices.map((owner) => ({ owner })),
    push: (card) => options.pushed?.push(card),
    audit: (input) => {
      audits.push(input);
      new AuditLog({ stateDir: dir }).append(input);
    },
  });
  return { svc, provider: provider as FakeProvider, audits };
}

const REQUEST = { item: 'wildcard certificate', amountMinor: 1250, currency: 'usd', payee: 'certs-vendor', reason: 'the certificate expires tonight', incident: 'INC-42' };

function budget(monthly = 10_000, perPurchase = 5_000): void {
  setPurchaseBudget(dir, { currency: 'usd', monthly_minor: monthly, per_purchase_minor: perPurchase });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-purchases-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('money and text', () => {
  it('parses amounts into minor units and formats them back', () => {
    assert.equal(parseAmount('12.50', 'usd'), 1250);
    assert.equal(parseAmount('12', 'usd'), 1200);
    assert.equal(parseAmount('0.05', 'usd'), 5);
    assert.equal(parseAmount('500', 'jpy'), 500);
    assert.equal(parseAmount('5.5', 'jpy'), undefined);
    assert.equal(parseAmount('-1', 'usd'), undefined);
    assert.equal(parseAmount('1.234', 'usd'), undefined);
    assert.equal(formatAmount(1250, 'usd'), '12.50 USD');
    assert.equal(formatAmount(500, 'jpy'), '500 JPY');
  });

  it('spots card-number-shaped text (Luhn) and leaves other numbers alone', () => {
    // The well-known test card number, split the ways people type it.
    assert.equal(looksLikeCardNumber('card 4242 4242 4242 4242 please'), true);
    assert.equal(looksLikeCardNumber('4242-4242-4242-4242'), true);
    assert.equal(looksLikeCardNumber('order 1234567890123'), false);
    assert.equal(looksLikeCardNumber('incident 42 at 10:00'), false);
  });

  it('parses /purchase and /purchases', () => {
    assert.deepEqual(parsePurchaseCommand('/purchases'), { kind: 'list' });
    const parsed = parsePurchaseCommand('/purchase 12.50 usd certs-vendor wildcard certificate -- expires tonight incident:INC-42');
    assert.deepEqual(parsed, { kind: 'request', input: { item: 'wildcard certificate', amountMinor: 1250, currency: 'usd', payee: 'certs-vendor', reason: 'expires tonight', incident: 'INC-42' } });
    assert.equal(parsePurchaseCommand('/purchase 12.50 usd certs-vendor no reason')?.kind, 'usage');
    assert.equal(parsePurchaseCommand('/purchase abc usd certs-vendor x -- y')?.kind, 'usage');
    assert.equal(parsePurchaseCommand('purchase 1 usd a b -- c'), undefined);
  });
});

describe('the config has no threshold and no secrets', () => {
  it('is off by default', () => {
    const cfg = PurchasesConfigSchema.parse({});
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.provider, 'none');
    assert.equal(purchaseProviderFor(cfg), undefined);
  });

  it('refuses any auto-approve setting instead of ignoring it', () => {
    for (const key of ['auto_approve_below', 'approval_threshold', 'threshold_minor', 'skip_approval']) {
      assert.equal(PurchasesConfigSchema.safeParse({ enabled: true, [key]: 100 }).success, false, key);
    }
  });

  it('builds a Stripe provider only with the key from .env', () => {
    const noKey = config({ stripe: { customer: 'cus_TESTONLY01', payment_method: 'pm_TESTONLY01' } });
    assert.equal(purchaseProviderFor(noKey), undefined);
    const withKey = config({ stripe: { customer: 'cus_TESTONLY01', payment_method: 'pm_TESTONLY01', secret_key: 'not-a-real-key' } });
    assert.equal(purchaseProviderFor(withKey)?.name, 'stripe');
    assert.equal(purchaseProviderFor({ ...withKey, enabled: false }), undefined);
  });
});

describe('no money moves without the app approving that exact purchase', () => {
  it('refuses while purchases are off, and pays nothing', () => {
    budget();
    const pushed: unknown[] = [];
    const { svc, provider } = service({ cfg: () => config({ enabled: false }), pushed });
    const outcome = svc.request(REQUEST, '42');
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? '' : outcome.reason, /off/);
    assert.equal(provider.orders.length, 0);
    assert.equal(pushed.length, 0);
  });

  it('refuses without a budget', () => {
    const { svc, provider } = service();
    const outcome = svc.request(REQUEST, '42');
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? '' : outcome.reason, /budget/);
    assert.equal(provider.orders.length, 0);
  });

  it('asks even for one cent: there is no threshold', async () => {
    budget();
    const pushed: unknown[] = [];
    const { svc, provider } = service({ pushed });
    const outcome = svc.request({ ...REQUEST, amountMinor: 1 }, '42');
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.card.status, 'approval_required');
    assert.equal(outcome.card.isDestructive, true);
    assert.equal(pushed.length, 1, 'the card goes to the app');
    assert.equal(provider.orders.length, 0, 'nothing is paid by asking');
    assert.equal(loadPurchases(dir).ok && loadPurchases(dir).ok ? (loadPurchases(dir) as { file: { purchases: Array<{ status: string }> } }).file.purchases[0]?.status : '', 'pending');
  });

  it('no chat, API key, dashboard or unknown device can approve, whatever they are', async () => {
    budget();
    const { svc, provider } = service();
    const outcome = svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    if (!outcome.ok) return;
    for (const owner of [42, '42', 'slack:U123', 'discord:9', 'teams:x', 'whatsapp:1555', 'api:key_abcdefabcdef', 'dashboard:local', 'webhook:w1', 'phone2', undefined]) {
      const result = await svc.approve(outcome.card.approvalId, owner as string | number | undefined);
      assert.equal(result?.status, 'rejected', String(owner));
      assert.match(result?.status === 'rejected' ? result.reason : '', /Nothing was paid/);
    }
    assert.equal(provider.orders.length, 0);
    const file = loadPurchases(dir);
    assert.ok(file.ok);
    if (file.ok) assert.equal(file.file.purchases[0]?.status, 'pending', 'still waiting for the app');
  });

  it('the app device pays exactly what the card showed, once, and keeps a receipt', async () => {
    budget();
    const { svc, provider, audits } = service();
    const outcome = svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    if (!outcome.ok) return;
    const result = await svc.approve(outcome.card.approvalId, APP_DEVICE);
    assert.equal(result?.status, 'tool_result');
    assert.equal(provider.orders.length, 1);
    const order = provider.orders[0]!;
    assert.equal(order.amountMinor, 1250);
    assert.equal(order.currency, 'usd');
    assert.equal(order.payee.name, 'certs-vendor');
    assert.equal(order.item, 'wildcard certificate');
    assert.equal(order.purchaseId, outcome.purchase.id);
    // Single use: the same id cannot pay again.
    const again = await svc.approve(outcome.card.approvalId, APP_DEVICE);
    assert.equal(again, undefined);
    assert.equal(provider.orders.length, 1);
    const file = loadPurchases(dir);
    assert.ok(file.ok);
    if (!file.ok) return;
    const record = file.file.purchases[0]!;
    assert.equal(record.status, 'paid');
    assert.equal(record.decided_by, APP_DEVICE);
    assert.equal(record.receipt?.reference, 'ref_000001');
    assert.equal(record.receipt?.amount_minor, 1250);
    assert.match(svc.command().status === 'tool_result' ? (svc.command() as { text: string }).text : '', /ref_000001/);
    const steps = audits.map((a) => (a as { detail: { step: string } }).detail.step);
    assert.deepEqual(steps, ['requested', 'approved', 'paid']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(purchasesPath(dir)).mode & 0o777, 0o600);
  });

  it('a deny spends nothing', async () => {
    budget();
    const { svc, provider } = service();
    const outcome = svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    if (!outcome.ok) return;
    assert.equal(svc.deny(outcome.card.approvalId, 42), true);
    assert.equal(await svc.approve(outcome.card.approvalId, APP_DEVICE), undefined);
    assert.equal(provider.orders.length, 0);
    const file = loadPurchases(dir);
    if (file.ok) assert.equal(file.file.purchases[0]?.status, 'denied');
  });

  it('an expired approval spends nothing', async () => {
    budget();
    const { svc, provider } = service({ cfg: () => config({ approval_timeout_seconds: 60 }) });
    const outcome = svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    if (!outcome.ok) return;
    const realNow = Date.now;
    const later = realNow() + 61_000;
    Date.now = () => later;
    try {
      const result = await svc.approve(outcome.card.approvalId, APP_DEVICE);
      assert.equal(result?.status, 'rejected');
      assert.match(result?.status === 'rejected' ? result.reason : '', /expired/);
    } finally {
      Date.now = realNow;
    }
    assert.equal(provider.orders.length, 0);
    const file = loadPurchases(dir);
    if (file.ok) assert.equal(file.file.purchases[0]?.status, 'expired');
  });

  it('a waiting purchase lost to a restart expires and is never paid', () => {
    budget();
    const first = service();
    const outcome = first.svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    const second = service();
    const listed = second.svc.list();
    assert.equal(listed.file?.purchases[0]?.status, 'expired');
    assert.equal(second.provider.orders.length, 0);
  });

  it('refuses when the record on disk changed after the card was shown', async () => {
    budget();
    const { svc, provider } = service();
    const outcome = svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    if (!outcome.ok) return;
    const file = loadPurchases(dir);
    assert.ok(file.ok);
    if (!file.ok) return;
    file.file.purchases[0]!.amount_minor = 4999;
    savePurchases(dir, file.file);
    const result = await svc.approve(outcome.card.approvalId, APP_DEVICE);
    assert.equal(result?.status, 'rejected');
    assert.equal(provider.orders.length, 0);
  });

  it('refuses at approval when purchases were turned off meanwhile', async () => {
    budget();
    let cfg = config();
    const { svc, provider } = service({ cfg: () => cfg });
    const outcome = svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    if (!outcome.ok) return;
    cfg = config({ enabled: false });
    const result = await svc.approve(outcome.card.approvalId, APP_DEVICE);
    assert.equal(result?.status, 'rejected');
    assert.equal(provider.orders.length, 0);
  });

  it('a failed payment is recorded as failed, with no provider body in it', async () => {
    budget();
    const provider = new FakeProvider();
    provider.outcome = { ok: false, reason: 'Stripe refused the payment (HTTP 402, card_declined)' };
    const { svc } = service({ provider });
    const outcome = svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    if (!outcome.ok) return;
    const result = await svc.approve(outcome.card.approvalId, APP_DEVICE);
    assert.equal(result?.status === 'tool_result' && result.isError, true);
    const file = loadPurchases(dir);
    if (file.ok) assert.equal(file.file.purchases[0]?.status, 'failed');
  });
});

describe('budgets are hard caps checked before asking', () => {
  it('refuses over the per-purchase cap without showing a card', () => {
    budget(10_000, 1_000);
    const pushed: unknown[] = [];
    const { svc, provider } = service({ pushed });
    const outcome = svc.request(REQUEST, '42');
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? '' : outcome.reason, /per-purchase cap/);
    assert.equal(pushed.length, 0);
    assert.equal(provider.orders.length, 0);
    assert.equal(outcome.ok ? '' : outcome.purchase?.status, 'refused');
  });

  it('counts waiting purchases against the month', () => {
    budget(2_000, 2_000);
    const { svc } = service();
    assert.equal(svc.request(REQUEST, '42').ok, true);
    const second = svc.request(REQUEST, '42');
    assert.equal(second.ok, false);
    assert.match(second.ok ? '' : second.reason, /monthly cap/);
  });

  it('checks again at approval: a lowered budget stops a waiting purchase', async () => {
    budget(10_000, 5_000);
    const { svc, provider } = service();
    const outcome = svc.request(REQUEST, '42');
    assert.ok(outcome.ok);
    if (!outcome.ok) return;
    budget(1_000, 1_000);
    const result = await svc.approve(outcome.card.approvalId, APP_DEVICE);
    assert.equal(result?.status, 'rejected');
    assert.equal(provider.orders.length, 0);
  });

  it('refuses a payee that is not listed, or a currency the budget is not in', () => {
    budget();
    const { svc } = service();
    assert.equal(svc.request({ ...REQUEST, payee: 'someone-else' }, '42').ok, false);
    assert.equal(svc.request({ ...REQUEST, currency: 'eur' }, '42').ok, false);
  });

  it('refuses a request carrying a card number and never writes it', () => {
    budget();
    const { svc } = service();
    const outcome = svc.request({ ...REQUEST, reason: 'use card 4242 4242 4242 4242' }, '42');
    assert.equal(outcome.ok, false);
    assert.equal(fs.readFileSync(purchasesPath(dir), 'utf8').includes('4242'), false);
  });

  it('a corrupt purchases.json refuses every purchase', () => {
    fs.writeFileSync(purchasesPath(dir), '{ not json', { mode: 0o600 });
    const { svc } = service();
    assert.equal(svc.request(REQUEST, '42').ok, false);
  });
});

describe('the Stripe provider', () => {
  const KEY = 'test-only-key-value-for-vigyl';

  it('sends one confirmed PaymentIntent with the order amount and the purchase id as idempotency key', async () => {
    const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetch: FetchLike = async (url, init) => {
      sent.push({ url, headers: init.headers, body: init.body });
      return { status: 200, ok: true, json: async () => ({ id: 'pi_TESTONLY01', status: 'succeeded' }) };
    };
    const provider = new StripePurchaseProvider({ secretKey: KEY, customer: 'cus_TESTONLY01', paymentMethod: 'pm_TESTONLY01', fetch });
    const order = { purchaseId: 'pur_AAAAAAAAAAAAAAAA', item: 'x', amountMinor: 1250, currency: 'usd', payee: { name: 'certs-vendor', stripe_account: 'acct_TESTONLY01' }, description: 'Vigyl purchase' };
    const outcome = await provider.pay(order);
    assert.deepEqual(outcome, { ok: true, reference: 'pi_TESTONLY01', status: 'succeeded' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, 'https://api.stripe.com/v1/payment_intents');
    assert.equal(sent[0]!.headers['Idempotency-Key'], 'vigyl-purchase-pur_AAAAAAAAAAAAAAAA');
    const body = new URLSearchParams(sent[0]!.body);
    assert.equal(body.get('amount'), '1250');
    assert.equal(body.get('currency'), 'usd');
    assert.equal(body.get('confirm'), 'true');
    assert.equal(body.get('transfer_data[destination]'), 'acct_TESTONLY01');
    assert.equal(paymentIntentBody(order, 'cus_TESTONLY01', 'pm_TESTONLY01').get('customer'), 'cus_TESTONLY01');
  });

  it('reports a refusal by code only, never the response body', async () => {
    const fetch: FetchLike = async () => ({ status: 402, ok: false, json: async () => ({ error: { code: 'card_declined', message: 'secret detail ' + KEY } }) });
    const provider = new StripePurchaseProvider({ secretKey: KEY, customer: 'cus_TESTONLY01', paymentMethod: 'pm_TESTONLY01', fetch });
    const outcome = await provider.pay({ purchaseId: 'pur_AAAAAAAAAAAAAAAA', item: 'x', amountMinor: 1, currency: 'usd', payee: { name: 'p', stripe_account: 'acct_TESTONLY01' }, description: 'd' });
    assert.equal(outcome.ok, false);
    const reason = outcome.ok ? '' : outcome.reason;
    assert.match(reason, /card_declined/);
    assert.equal(reason.includes(KEY), false);
    assert.equal(reason.includes('secret detail'), false);
  });

  it('never logs, stores or audits the key on a whole purchase', async () => {
    budget();
    const lines: string[] = [];
    const original = { info: logger.info, warn: logger.warn, error: logger.error, debug: logger.debug };
    const capture = (...args: unknown[]) => {
      lines.push(JSON.stringify(args));
      return logger;
    };
    Object.assign(logger, { info: capture, warn: capture, error: capture, debug: capture });
    try {
      const fetch: FetchLike = async () => ({ status: 200, ok: true, json: async () => ({ id: 'pi_TESTONLY02', status: 'succeeded' }) });
      const provider = new StripePurchaseProvider({ secretKey: KEY, customer: 'cus_TESTONLY01', paymentMethod: 'pm_TESTONLY01', fetch });
      const { svc } = service({ provider });
      const outcome = svc.request(REQUEST, '42');
      assert.ok(outcome.ok);
      if (outcome.ok) await svc.approve(outcome.card.approvalId, APP_DEVICE);
    } finally {
      Object.assign(logger, original);
    }
    const everything = [lines.join(''), fs.readFileSync(purchasesPath(dir), 'utf8'), ...fs.readdirSync(path.join(dir, 'audit')).map((f) => fs.readFileSync(path.join(dir, 'audit', f), 'utf8'))].join('');
    assert.equal(everything.includes(KEY), false);
    assert.equal(everything.includes('pm_TESTONLY01'), false, 'not even the payment method id is kept');
    assert.ok(everything.includes('pi_TESTONLY02'), 'the receipt reference is kept');
  });
});
