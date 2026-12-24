import type Stripe from 'stripe';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config';
import { bySubscription } from './db';
import type { PaidPlugin } from './plugin-registry';

// Paid plugins (Month 16 feature 60). A purchase is a one-time Stripe Checkout
// for the registry entry's own price; the signed webhook records it against
// the buyer's licence, and /license/validate then lists the plugin. Authors are
// owed their share of each sale; the payouts report says how much, and nothing
// here moves money: payouts are made by hand.

export function findPaidPlugin(config: Pick<Config, 'paidPlugins'>, name: unknown): PaidPlugin | undefined {
  return typeof name === 'string' ? config.paidPlugins.find(plugin => plugin.name === name) : undefined;
}

export function purchasedPlugins(db: DatabaseSync, licenceRef: string): string[] {
  return (db.prepare('SELECT DISTINCT plugin FROM plugin_purchases WHERE licence_ref = ? ORDER BY plugin')
    .all(licenceRef) as { plugin: string }[]).map(row => row.plugin);
}

export function hasPurchased(db: DatabaseSync, licenceRef: string, plugin: string): boolean {
  return !!db.prepare('SELECT 1 FROM plugin_purchases WHERE licence_ref = ? AND plugin = ?').get(licenceRef, plugin);
}

const REF = new RegExp('^(sub|org):[A-Za-z0-9_-]{1,200}$');

// Does the reference still name a licence or client org on this server?
function refExists(db: DatabaseSync, ref: string): boolean {
  if (!REF.test(ref)) return false;
  const id = ref.slice(4);
  if (ref.startsWith('sub:')) return bySubscription(db, id) !== undefined;
  return !!db.prepare('SELECT 1 FROM msp_orgs WHERE id = ?').get(id);
}

export function pluginCheckoutParams(config: Config, plugin: PaidPlugin, licenceRef: string):
    Stripe.Checkout.SessionCreateParams {
  return {
    mode: 'payment',
    line_items: [{ price: plugin.stripePrice, quantity: 1 }],
    success_url: config.publicUrl + '/activated?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: config.publicUrl + '/pricing',
    // Read back by the webhook. The price comes from the registry, never the request.
    metadata: { plugin: plugin.name, licence_ref: licenceRef },
  };
}

/**
 * The webhook's part for a completed one-time Checkout Session. Returns the
 * write to run inside the event's transaction, or undefined for a session
 * that is not a paid plugin purchase this server made.
 */
export function pluginPurchase(db: DatabaseSync, config: Config, session: Stripe.Checkout.Session):
    ((now: string) => void) | undefined {
  const name = session.metadata?.plugin;
  const ref = session.metadata?.licence_ref;
  const plugin = findPaidPlugin(config, name);
  const amount = session.amount_total;
  const currency = session.currency;
  if (!plugin || typeof ref !== 'string' || session.payment_status !== 'paid' ||
      typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0 ||
      typeof currency !== 'string' || !/^[a-z]{3}$/.test(currency)) {
    console.warn('Ignoring a one-time checkout that is not a paid plugin purchase');
    return undefined;
  }
  return (now) => {
    if (!refExists(db, ref)) {
      console.warn('Ignoring a plugin purchase for a licence this server does not have');
      return;
    }
    db.prepare(`INSERT OR IGNORE INTO plugin_purchases
        (session_id, plugin, licence_ref, author, share_bps, amount, currency, purchased_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(session.id, plugin.name, ref, plugin.author, plugin.shareBps, amount, currency, now);
  };
}

export interface PayoutRow {
  author: string;
  currency: string;
  sales: number;
  gross_cents: number;
  owed_cents: number;
}

/**
 * Per author and currency: sales, gross and the amount owed at the share each
 * sale recorded. Each sale is rounded down to a whole cent on its own, so the
 * report never owes more than the sales add up to.
 */
export function payoutsReport(db: DatabaseSync, now: Date) {
  const authors = db.prepare(`
    SELECT author, currency, count(*) AS sales, sum(amount) AS gross_cents,
           sum((amount * share_bps) / 10000) AS owed_cents
    FROM plugin_purchases GROUP BY author, currency ORDER BY author, currency
  `).all() as unknown as PayoutRow[];
  const totals = db.prepare(`
    SELECT currency, count(*) AS sales, sum(amount) AS gross_cents,
           sum((amount * share_bps) / 10000) AS owed_cents
    FROM plugin_purchases GROUP BY currency ORDER BY currency
  `).all() as unknown as Omit<PayoutRow, 'author'>[];
  return {
    authors: authors.map(row => ({ ...row })),
    totals: totals.map(row => ({ ...row })),
    generated_at: now.toISOString(),
    note: 'Amounts owed at the share each sale recorded. Nothing is paid from here: payouts are made by hand.',
  };
}
