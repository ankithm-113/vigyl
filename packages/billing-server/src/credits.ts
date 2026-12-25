import { randomBytes } from 'node:crypto';
import type Stripe from 'stripe';
import type { DatabaseSync } from 'node:sqlite';
import type { CreditPack } from './business-config';
import type { Config } from './config';
import { deriveKey, hashKey } from './keys';
import { escapeHtml } from './pages';

// Pay-as-you-go credit packs (part 2 feature 109). A pack is a one-time Stripe
// Checkout for its own configured price. The signed webhook adds its credits
// to the buyer's credit account (one per email) and mails the account's key;
// the daemon spends credits only after its free monthly quota and before it
// would block. Credits never expire: there is no expiry date anywhere here,
// and adding one is the owner's decision (docs/CREDITS.md). A refund takes
// back what is still unused, never more, so a balance never goes below zero.

export interface CreditAccount {
  id: string;
  email: string;
  key_hash: string;
  used: number;
  created_at: string;
  updated_at: string;
}

const ACCOUNT_ID = new RegExp('^cr_[A-Za-z0-9_-]{16}$');
// The highest credit count one report may claim: far above any real use.
const MAX_REPORTED_USED = 1_000_000_000;

export function findCreditPack(config: Pick<Config, 'business'>, id: unknown): CreditPack | undefined {
  return typeof id === 'string' || typeof id === 'number'
    ? config.business.creditPacks.find(pack => pack.id === String(id)) : undefined;
}

/** The key of a credit account. The space keeps it apart from subscription ids. */
export function creditKey(secret: string, accountId: string): string {
  return deriveKey(secret, 'credits ' + accountId);
}

export function creditAccountByKeyHash(db: DatabaseSync, keyHash: string): CreditAccount | undefined {
  return db.prepare('SELECT * FROM credit_accounts WHERE key_hash = ?').get(keyHash) as CreditAccount | undefined;
}

/**
 * Credits bought, minus what refunds took back, minus what paid API calls
 * spent (part 3 feature 181). The daemon subtracts its own use.
 */
export function creditTotal(db: DatabaseSync, accountId: string): number {
  const row = db.prepare(`SELECT coalesce(sum(credits), 0) AS bought, coalesce(sum(applied), 0) AS taken
    FROM credit_purchases WHERE account_id = ?`).get(accountId) as { bought: number; taken: number };
  const calls = db.prepare(`SELECT coalesce(sum(credits), 0) AS spent FROM paid_calls
    WHERE account_id = ? AND status = 'charged'`).get(accountId) as { spent: number };
  return Math.max(0, row.bought - row.taken - calls.spent);
}

/**
 * A daemon's report of how many credits it has used. Only a higher count is
 * kept: a report can never give credits back.
 */
export function recordCreditsUsed(db: DatabaseSync, account: CreditAccount, reported: unknown, now: string): void {
  if (typeof reported !== 'number' || !Number.isSafeInteger(reported) || reported < 0 ||
      reported > MAX_REPORTED_USED || reported <= account.used) return;
  db.prepare('UPDATE credit_accounts SET used = max(used, ?), updated_at = ? WHERE id = ?').run(reported, now, account.id);
}

export function creditCheckoutParams(config: Config, pack: CreditPack, email: string): Stripe.Checkout.SessionCreateParams {
  return {
    mode: 'payment',
    customer_email: email,
    line_items: [{ price: pack.stripePrice, quantity: 1 }],
    success_url: config.publicUrl + '/activated?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: config.publicUrl + '/credits',
    // Read back by the webhook, which still checks the price that was paid.
    metadata: { kind: 'credits', pack: pack.id },
  };
}

type Reference = string | { id: string } | null | undefined;
const referenceId = (value: Reference) => (typeof value === 'string' ? value : value?.id) || undefined;

export type ListLineItems = (id: string, params: { limit: number }) =>
  Promise<{ data: { price?: { id: string } | null; quantity?: number | null }[] }>;

/**
 * The webhook's part for a completed credit Checkout Session: checks with
 * Stripe that the one line item is the pack's own price, then returns the
 * write to run inside the event's transaction. The write returns the account
 * id whose key should be mailed, or undefined when nothing was recorded.
 */
export async function creditPurchase(db: DatabaseSync, config: Config, session: Stripe.Checkout.Session,
    listLineItems: ListLineItems | undefined): Promise<((now: string) => string | undefined) | undefined> {
  const pack = findCreditPack(config, session.metadata?.pack);
  const email = (session.customer_details?.email ?? session.customer_email ?? '').toLowerCase();
  const amount = session.amount_total;
  const currency = session.currency;
  if (!pack || session.payment_status !== 'paid' || !email || email.length > 254 || !email.includes('@') ||
      typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0 ||
      typeof currency !== 'string' || !/^[a-z]{3}$/.test(currency)) {
    console.warn('Ignoring a credit checkout that is not a paid credit pack');
    return undefined;
  }
  if (!listLineItems) {
    console.warn('Ignoring a credit checkout: the Stripe line items cannot be read');
    return undefined;
  }
  // The price decides, as it does for plans: metadata alone never adds credits.
  const items = await listLineItems(session.id, { limit: 2 });
  if (items.data.length !== 1 || items.data[0]?.price?.id !== pack.stripePrice || (items.data[0]?.quantity ?? 1) !== 1) {
    console.warn('Ignoring a credit checkout whose price is not its pack price');
    return undefined;
  }
  const intent = referenceId(session.payment_intent as Reference) ?? null;
  return (now) => {
    if (db.prepare('SELECT 1 FROM credit_purchases WHERE session_id = ?').get(session.id)) return undefined;
    let account = db.prepare('SELECT * FROM credit_accounts WHERE email = ?').get(email) as CreditAccount | undefined;
    if (!account) {
      const id = 'cr_' + randomBytes(12).toString('base64url');
      db.prepare(`INSERT INTO credit_accounts (id, email, key_hash, used, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?)`).run(id, email, hashKey(creditKey(config.licenseKeySecret, id)), now, now);
      account = db.prepare('SELECT * FROM credit_accounts WHERE id = ?').get(id) as unknown as CreditAccount;
    }
    db.prepare(`INSERT INTO credit_purchases (session_id, account_id, pack, credits, amount, currency, payment_intent,
        purchased_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(session.id, account.id, pack.id, pack.credits, amount, currency, intent, now);
    return account.id;
  };
}

export interface Refund {
  credits: number;
  removed: number;
  applied: number;
}

/**
 * charge.refunded for a credit purchase. Stripe reports the total refunded so
 * far, so the share of the pack to take back is computed from it, and a
 * replayed or later partial refund takes only the difference. What is taken
 * is capped at the account's unused credits: credits already spent stay
 * spent, the balance never goes below zero, and the shortfall is logged.
 */
export function creditRefund(db: DatabaseSync, charge: Pick<Stripe.Charge, 'payment_intent' | 'amount' | 'amount_refunded'>):
    ((now: string) => Refund | undefined) | undefined {
  const intent = referenceId(charge.payment_intent as Reference);
  if (!intent) return undefined;
  return () => {
    const purchase = db.prepare('SELECT * FROM credit_purchases WHERE payment_intent = ?').get(intent) as
      { session_id: string; account_id: string; credits: number; amount: number; removed: number; applied: number } | undefined;
    if (!purchase) return undefined;
    const paid = charge.amount > 0 ? charge.amount : purchase.amount;
    const refunded = Math.max(0, Math.min(paid, charge.amount_refunded ?? 0));
    // A full refund takes the whole pack; a partial one its share, rounded down.
    const target = paid > 0 && refunded >= paid ? purchase.credits : paid > 0 ? Math.floor(purchase.credits * refunded / paid) : 0;
    const wanted = target - purchase.removed;
    if (wanted <= 0) return undefined;
    const account = db.prepare('SELECT used FROM credit_accounts WHERE id = ?').get(purchase.account_id) as { used: number };
    const unused = Math.max(0, creditTotal(db, purchase.account_id) - account.used);
    const taken = Math.min(wanted, unused);
    db.prepare('UPDATE credit_purchases SET removed = removed + ?, applied = applied + ? WHERE session_id = ?')
      .run(wanted, taken, purchase.session_id);
    if (taken < wanted) {
      // Counts only: no email, key or Stripe id in the log.
      console.warn('Credit refund: took back ' + taken + ' of ' + wanted + ' credits; the rest were already used');
    } else {
      console.log('Credit refund: took back ' + taken + ' credits');
    }
    return { credits: purchase.credits, removed: wanted, applied: taken };
  };
}

export function sendCreditEmail(config: Config, mailer: { sendMail(message: { from: string; to: string; subject: string;
    text: string }): Promise<unknown> }, account: CreditAccount, key: string, total: number): Promise<unknown> {
  return mailer.sendMail({
    from: config.mailFrom,
    // Always the account's own address, never one from a request.
    to: account.email,
    subject: 'Your Vigyl command credits',
    text: [
      'Thanks for buying Vigyl command credits. Credits bought with this email: ' + total + '.',
      '',
      'Your credits key (the same key for every pack bought with this email):',
      '  ' + key,
      '',
      'Activate it on your server:',
      '  vigyl license activate ' + key,
      '',
      'Credits are used only after the free monthly commands run out, one per command.',
      'They do not expire.',
      'Docs: https://vigyl.dev/docs',
      '',
      '- Ankith, Nulldesk',
    ].join(String.fromCharCode(10)),
  });
}

export function isCreditAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID.test(value);
}

/** GET /credits: one form per pack. Prices are shown on the Stripe page. */
export function creditsPage(config: Config, error?: string): string {
  const packs = config.business.creditPacks.map(pack => `<section>
  <h2>${escapeHtml(String(pack.credits))} command credits</h2>
  <form method="POST" action="/checkout/credits">
    <input type="hidden" name="pack" value="${escapeHtml(pack.id)}">
    <label>Email <input type="email" name="email" required maxlength="254"></label>
    <button type="submit">Buy</button>
  </form>
</section>`).join(String.fromCharCode(10));
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Command credits | Vigyl</title>
  <style>
    body { margin: 0; background: #000; color: #fff; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; line-height: 1.6; }
    main { max-width: 760px; margin: 0 auto; padding: 48px 20px; }
    section { border: 1px solid #555; border-radius: 8px; padding: 20px; margin: 16px 0; }
    input, button { font: inherit; padding: 8px; }
    button { border: 1px solid #fff; border-radius: 4px; background: #fff; color: #000; font-weight: bold; cursor: pointer; }
    [role="alert"] { border: 1px solid #fff; padding: 12px; }
  </style>
</head>
<body>
<main>
<h1>Vigyl / Command credits</h1>
${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}
<p>Pay as you go: a pack of commands for when the free monthly commands run out. One credit is one command.
Credits do not expire. The price is shown on the Stripe checkout page.</p>
${packs}
<p><a href="/pricing">Monthly plans</a></p>
</main>
</body>
</html>`;
}
