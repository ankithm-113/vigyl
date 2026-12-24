import { randomBytes } from 'node:crypto';
import type Stripe from 'stripe';
import type { DatabaseSync } from 'node:sqlite';
import type { AffiliateConfig } from './business-config';
import { generateCode } from './referrals';

// The affiliate and reseller programme (part 2 feature 111). It extends the
// referral links: an affiliate (any signed-in portal user, customer or not)
// gets a code, and for AFFILIATE_MONTHS after a customer checks out with it
// the affiliate earns AFFILIATE_SHARE_PERCENT of every invoice that customer
// pays, recorded from the signed invoice.paid webhook. The share and the end
// date are copied onto the referral when it is made, so a later config change
// never rewrites what was earned. Nothing here pays anyone: an admin pays by
// hand and records the payout, and "owed" is earned minus recorded payouts.
// A customer who is the affiliate (the same email, a Stripe customer of the
// affiliate's own licences, or the same card fingerprint when Stripe reports
// one) earns nothing.

const CODE = new RegExp('^aff_[a-z0-9]{8}$');

export interface Affiliate {
  id: string;
  code: string;
  email: string;
  active: number;
  created_at: string;
}

export const isAffiliateCode = (value: unknown): value is string => typeof value === 'string' && CODE.test(value);
export const isAffiliateId = (value: unknown): value is string =>
  typeof value === 'string' && new RegExp('^af_[A-Za-z0-9_-]{16}$').test(value);

export function affiliateByEmail(db: DatabaseSync, email: string): Affiliate | undefined {
  return db.prepare('SELECT * FROM affiliates WHERE email = ?').get(email.toLowerCase()) as Affiliate | undefined;
}

export function affiliateByCode(db: DatabaseSync, code: string): Affiliate | undefined {
  return db.prepare('SELECT * FROM affiliates WHERE code = ?').get(code) as Affiliate | undefined;
}

/** Join: one affiliate per email, its code made once. */
export function joinAffiliate(db: DatabaseSync, email: string, now: string, random?: (size: number) => Buffer): Affiliate {
  const lower = email.toLowerCase();
  const existing = affiliateByEmail(db, lower);
  if (existing) return existing;
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = 'aff_' + generateCode(random).slice(4);
    const inserted = db.prepare(`INSERT INTO affiliates (id, code, email, active, created_at) VALUES (?, ?, ?, 1, ?)
      ON CONFLICT DO NOTHING`).run('af_' + randomBytes(12).toString('base64url'), code, lower, now);
    if (inserted.changes) return affiliateByEmail(db, lower)!;
    const raced = affiliateByEmail(db, lower);
    if (raced) return raced;
  }
  throw new Error('Could not create a unique affiliate code');
}

/** The code a checkout may carry, or undefined: unknown, inactive or the buyer's own all look the same. */
export function checkoutAffiliate(db: DatabaseSync, config: { business: { affiliate?: AffiliateConfig } },
    code: unknown, email: string): string | undefined {
  if (!config.business.affiliate || !isAffiliateCode(code)) return undefined;
  const affiliate = affiliateByCode(db, code);
  if (!affiliate || !affiliate.active || affiliate.email === email.toLowerCase()) return undefined;
  return code;
}

// Stripe customers that belong to the affiliate: those of licences bought with its email.
function ownCustomers(db: DatabaseSync, affiliate: Affiliate): string[] {
  return (db.prepare(`SELECT DISTINCT customer_id FROM licenses WHERE lower(email) = ? AND customer_id IS NOT NULL`)
    .all(affiliate.email) as { customer_id: string }[]).map(row => row.customer_id);
}

/**
 * checkout.session.completed with an affiliate code: attach the subscription.
 * Runs inside the event's transaction. A self-referral is recorded as 'self'
 * so a replay cannot attach it again, and it never earns.
 */
export function attachAffiliate(db: DatabaseSync, config: { business: { affiliate?: AffiliateConfig } }, code: unknown,
    subscriptionId: string, customerId: string | null, email: string, now: string): void {
  const settings = config.business.affiliate;
  if (!settings || !isAffiliateCode(code)) return;
  const affiliate = affiliateByCode(db, code);
  if (!affiliate || !affiliate.active) return;
  const self = affiliate.email === email.toLowerCase() || (customerId !== null && ownCustomers(db, affiliate).includes(customerId));
  const end = new Date(now);
  end.setUTCMonth(end.getUTCMonth() + settings.months);
  const ends = end.toISOString();
  db.prepare(`INSERT INTO affiliate_referrals (subscription_id, affiliate_id, customer_id, share_bps, created_at, ends_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(subscription_id) DO NOTHING`)
    .run(subscriptionId, affiliate.id, customerId, settings.shareBps, now, ends, self ? 'self' : 'active');
  if (!self) markFingerprintSelfReferrals(db);
}

/** invoice.paid: record the affiliate's share of a referred subscription's payment. */
export function recordAffiliateEarning(db: DatabaseSync, subscriptionId: string, invoiceId: string | undefined,
    amountPaid: unknown, currency: unknown, now: string): void {
  if (!invoiceId || typeof amountPaid !== 'number' || !Number.isSafeInteger(amountPaid) || amountPaid <= 0 ||
      typeof currency !== 'string' || !/^[a-z]{3}$/.test(currency)) return;
  const referral = db.prepare(`SELECT affiliate_id, share_bps, ends_at, status FROM affiliate_referrals
    WHERE subscription_id = ?`).get(subscriptionId) as
    { affiliate_id: string; share_bps: number; ends_at: string; status: string } | undefined;
  if (!referral || referral.status !== 'active' || now >= referral.ends_at) return;
  db.prepare(`INSERT INTO affiliate_earnings (invoice_id, affiliate_id, subscription_id, amount_paid, currency, share_bps, paid_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(invoice_id) DO NOTHING`)
    .run(invoiceId, referral.affiliate_id, subscriptionId, amountPaid, currency, referral.share_bps, now);
}

type Reference = string | { id: string } | null | undefined;
const referenceId = (value: Reference) => (typeof value === 'string' ? value : value?.id) || undefined;

/**
 * charge.succeeded and charge.refunded: keep the card fingerprint (when Stripe
 * gives one) for the self-referral check, and apply a refund of an invoice
 * that earned a share. Runs inside the event's transaction.
 */
export function affiliateCharge(db: DatabaseSync, charge: Stripe.Charge): void {
  const customer = referenceId(charge.customer as Reference);
  const fingerprint = charge.payment_method_details?.card?.fingerprint;
  if (customer && typeof fingerprint === 'string' && fingerprint && fingerprint.length <= 100) {
    const added = db.prepare(`INSERT INTO payment_fingerprints (customer_id, fingerprint) VALUES (?, ?)
      ON CONFLICT DO NOTHING`).run(customer, fingerprint);
    if (added.changes) markFingerprintSelfReferrals(db);
  }
  // Older API versions name the invoice on the charge; newer ones do not, and
  // such a refund is then adjusted by hand (docs/AFFILIATES.md).
  const invoice = referenceId((charge as unknown as { invoice?: Reference }).invoice);
  const refunded = charge.amount_refunded;
  if (invoice && typeof refunded === 'number' && Number.isSafeInteger(refunded) && refunded > 0) {
    db.prepare(`UPDATE affiliate_earnings SET amount_refunded = min(amount_paid, max(amount_refunded, ?))
      WHERE invoice_id = ?`).run(refunded, invoice);
  }
}

/**
 * A referred customer who pays with a card that one of the affiliate's own
 * Stripe customers also used is the affiliate: the referral becomes 'self'
 * and its earnings are voided. Payouts already recorded stay recorded, so
 * the report can show a negative amount owed for the admin to settle.
 */
export function markFingerprintSelfReferrals(db: DatabaseSync): void {
  const caught = db.prepare(`
    SELECT DISTINCT r.subscription_id AS id FROM affiliate_referrals r
    JOIN affiliates a ON a.id = r.affiliate_id
    JOIN payment_fingerprints referred ON referred.customer_id = r.customer_id
    JOIN payment_fingerprints own ON own.fingerprint = referred.fingerprint AND own.customer_id != r.customer_id
    JOIN licenses l ON l.customer_id = own.customer_id AND lower(l.email) = a.email
    WHERE r.status = 'active'
  `).all() as { id: string }[];
  for (const { id } of caught) {
    db.prepare(`UPDATE affiliate_referrals SET status = 'self' WHERE subscription_id = ?`).run(id);
    db.prepare('UPDATE affiliate_earnings SET void = 1 WHERE subscription_id = ?').run(id);
  }
  if (caught.length) console.warn('Affiliate: ' + caught.length + " referral(s) matched the affiliate's own card and earn nothing");
}

// Each earning is rounded down to a whole cent on its own, as plugin payouts are.
const EARNED = 'sum(CASE WHEN e.void = 1 THEN 0 ELSE ((e.amount_paid - e.amount_refunded) * e.share_bps) / 10000 END)';

export interface AffiliateMoney { currency: string; earned_cents: number; paid_cents: number; owed_cents: number }

/** Earned, paid by hand and owed, per currency, for one affiliate. */
export function affiliateMoney(db: DatabaseSync, affiliateId: string): AffiliateMoney[] {
  const earned = db.prepare(`SELECT e.currency AS currency, ${EARNED} AS cents FROM affiliate_earnings e
    WHERE e.affiliate_id = ? GROUP BY e.currency`).all(affiliateId) as { currency: string; cents: number }[];
  const paid = db.prepare(`SELECT currency, sum(amount) AS cents FROM affiliate_payouts WHERE affiliate_id = ?
    GROUP BY currency`).all(affiliateId) as { currency: string; cents: number }[];
  const currencies = [...new Set([...earned, ...paid].map(row => row.currency))].sort();
  return currencies.map(currency => {
    const earned_cents = earned.find(row => row.currency === currency)?.cents ?? 0;
    const paid_cents = paid.find(row => row.currency === currency)?.cents ?? 0;
    return { currency, earned_cents, paid_cents, owed_cents: earned_cents - paid_cents };
  });
}

export function affiliateStats(db: DatabaseSync, affiliateId: string): { referred: number; self: number } {
  const row = db.prepare(`SELECT count(*) FILTER (WHERE status = 'active') AS referred,
    count(*) FILTER (WHERE status = 'self') AS self FROM affiliate_referrals WHERE affiliate_id = ?`)
    .get(affiliateId) as { referred: number; self: number };
  return { referred: row.referred, self: row.self };
}

/** GET /admin/affiliates: what is owed to whom. Nothing is paid from here. */
export function affiliatePayoutsReport(db: DatabaseSync, now: Date) {
  const affiliates = db.prepare('SELECT * FROM affiliates ORDER BY created_at, id').all() as unknown as Affiliate[];
  return {
    affiliates: affiliates.map(affiliate => ({
      id: affiliate.id, code: affiliate.code, email: affiliate.email, active: !!affiliate.active,
      ...affiliateStats(db, affiliate.id), money: affiliateMoney(db, affiliate.id),
    })).filter(entry => entry.referred || entry.self || entry.money.length),
    generated_at: now.toISOString(),
    note: 'Owed = earned minus payouts recorded with POST /admin/affiliates/<id>/payouts. Nothing is paid from here: payouts are made by hand.',
  };
}

/** Record a payout an admin made by hand. It moves no money; it only lowers what is owed. */
export function recordAffiliatePayout(db: DatabaseSync, affiliateId: string, body: Record<string, unknown>, now: string):
    { ok: true } | { ok: false; status: number; error: string } {
  if (!db.prepare('SELECT 1 FROM affiliates WHERE id = ?').get(affiliateId)) return { ok: false, status: 404, error: 'No such affiliate' };
  const { amount_cents: amount, currency, note } = body;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 || amount > 100_000_000 ||
      typeof currency !== 'string' || !/^[a-z]{3}$/.test(currency) ||
      (note !== undefined && (typeof note !== 'string' || note.length > 200))) {
    return { ok: false, status: 400, error: 'Send JSON: { amount_cents: whole number > 0, currency: "usd", note?: text }' };
  }
  db.prepare('INSERT INTO affiliate_payouts (affiliate_id, amount, currency, note, recorded_at) VALUES (?, ?, ?, ?, ?)')
    .run(affiliateId, amount, currency, typeof note === 'string' ? note : null, now);
  return { ok: true };
}
