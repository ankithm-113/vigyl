import type Stripe from 'stripe';
import type { DatabaseSync } from 'node:sqlite';
import { MSP_ORGS_PER_UNIT, planForPrice, type Config } from './config';
import { bySubscription, transaction, type License, type PaidPlan } from './db';
import { deriveKey, hashKey } from './keys';
import { affiliateCharge, attachAffiliate, recordAffiliateEarning } from './affiliates';
import { creditKey, creditPurchase, creditRefund, creditTotal, sendCreditEmail, type CreditAccount,
  type ListLineItems } from './credits';
import { pluginPurchase } from './marketplace';
import { attachReferral, cancelReferral, createReferralCrediter, recordFirstInvoice, type ReferralStripe } from './referrals';

// Stripe v23 has item-level period ends; older event payloads may have the
// subscription-level field instead. Only the fields we consume are required here.
interface Subscription {
  id: string;
  status: Stripe.Subscription.Status;
  customer?: Reference;
  current_period_end?: number;
  items: { data: { current_period_end?: number; quantity?: number | null; price: { id: string } }[] };
}

type Reference = string | { id: string } | null | undefined;

export interface StripeClient {
  webhooks: Pick<Stripe['webhooks'], 'constructEvent'>;
  subscriptions: { retrieve(id: string): Promise<Subscription> };
  prices: { retrieve(id: string): Promise<Pick<Stripe.Price, 'unit_amount' | 'currency'> & {
    recurring: Pick<NonNullable<Stripe.Price['recurring']>, 'interval'> | null;
  }> };
  checkout: { sessions: {
    create(params: Stripe.Checkout.SessionCreateParams): Promise<{ url: string | null }>;
    // Part 2 feature 109: a credit pack's price is checked from its line items.
    listLineItems?: ListLineItems;
  } };
  customers?: ReferralStripe['customers'];
}

export interface Mailer {
  sendMail(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

export interface Dependencies {
  config: Config;
  db: DatabaseSync;
  stripe: StripeClient;
  mailer: Mailer;
  clock: () => Date;
}

export const isPlan = (value: unknown): value is PaidPlan =>
  value === 'pro' || value === 'team' || value === 'enterprise' || value === 'msp';

export function isEmail(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254 || /[^!-~]/.test(value) ||
      /[<>,;:"()]/.test(value)) return false;
  const parts = value.split('@');
  const domain = parts[1];
  return parts.length === 2 && !!parts[0] && !!domain &&
    domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.');
}

function referenceId(value: Reference): string | undefined {
  return (typeof value === 'string' ? value : value?.id) || undefined;
}

function isoPeriod(end: number | undefined): string {
  if (!Number.isFinite(end) || !end || end <= 0) throw new Error('Missing Stripe period end');
  return new Date(end * 1000).toISOString();
}

function period(subscription: Subscription): string {
  return isoPeriod(subscription.items.data[0]?.current_period_end ?? subscription.current_period_end);
}

// Enterprise stores 0, which means unlimited: /license/validate turns it into null.
// An msp licence stores its client org limit: ten per unit of quantity.
function seats(plan: PaidPlan, subscription: Subscription): number {
  if (plan === 'enterprise') return 0;
  const quantity = subscription.items.data[0]?.quantity;
  const units = quantity && Number.isSafeInteger(quantity) && quantity > 0 ? quantity : 1;
  return plan === 'team' ? 10 : plan === 'msp' ? MSP_ORGS_PER_UNIT * units : units;
}

function active(subscription: Subscription): number {
  return ['active', 'trialing', 'past_due'].includes(subscription.status) ? 1 : 0;
}

// The one licence email, used by the webhook and by the portal's re-send. It
// always goes to the address stored on the licence, never to one supplied
// with a request.
export function sendLicenseEmail(config: Config, mailer: Mailer,
    license: Pick<License, 'email' | 'plan'>, key: string): Promise<unknown> {
  return mailer.sendMail({
    from: config.mailFrom,
    to: license.email,
    subject: `Your Vigyl ${license.plan.toUpperCase()} license key`,
    text: [
      `Thanks for subscribing to Vigyl ${license.plan.toUpperCase()}.`,
      '',
      'Your license key:',
      `  ${key}`,
      '',
      'Activate it on your server:',
      `  vigyl license activate ${key}`,
      '',
      'Docs: https://vigyl.dev/docs',
      'Support: hello@vigyl.dev',
      // Support only: Vigyl runs on the customer's own servers, so no uptime is promised.
      ...(license.plan === 'enterprise' ? ['Priority email support: reply to this email.'] : []),
      '',
      '- Ankith, Nulldesk',
    ].join(String.fromCharCode(10)),
  });
}

export function createWebhookHandler(deps: Dependencies) {
  const { db, config, stripe, mailer, clock } = deps;
  const sending = new Set<string>();
  const creditReferral = createReferralCrediter({ db, config, stripe, clock });
  const seen = (id: string) => !!db.prepare('SELECT 1 FROM stripe_events WHERE event_id = ?').get(id);

  async function sendPending(id: string): Promise<void> {
    const license = bySubscription(db, id);
    if (!license || license.email_sent || !license.active || sending.has(id)) return;
    sending.add(id);
    try {
      const key = deriveKey(config.licenseKeySecret, id);
      // A changed derivation secret must never cause a different key to be mailed.
      if (hashKey(key) !== license.key_hash) throw new Error('License key mismatch');
      await sendLicenseEmail(config, mailer, license, key);
      db.prepare('UPDATE licenses SET email_sent = 1, updated_at = ? WHERE subscription_id = ?')
        .run(clock().toISOString(), id);
    } catch {
      console.error('License email delivery failed');
    } finally {
      sending.delete(id);
    }
  }

  // The credits key goes to the account's own email after every purchase, so
  // a buyer who lost it gets it back with the next pack.
  async function mailCredits(accountId: string): Promise<void> {
    const account = db.prepare('SELECT * FROM credit_accounts WHERE id = ?').get(accountId) as CreditAccount | undefined;
    if (!account) return;
    try {
      await sendCreditEmail(config, mailer, account, creditKey(config.licenseKeySecret, account.id), creditTotal(db, account.id));
    } catch {
      console.error('Credits email delivery failed');
    }
  }

  return async function handle(event: Stripe.Event): Promise<{ received: true; duplicate?: true }> {
    if (seen(event.id)) return { received: true, duplicate: true };

    // Fetch Stripe data before opening a synchronous SQLite transaction. Recheck
    // event identity inside it because a concurrent delivery may have committed.
    let apply: (now: string) => string | undefined = () => undefined;
    // Part 2 feature 109: the credit account whose key to mail after the commit.
    let creditMail: string | undefined;
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        // A paid plugin (Month 16): a one-time session this server made. It
        // only records the sale; no key, email or money moves here.
        if (session.mode === 'payment' && session.metadata?.kind === 'credits') {
          const listLineItems = stripe.checkout.sessions.listLineItems?.bind(stripe.checkout.sessions);
          const record = await creditPurchase(db, config, session, listLineItems);
          if (record) apply = (now) => { creditMail = record(now); return undefined; };
          break;
        }
        if (session.mode === 'payment') {
          const record = pluginPurchase(db, config, session);
          if (record) apply = (now) => { record(now); return undefined; };
          break;
        }
        if (session.mode !== 'subscription') break;
        const claimed = session.metadata?.plan;
        const email = session.customer_details?.email ?? session.customer_email ?? session.metadata?.email;
        const id = referenceId(session.subscription);
        // Metadata may be absent (the plan then comes from the price alone), but
        // a present value that is no plan at all marks a session we did not make.
        if ((claimed !== undefined && !isPlan(claimed)) || !isEmail(email) || !id) {
          console.warn('Ignoring checkout without valid subscription, plan or email');
          break;
        }
        const subscription = await stripe.subscriptions.retrieve(id);
        // The price id decides the plan, monthly or annual alike: metadata is
        // only a hint, so a tampered or missing value cannot turn PRO into TEAM.
        const plan = planForPrice(config, subscription.items.data[0]?.price.id)?.plan;
        if (!plan) {
          console.warn('Ignoring checkout whose subscription price is not a configured plan');
          break;
        }
        if (claimed !== undefined && claimed !== plan) {
          console.warn('Checkout metadata plan disagrees with its price; using the price');
        }
        const until = period(subscription);
        apply = (now) => {
          db.prepare(`
            INSERT INTO licenses
              (key_hash, subscription_id, customer_id, email, plan, seats, valid_until, active, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(subscription_id) DO UPDATE SET
              customer_id = excluded.customer_id, email = excluded.email, plan = excluded.plan,
              seats = excluded.seats, valid_until = excluded.valid_until,
              active = excluded.active, updated_at = excluded.updated_at
          `).run(hashKey(deriveKey(config.licenseKeySecret, id)), id, referenceId(session.customer) ?? null,
            email, plan, seats(plan, subscription), until, active(subscription), now, now);
          // Only this server creates sessions, so the metadata is ours; the
          // code is still checked against the codes table before it counts.
          attachReferral(db, session.metadata?.referral_code, id, now);
          // Part 2 feature 111: an affiliate's code. It only records; nothing is paid.
          attachAffiliate(db, config, session.metadata?.affiliate_code, id, referenceId(session.customer) ?? null, email, now);
          return id;
        };
        break;
      }
      case 'invoice.paid': {
        const invoice = event.data.object as Stripe.Invoice & { subscription?: Reference };
        // In v23 the subscription moved to parent.subscription_details.
        const id = referenceId(invoice.parent?.subscription_details?.subscription ?? invoice.subscription);
        if (!id) break;
        const ends = invoice.lines?.data.map(line => line.period?.end)
          .filter((end): end is number => typeof end === 'number' && end > 0) ?? [];
        const until = ends.length ? isoPeriod(Math.max(...ends)) : period(await stripe.subscriptions.retrieve(id));
        // Checkout's first invoice has billing_reason subscription_create.
        const invoiceId = invoice.billing_reason === 'subscription_create' ? invoice.id : undefined;
        apply = (now) => {
          if (invoiceId) recordFirstInvoice(db, id, invoiceId, invoice.amount_paid ?? 0, now);
          recordAffiliateEarning(db, id, invoice.id, invoice.amount_paid, invoice.currency, now);
          db.prepare(`
            UPDATE licenses SET valid_until = max(valid_until, ?), active = 1, updated_at = ?
            WHERE subscription_id = ?
          `).run(until, now, id);
          return id;
        };
        break;
      }
      case 'customer.subscription.updated': {
        const subscription: Subscription = event.data.object;
        const price = subscription.items.data[0]?.price.id;
        const until = period(subscription);
        apply = (now) => {
          const existing = bySubscription(db, subscription.id);
          if (!existing) return;
          const plan = planForPrice(config, price)?.plan ?? existing.plan;
          db.prepare(`
            UPDATE licenses SET plan = ?, seats = ?, valid_until = ?, active = ?, updated_at = ?
            WHERE subscription_id = ?
          `).run(plan, seats(plan, subscription), until, active(subscription), now, subscription.id);
          return undefined;
        };
        break;
      }
      // Part 2: a refund takes back unused credits (109) and an affiliate's
      // share of the refunded invoice (111); any charge may carry a card
      // fingerprint for the affiliate self-referral check.
      case 'charge.succeeded':
      case 'charge.refunded': {
        const charge = event.data.object;
        const refund = event.type === 'charge.refunded' ? creditRefund(db, charge) : undefined;
        apply = (now) => {
          refund?.(now);
          affiliateCharge(db, charge);
          return undefined;
        };
        break;
      }
      case 'customer.subscription.deleted': {
        const id = event.data.object.id;
        apply = (now) => {
          db.prepare('UPDATE licenses SET active = 0, updated_at = ? WHERE subscription_id = ?').run(now, id);
          cancelReferral(db, id);
          return undefined;
        };
        break;
      }
    }

    const result = transaction(db, () => {
      if (seen(event.id)) return { duplicate: true } as const;
      const now = clock().toISOString();
      const id = apply(now);
      db.prepare('INSERT INTO stripe_events (event_id, type, processed_at) VALUES (?, ?, ?)')
        .run(event.id, event.type, now);
      return { duplicate: false, id } as const;
    });
    if (result.duplicate) return { received: true, duplicate: true };
    if (creditMail) await mailCredits(creditMail);
    // The licence and event are durable even when SMTP is down. A later checkout
    // or paid invoice retries the same key; exact event duplicates do nothing.
    if (result.id) await sendPending(result.id);
    // After the commit, like the email: a Stripe failure leaves the referral
    // pending, and the referred subscription's next paid invoice retries it.
    if (result.id) await creditReferral(result.id);
    return { received: true };
  };
}
