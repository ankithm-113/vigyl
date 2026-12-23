import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { planForPrice, type Config } from './config';
import { bySubscription } from './db';

// Referral program. A customer with an active licence shares one code per
// subscription; a new customer who checks out with it gets the Stripe coupon
// in STRIPE_REFERRAL_COUPON (Stripe does the discount maths), and once the new
// subscription's first invoice is paid the referrer's Stripe customer balance
// gets one month of the referrer's own plan. The build guide's version took a
// raw licence key for its stats, used nanoid, mixed codes and referrals in one
// single-use table and credited nothing; this replaces it.

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const CODE_LENGTH = 8;
// 252 = 7 * 36. Bytes from 252 up are dropped, or the first four characters
// of the alphabet would come up more often than the rest.
const UNBIASED_BELOW = 252;
const CODE = new RegExp('^ref_[a-z0-9]{' + CODE_LENGTH + '}$');
const DAY = 24 * 60 * 60 * 1000;
export const CREDIT_CAP = 12;
export const CREDIT_WINDOW_MS = 365 * DAY;

export const isReferralCode = (value: unknown): value is string => typeof value === 'string' && CODE.test(value);

export function generateCode(random: (size: number) => Buffer = randomBytes): string {
  let out = '';
  while (out.length < CODE_LENGTH) {
    for (const byte of random(16)) {
      if (byte < UNBIASED_BELOW && out.length < CODE_LENGTH) out += ALPHABET[byte % ALPHABET.length];
    }
  }
  return 'ref_' + out;
}

/** The subscription's code, made on first use. Codes are unique by primary key. */
export function codeFor(db: DatabaseSync, subscriptionId: string, now: string,
    random?: (size: number) => Buffer): string {
  const existing = () => (db.prepare('SELECT code FROM referral_codes WHERE subscription_id = ?')
    .get(subscriptionId) as { code: string } | undefined)?.code;
  const found = existing();
  if (found) return found;
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateCode(random);
    const inserted = db.prepare('INSERT INTO referral_codes (code, subscription_id, created_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT DO NOTHING').run(code, subscriptionId, now);
    if (inserted.changes) return code;
    // Either the code is taken (try another) or this subscription got one meanwhile.
    const raced = existing();
    if (raced) return raced;
  }
  throw new Error('Could not create a unique referral code');
}

export interface ReferralStats { referred: number; credited: number; pending: number; notCredited: number }

export function referralStats(db: DatabaseSync, subscriptionId: string): ReferralStats {
  const row = db.prepare(`
    SELECT count(*) AS referred,
           count(*) FILTER (WHERE status = 'credited') AS credited,
           count(*) FILTER (WHERE status = 'pending') AS pending,
           count(*) FILTER (WHERE status = 'not_credited') AS not_credited
    FROM referrals WHERE referrer_subscription_id = ?
  `).get(subscriptionId) as { referred: number; credited: number; pending: number; not_credited: number };
  return { referred: row.referred, credited: row.credited, pending: row.pending, notCredited: row.not_credited };
}

function current(db: DatabaseSync, subscriptionId: string, now: number) {
  const license = bySubscription(db, subscriptionId);
  return license && license.active && Date.parse(license.valid_until) > now ? license : undefined;
}

/**
 * The code a checkout may use, or undefined. Referrals must be on, the code
 * well formed, known, and owned by a subscription whose licence is active now,
 * and the buyer's email must not be the referrer's own. Every refusal looks
 * the same to the caller: the checkout simply goes ahead without a discount,
 * so a request cannot learn which codes exist.
 */
export function checkoutReferral(db: DatabaseSync, config: Config, ref: unknown, email: string,
    now: number): string | undefined {
  if (!config.stripeReferralCoupon || !isReferralCode(ref)) return undefined;
  const owner = db.prepare('SELECT subscription_id FROM referral_codes WHERE code = ?').get(ref) as
    { subscription_id: string } | undefined;
  const license = owner && current(db, owner.subscription_id, now);
  if (!license || license.email.toLowerCase() === email.toLowerCase()) return undefined;
  return ref;
}

// The webhook's synchronous steps. Each runs inside its event's transaction.

/** checkout.session.completed: attach the new subscription to the code it was sold with. */
export function attachReferral(db: DatabaseSync, code: unknown, referredId: string, now: string): void {
  if (!isReferralCode(code)) return;
  const owner = db.prepare('SELECT subscription_id FROM referral_codes WHERE code = ?').get(code) as
    { subscription_id: string } | undefined;
  if (!owner || owner.subscription_id === referredId) return;
  const first = db.prepare('SELECT amount_paid, paid_at FROM first_invoices WHERE subscription_id = ?')
    .get(referredId) as { amount_paid: number; paid_at: string } | undefined;
  const unpaid = first !== undefined && !(first.amount_paid > 0);
  // UNIQUE(referred_subscription_id): a replayed or second checkout cannot re-attach it.
  db.prepare(`
    INSERT INTO referrals (code, referrer_subscription_id, referred_subscription_id, status, reason, created_at, qualified_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(referred_subscription_id) DO NOTHING
  `).run(code, owner.subscription_id, referredId, unpaid ? 'not_credited' : 'pending', unpaid ? 'unpaid' : null,
    now, first && !unpaid ? first.paid_at : null);
}

/**
 * invoice.paid for a subscription's first invoice (billing_reason
 * subscription_create). Only that invoice decides: paid above zero qualifies
 * the referral, zero ends it. Later invoices never qualify one.
 */
export function recordFirstInvoice(db: DatabaseSync, subscriptionId: string, invoiceId: string,
    amountPaid: number, now: string): void {
  db.prepare(`INSERT INTO first_invoices (subscription_id, invoice_id, amount_paid, paid_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(subscription_id) DO NOTHING`).run(subscriptionId, invoiceId, amountPaid, now);
  const first = db.prepare('SELECT amount_paid, paid_at FROM first_invoices WHERE subscription_id = ?')
    .get(subscriptionId) as { amount_paid: number; paid_at: string };
  if (first.amount_paid > 0) {
    db.prepare(`UPDATE referrals SET qualified_at = coalesce(qualified_at, ?)
      WHERE referred_subscription_id = ? AND status = 'pending'`).run(first.paid_at, subscriptionId);
  } else {
    db.prepare(`UPDATE referrals SET status = 'not_credited', reason = 'unpaid'
      WHERE referred_subscription_id = ? AND status = 'pending' AND qualified_at IS NULL`).run(subscriptionId);
  }
}

/** customer.subscription.deleted before the first payment: nothing will ever qualify it. */
export function cancelReferral(db: DatabaseSync, referredId: string): void {
  db.prepare(`UPDATE referrals SET status = 'not_credited', reason = 'cancelled'
    WHERE referred_subscription_id = ? AND status = 'pending' AND qualified_at IS NULL`).run(referredId);
}

// The asynchronous step: the Stripe credit itself.

type Reference = string | { id: string } | null | undefined;

interface BalanceTransaction { id: string; metadata?: Record<string, string> | null }

export interface ReferralStripe {
  subscriptions: { retrieve(id: string): Promise<{ status: string; customer?: Reference;
    items: { data: { price: { id: string } }[] } }> };
  prices: { retrieve(id: string): Promise<{ unit_amount: number | null; currency: string }> };
  // Optional in the type so test fakes of other routes need not carry it;
  // without it a credit stays pending (main() always passes the real client).
  customers?: {
    createBalanceTransaction(id: string, params: { amount: number; currency: string; description: string;
      metadata: Record<string, string> }, options: { idempotencyKey: string }): Promise<BalanceTransaction>;
    listBalanceTransactions(id: string, params: { limit: number }): Promise<{ data: BalanceTransaction[] }>;
  };
}

interface ReferralRow {
  id: number;
  referrer_subscription_id: string;
  referred_subscription_id: string;
  attempted_at: string | null;
}

const referenceId = (value: Reference) => (typeof value === 'string' ? value : value?.id) || undefined;

/** The Stripe idempotency key of one referral's credit: the same on every retry. */
export const creditKey = (row: Pick<ReferralRow, 'id' | 'referred_subscription_id'>) =>
  'vigyl-referral-' + row.id + '-' + row.referred_subscription_id;

export function createReferralCrediter(deps: { db: DatabaseSync; config: Config; stripe: ReferralStripe;
    clock: () => Date }) {
  const { db, config, stripe, clock } = deps;
  // One credit at a time per referrer, so two referrals qualifying together
  // cannot both pass the cap check. The server runs as a single instance.
  const queues = new Map<string, Promise<void>>();

  const pending = (id: number) => db.prepare(`SELECT * FROM referrals WHERE id = ? AND status = 'pending'`)
    .get(id) as ReferralRow | undefined;
  const refuse = (id: number, reason: 'cap' | 'self' | 'cancelled') => db.prepare(
    `UPDATE referrals SET status = 'not_credited', reason = ? WHERE id = ? AND status = 'pending'`).run(reason, id);

  async function attempt(id: number): Promise<void> {
    const row = pending(id);
    if (!row) return;
    const now = clock();
    const referrer = current(db, row.referrer_subscription_id, now.getTime());
    if (!referrer) {
      refuse(id, 'cancelled');
      return;
    }
    const referred = bySubscription(db, row.referred_subscription_id);
    const sameEmail = referred !== undefined && referred.email.toLowerCase() === referrer.email.toLowerCase();
    const sameCustomer = (customer: string | null | undefined) =>
      !!customer && !!referred?.customer_id && customer === referred.customer_id;
    if (sameEmail || sameCustomer(referrer.customer_id)) {
      refuse(id, 'self');
      return;
    }
    const since = new Date(now.getTime() - CREDIT_WINDOW_MS).toISOString();
    const { n } = db.prepare(`SELECT count(*) AS n FROM referrals
      WHERE referrer_subscription_id = ? AND status = 'credited' AND credited_at > ?`)
      .get(row.referrer_subscription_id, since) as { n: number };
    if (n >= CREDIT_CAP) {
      refuse(id, 'cap');
      return;
    }

    // Stripe decides whether the referrer is still subscribed, who the
    // customer is and what one month of their plan costs.
    const subscription = await stripe.subscriptions.retrieve(row.referrer_subscription_id);
    if (subscription.status !== 'active') {
      refuse(id, 'cancelled');
      return;
    }
    const customer = referenceId(subscription.customer) ?? referrer.customer_id ?? undefined;
    if (!customer) throw new Error('Referrer has no Stripe customer');
    if (sameCustomer(customer)) {
      refuse(id, 'self');
      return;
    }
    const priceId = subscription.items.data[0]?.price.id;
    const plan = planForPrice(config, priceId);
    if (!plan || !priceId) throw new Error('Referrer price is not a configured plan');
    const price = await stripe.prices.retrieve(priceId);
    const unit = price.unit_amount;
    if (typeof unit !== 'number' || !Number.isSafeInteger(unit) || unit <= 0 ||
        typeof price.currency !== 'string' || !price.currency) throw new Error('Referrer price has no amount');
    // The owner's rule: one month of the referrer's plan; an annual price
    // divided by twelve, rounded down to the smallest currency unit.
    const amount = plan.billing === 'annual' ? Math.floor(unit / 12) : unit;
    if (amount <= 0) throw new Error('Referral credit would be zero');
    if (!stripe.customers) throw new Error('Stripe customers API unavailable');

    const key = creditKey(row);
    let transactionId: string | undefined;
    if (row.attempted_at) {
      // A credit was sent before and its outcome was not recorded. Stripe keeps
      // idempotency keys for a day only, so look for it before sending again.
      const recent = await stripe.customers.listBalanceTransactions(customer, { limit: 100 });
      transactionId = recent.data.find(entry => entry.metadata?.vigyl_referral === key)?.id;
    } else {
      db.prepare('UPDATE referrals SET attempted_at = ? WHERE id = ?').run(now.toISOString(), id);
    }
    if (!transactionId) {
      // A negative amount is a credit, used up by the customer's next invoices.
      const created = await stripe.customers.createBalanceTransaction(customer, {
        amount: -amount, currency: price.currency, description: 'Vigyl referral credit',
        metadata: { vigyl_referral: key },
      }, { idempotencyKey: key });
      transactionId = created.id;
    }
    db.prepare(`UPDATE referrals SET status = 'credited', credited_at = ?, amount = ?, currency = ?,
      balance_transaction_id = ? WHERE id = ? AND status = 'pending'`)
      .run(clock().toISOString(), amount, price.currency, transactionId, id);
  }

  /** Credits the referral of this (referred) subscription when it is due. Never throws. */
  return async function credit(referredId: string): Promise<void> {
    const row = db.prepare(`SELECT id, referrer_subscription_id FROM referrals
      WHERE referred_subscription_id = ? AND status = 'pending' AND qualified_at IS NOT NULL`)
      .get(referredId) as { id: number; referrer_subscription_id: string } | undefined;
    if (!row) return;
    const referrer = row.referrer_subscription_id;
    const run = (queues.get(referrer) ?? Promise.resolve()).then(() => attempt(row.id)).catch(() => {
      // Fixed text: a Stripe error can carry request details. The row stays
      // pending and the next paid invoice of the referred subscription retries.
      console.error('Referral credit failed; it stays pending');
    });
    queues.set(referrer, run);
    await run;
    if (queues.get(referrer) === run) queues.delete(referrer);
  };
}

/** Start-up check of the coupon's shape. Returns what is wrong, or nothing. */
export async function checkReferralCoupon(stripe: { coupons: { retrieve(id: string): Promise<{
    valid?: boolean; percent_off?: number | null; duration?: string; duration_in_months?: number | null }> } },
    id: string): Promise<string[]> {
  let coupon;
  try {
    coupon = await stripe.coupons.retrieve(id);
  } catch {
    return ['STRIPE_REFERRAL_COUPON could not be read from Stripe; referral checkouts will fail until it exists'];
  }
  const problems: string[] = [];
  if (coupon.valid === false) problems.push('the referral coupon is no longer valid in Stripe');
  if (coupon.percent_off !== 20) problems.push('the referral coupon is not 20% off');
  if (coupon.duration !== 'repeating' || coupon.duration_in_months !== 3) {
    problems.push('the referral coupon is not duration repeating, duration_in_months 3');
  }
  return problems;
}
