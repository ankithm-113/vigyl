import { readFileSync } from 'node:fs';

// The paid entries of plugins/registry.json, as this server needs them for
// plugin checkout and the payouts report (Month 16 feature 60). Free entries
// are skipped: they need nothing from billing. The registry is a file in the
// repo, reviewed like code; this server reads it once at start-up and never
// takes a price, price id or share from a request.

export interface PaidPlugin {
  name: string;
  priceCents: number;
  stripePrice: string;
  author: string;
  // The author's share of each sale in basis points (8000 = 80%), kept as an
  // integer so the payouts report does whole-cent arithmetic.
  shareBps: number;
}

export const DEFAULT_AUTHOR_SHARE = 0.8;
export const MAX_PRICE_CENTS = 1_000_000;

const NAME = new RegExp('^[a-z0-9][a-z0-9-]{0,39}$');
const PRICE_ID = new RegExp('^[A-Za-z0-9_]{1,200}$');
// A GitHub login: letters, digits and single dashes, at most 39 characters.
const AUTHOR = new RegExp('^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?$');

export function isPluginName(value: unknown): value is string {
  return typeof value === 'string' && NAME.test(value);
}

export function shareToBps(share: unknown): number | undefined {
  if (share === undefined) return Math.round(DEFAULT_AUTHOR_SHARE * 10_000);
  if (typeof share !== 'number' || !Number.isFinite(share) || share < 0 || share > 1) return undefined;
  return Math.round(share * 10_000);
}

/** Throws with a fixed message naming the entry; never echoes its values. */
export function parsePaidPlugins(raw: unknown): PaidPlugin[] {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { plugins?: unknown }).plugins)) {
    throw new Error('the registry has no plugins list');
  }
  const paid: PaidPlugin[] = [];
  const names = new Set<string>();
  (raw as { plugins: unknown[] }).plugins.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new Error('entry ' + index + ' is not an object');
    const value = entry as Record<string, unknown>;
    if (value.price_cents === undefined) {
      if (value.stripe_price !== undefined || value.author_payout_share !== undefined) {
        throw new Error('entry ' + index + ' has sale fields but no price_cents');
      }
      return;
    }
    const price = value.price_cents;
    if (!isPluginName(value.name)) throw new Error('entry ' + index + ' has an invalid name');
    if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 1 || price > MAX_PRICE_CENTS) {
      throw new Error('entry ' + index + ' has an invalid price_cents');
    }
    if (typeof value.stripe_price !== 'string' || !PRICE_ID.test(value.stripe_price)) {
      throw new Error('entry ' + index + ' needs a Stripe price id in stripe_price');
    }
    if (typeof value.author !== 'string' || !AUTHOR.test(value.author)) {
      throw new Error('entry ' + index + ' needs the author GitHub login in author');
    }
    const shareBps = shareToBps(value.author_payout_share);
    if (shareBps === undefined) throw new Error('entry ' + index + ' has an author_payout_share outside 0..1');
    if (names.has(value.name)) throw new Error('entry ' + index + ' repeats a plugin name');
    names.add(value.name);
    paid.push({ name: value.name, priceCents: price, stripePrice: value.stripe_price, author: value.author, shareBps });
  });
  return paid;
}

export function loadPaidPlugins(path: string): PaidPlugin[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('cannot read it as JSON');
  }
  return parsePaidPlugins(raw);
}
