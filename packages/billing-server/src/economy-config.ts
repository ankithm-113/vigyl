import { readFileSync } from 'node:fs';

// Part 3 features 181-183: pay-per-call products, packaged-agent listings and
// the savings-share plan. Each is off unless its own variables are set, and a
// bad value turns only that feature off, with a warning that never echoes the
// value (the same rule as business-config.ts).

// The daemon capabilities a paid call may use. Read-only, every one: a paid
// call can never run a write. A product naming anything else is refused at
// load, so a write cannot be sold by a configuration mistake.
export const READ_ONLY_CAPABILITIES = ['status', 'metrics'] as const;
export type PaidCapability = (typeof READ_ONLY_CAPABILITIES)[number];

export interface PaidProduct {
  // How callers name it: POST /v1/paid/<id>.
  id: string;
  // Credits charged per successful call (feature 109 credits).
  credits: number;
  capability: PaidCapability;
}

export interface PaidCallsConfig {
  products: PaidProduct[];
  // The operator's daemon public API (its /v1/paid/* routes), and a key with
  // only the paid:read scope, from the environment.
  daemonUrl: string;
  daemonKey: string;
}

export interface AgentListing {
  name: string;
  version: string;
  title: string;
  description: string;
  author: string;
  category: string;
  // The reviewed package digest (agent-packages.ts packageDigest).
  digest: string;
  priceCents: number;
  // The declared split, in basis points of each sale (7000 = 70% to the author).
  authorShareBps: number;
  // A paid listing is sold as this paid plugin, whose share must match.
  plugin?: string;
}

export interface EconomyConfig {
  paidCalls?: PaidCallsConfig;
  agentListings: AgentListing[];
  // The savings-share plan exists only when this is set: the fee's share of
  // verified savings, in basis points.
  savingsShareBps?: number;
}

export const MAX_CALL_CREDITS = 10_000;
export const MAX_LISTINGS = 500;
export const MAX_SAVINGS_SHARE_BPS = 5000;
const PRODUCT_ID = new RegExp('^[a-z][a-z0-9_]{0,39}$');
const NAME = new RegExp('^[a-z0-9-]{1,40}$');
const SEMVER = new RegExp('^[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}$');
const DIGEST = new RegExp('^[0-9a-f]{64}$');
const DAEMON_KEY = new RegExp('^vgk_[A-Za-z0-9_-]{43}$');

function isDaemonUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  } catch {
    return false;
  }
}

function loadPaidCalls(env: NodeJS.ProcessEnv): PaidCallsConfig | undefined {
  const raw = env.PAID_CALL_PRODUCTS?.trim();
  if (!raw) return undefined;
  const products: PaidProduct[] = [];
  for (const part of raw.split(',')) {
    const [id, credits, capability, ...rest] = part.trim().split(':');
    const count = Number(credits);
    if (rest.length || !id || !PRODUCT_ID.test(id) || !Number.isSafeInteger(count) || count < 1 || count > MAX_CALL_CREDITS) {
      console.warn('PAID_CALL_PRODUCTS has an invalid entry; pay-per-call is off');
      return undefined;
    }
    if (!(READ_ONLY_CAPABILITIES as readonly string[]).includes(capability ?? '')) {
      console.warn('PAID_CALL_PRODUCTS names a capability that is not read-only; pay-per-call is off. Only ' +
        READ_ONLY_CAPABILITIES.join(', ') + ' may be sold.');
      return undefined;
    }
    if (products.some(product => product.id === id)) {
      console.warn('PAID_CALL_PRODUCTS repeats a product; pay-per-call is off');
      return undefined;
    }
    products.push({ id, credits: count, capability: capability as PaidCapability });
  }
  const daemonUrl = env.PAID_CALL_DAEMON_URL?.trim() ?? '';
  const daemonKey = env.PAID_CALL_DAEMON_KEY?.trim() ?? '';
  if (!isDaemonUrl(daemonUrl) || !DAEMON_KEY.test(daemonKey)) {
    console.warn('Pay-per-call needs PAID_CALL_DAEMON_URL (https) and PAID_CALL_DAEMON_KEY (a paid:read API key); it is off');
    return undefined;
  }
  return { products, daemonUrl: daemonUrl.replace(new RegExp('/+$'), ''), daemonKey };
}

function loadListings(env: NodeJS.ProcessEnv): AgentListing[] {
  const file = env.AGENT_LISTINGS_PATH?.trim();
  if (!file) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const list = (parsed as { listings?: unknown }).listings;
    if (!Array.isArray(list) || list.length > MAX_LISTINGS) throw new Error();
    const out: AgentListing[] = [];
    for (const entry of list as Record<string, unknown>[]) {
      const { name, version, title, description, author, category, digest, price_cents, author_share_bps, plugin } = entry;
      if (typeof name !== 'string' || !NAME.test(name) || typeof version !== 'string' || !SEMVER.test(version) ||
          typeof title !== 'string' || !title || title.length > 80 || typeof description !== 'string' || !description || description.length > 500 ||
          typeof author !== 'string' || !author || author.length > 80 || typeof category !== 'string' || !NAME.test(category) ||
          typeof digest !== 'string' || !DIGEST.test(digest) ||
          typeof price_cents !== 'number' || !Number.isSafeInteger(price_cents) || price_cents < 0 || price_cents > 1_000_000 ||
          typeof author_share_bps !== 'number' || !Number.isSafeInteger(author_share_bps) || author_share_bps < 0 || author_share_bps > 10000 ||
          (plugin !== undefined && (typeof plugin !== 'string' || !NAME.test(plugin))) ||
          (price_cents > 0 && plugin === undefined) || out.some(listing => listing.name === name)) {
        throw new Error();
      }
      out.push({ name, version, title, description, author, category, digest, priceCents: price_cents, authorShareBps: author_share_bps,
        ...(plugin === undefined ? {} : { plugin: plugin as string }) });
    }
    return out;
  } catch {
    console.warn('AGENT_LISTINGS_PATH is not a valid listings file; the agent marketplace is empty');
    return [];
  }
}

function loadSavingsShare(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.SAVINGS_SHARE_BPS?.trim();
  if (!raw) return undefined;
  const bps = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(bps) || bps < 1 || bps > MAX_SAVINGS_SHARE_BPS) {
    console.warn('SAVINGS_SHARE_BPS must be 1 to ' + MAX_SAVINGS_SHARE_BPS + '; the savings-share plan is off');
    return undefined;
  }
  return bps;
}

export function loadEconomyConfig(env: NodeJS.ProcessEnv): EconomyConfig {
  const paidCalls = loadPaidCalls(env);
  const savingsShareBps = loadSavingsShare(env);
  return {
    ...(paidCalls ? { paidCalls } : {}),
    agentListings: loadListings(env),
    ...(savingsShareBps === undefined ? {} : { savingsShareBps }),
  };
}
