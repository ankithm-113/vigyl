import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config';
import { creditKey, creditTotal } from './credits';
import { transaction } from './db';
import { ensureEconomyTables } from './economy-tables';
import type { AgentListing, PaidCapability, PaidProduct } from './economy-config';
import { currentHolder, type Holder } from './holders';
import { deriveKey, deriveOrgKey, hashKey, isLicenseKey } from './keys';
import { createRelayLimiter } from './relay';
import type { Dependencies } from './webhook';

// Part 3 features 180-183 on the billing server:
//
//   POST /usage/report                  a daemon's signed usage report (180)
//   GET  /v1/paid/prices                the pay-per-call price list (181)
//   POST /v1/paid/<product>             one paid read-only call, credits key as Bearer
//   GET  /v1/paid/usage                 that key's calls and credits spent
//   GET  /marketplace/agents[/<name>]   packaged-agent listings and reviews (182)
//   POST /marketplace/agents/<name>/reviews
//   POST /savings/claims                before/after bills the customer supplies (183)
//   GET  /savings/claims/<id>           the calculation, line by line
//   POST /savings/claims/<id>/confirm   the customer confirms the exact figure
//   POST /savings/claims/<id>/dispute
//   GET  /savings/invoices              admin: fees ready to invoice (by hand)
//
// Nothing here moves money. Paid calls spend credits already bought through
// Stripe Checkout (feature 109); savings-share invoices and marketplace
// payouts are records for a person to act on.

const MAX_BODY = 64 * 1024;
const PERIOD = new RegExp('^[0-9]{4}-(0[1-9]|1[0-2])$');
const WORKSPACE = new RegExp('^[0-9a-f]{16}$');
const HEX64 = new RegExp('^[0-9a-f]{64}$');
const CLAIM_ID = new RegExp('^sv_[A-Za-z0-9_-]{16}$');
const SERVICE = new RegExp('^[A-Za-z0-9][A-Za-z0-9 ._/()-]{0,79}$');
const CURRENCY = new RegExp('^[a-z]{3}$');
// Bills the customer gave us, or a cost export the customer approved. Never an estimate.
export const VERIFIED_BILL_SOURCES = ['customer_supplied', 'customer_approved_export'] as const;
export const MAX_BILL_LINES = 200;
export const MAX_LINE_CENTS = 10_000_000_000;
export const PAID_CALL_TIMEOUT_MS = 15_000;

// ---- 180: signed usage reports ----------------------------------------------

/** The same canonical JSON the daemon signs (audit-log.ts canonicalJson). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item)).join(',') + ']';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
}

/** The holder's key, derived again from the server secret: it is never stored. */
export function holderKey(config: Pick<Config, 'licenseKeySecret'>, holder: Holder): string {
  if (holder.kind === 'subscription') return deriveKey(config.licenseKeySecret, holder.license.subscription_id);
  if (holder.kind === 'org') return deriveOrgKey(config.licenseKeySecret, holder.org.id, holder.org.key_version);
  return creditKey(config.licenseKeySecret, holder.account.id);
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export type UsageIngest = { ok: true; ref: string; period: string } | { ok: false; status: number; error: string };

export function ingestUsageReport(db: DatabaseSync, config: Pick<Config, 'licenseKeySecret'>, body: unknown, now: Date): UsageIngest {
  const signed = body as { report?: Record<string, unknown>; signature?: Record<string, unknown> } | null;
  const report = signed?.report;
  const signature = signed?.signature;
  if (!report || typeof report !== 'object' || !signature || typeof signature !== 'object' || signature.alg !== 'HMAC-SHA256' ||
      typeof signature.key_sha256 !== 'string' || !HEX64.test(signature.key_sha256) || typeof signature.value !== 'string') {
    return { ok: false, status: 400, error: 'Send the signed report vigyl usage --export wrote' };
  }
  if (report.version !== 1 || typeof report.period !== 'string' || !PERIOD.test(report.period) ||
      typeof report.workspace !== 'string' || !WORKSPACE.test(report.workspace)) {
    return { ok: false, status: 400, error: 'Not a version 1 usage report' };
  }
  const holder = currentHolder(db, signature.key_sha256, now.getTime());
  if (!holder) return { ok: false, status: 403, error: 'Licence not valid' };
  const expected = createHmac('sha256', holderKey(config, holder)).update(canonicalJson(report)).digest('base64url');
  if (!sameText(expected, signature.value)) return { ok: false, status: 403, error: 'The signature does not match the report' };
  db.prepare(`INSERT INTO usage_reports (holder_ref, workspace, period, report, received_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (holder_ref, workspace, period) DO UPDATE SET report = excluded.report, received_at = excluded.received_at`)
    .run(holder.ref, report.workspace, report.period, canonicalJson(report), now.toISOString());
  return { ok: true, ref: holder.ref, period: report.period };
}

// ---- 181: pay-per-call --------------------------------------------------------

/** Runs one read-only capability on the operator's daemon. Tests pass a fake. */
export type PaidCallRunner = (capability: PaidCapability) => Promise<unknown>;

export function daemonRunner(daemonUrl: string, daemonKey: string): PaidCallRunner {
  return async capability => {
    const controller = new AbortController();
    // Not unref'd: the fetch below waits on it.
    const timer = setTimeout(() => controller.abort(), PAID_CALL_TIMEOUT_MS);
    try {
      // GET only: the daemon's /v1/paid/* routes are read-only and a paid:read key reaches nothing else.
      const response = await fetch(daemonUrl + '/v1/paid/' + capability, {
        method: 'GET', headers: { Authorization: 'Bearer ' + daemonKey }, signal: controller.signal,
      });
      if (response.status !== 200) throw new Error('capability answered ' + response.status);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  };
}

export function availableCredits(db: DatabaseSync, accountId: string): number {
  const account = db.prepare('SELECT used FROM credit_accounts WHERE id = ?').get(accountId) as { used: number } | undefined;
  return Math.max(0, creditTotal(db, accountId) - (account?.used ?? 0));
}

export type Charge = { ok: true; id: string; balance: number } | { ok: false; balance: number };

/** Checks and spends in one transaction, so two calls cannot both spend the last credits. */
export function chargeCall(db: DatabaseSync, accountId: string, product: PaidProduct, now: Date): Charge {
  return transaction(db, () => {
    const balance = availableCredits(db, accountId);
    if (balance < product.credits) return { ok: false, balance };
    const id = 'pc_' + randomBytes(12).toString('base64url');
    db.prepare(`INSERT INTO paid_calls (id, account_id, product, credits, status, called_at) VALUES (?, ?, ?, ?, 'charged', ?)`)
      .run(id, accountId, product.id, product.credits, now.toISOString());
    return { ok: true, id, balance: balance - product.credits };
  });
}

export function refundCall(db: DatabaseSync, id: string): void {
  db.prepare(`UPDATE paid_calls SET status = 'refunded' WHERE id = ? AND status = 'charged'`).run(id);
}

export function callUsage(db: DatabaseSync, accountId: string) {
  const products = db.prepare(`SELECT product, count(*) AS calls, sum(credits) AS credits FROM paid_calls
    WHERE account_id = ? AND status = 'charged' GROUP BY product ORDER BY product`).all(accountId) as { product: string; calls: number; credits: number }[];
  const refunded = (db.prepare(`SELECT count(*) AS n FROM paid_calls WHERE account_id = ? AND status = 'refunded'`).get(accountId) as { n: number }).n;
  return { products: products.map(row => ({ ...row })), refunded_calls: refunded, balance: availableCredits(db, accountId) };
}

// ---- 182: agent listings and reviews -----------------------------------------

export function listingsFor(config: Config): AgentListing[] {
  // A paid listing is sold as its paid plugin, so the declared split must be the one payouts use.
  return config.economy?.agentListings.filter(listing => {
    if (listing.plugin === undefined) return listing.priceCents === 0;
    const plugin = config.paidPlugins.find(entry => entry.name === listing.plugin);
    const ok = plugin !== undefined && plugin.shareBps === listing.authorShareBps && plugin.priceCents === listing.priceCents;
    if (!ok) console.warn('Agent listing ' + listing.name + ' does not match its paid plugin; it is not listed');
    return ok;
  }) ?? [];
}

function listingView(db: DatabaseSync, listing: AgentListing, withReviews: boolean): object {
  const stats = db.prepare('SELECT count(*) AS n, avg(rating) AS avg FROM agent_reviews WHERE listing = ?').get(listing.name) as { n: number; avg: number | null };
  return {
    name: listing.name, version: listing.version, title: listing.title, description: listing.description, author: listing.author,
    category: listing.category, digest: listing.digest, price_cents: listing.priceCents,
    revenue_split: { author_bps: listing.authorShareBps, vigyl_bps: 10000 - listing.authorShareBps, payouts: 'recorded here, paid by hand' },
    reviewed: true,
    rating: { count: stats.n, average: stats.avg === null ? null : Math.round(stats.avg * 10) / 10 },
    ...(withReviews ? { reviews: (db.prepare('SELECT rating, text, updated_at FROM agent_reviews WHERE listing = ? ORDER BY updated_at DESC LIMIT 50')
      .all(listing.name) as object[]).map(row => ({ ...row })) } : {}),
  };
}

function hasControl(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if ((code < 32 && code !== 10) || code === 127) return true;
  }
  return false;
}

// ---- 183: savings share ---------------------------------------------------------

export interface BillLine {
  service: string;
  amount_cents: number;
}

export interface SavingsLine {
  service: string;
  before_cents: number;
  after_cents: number;
  saved_cents: number;
}

/** Parses one bill. A line marked estimated, or a source that is not a verified one, is refused. */
export function parseBill(raw: unknown): { ok: true; lines: BillLine[] } | { ok: false; error: string } {
  const bill = raw as { lines?: unknown } | null;
  if (!bill || typeof bill !== 'object' || !Array.isArray(bill.lines) || bill.lines.length === 0 || bill.lines.length > MAX_BILL_LINES) {
    return { ok: false, error: 'Each bill is { lines: [{ service, amount_cents }] } with 1 to ' + MAX_BILL_LINES + ' lines' };
  }
  const lines: BillLine[] = [];
  for (const entry of bill.lines as Record<string, unknown>[]) {
    if (!entry || typeof entry !== 'object') return { ok: false, error: 'A bill line is not an object' };
    if (entry.estimated !== undefined && entry.estimated !== false) return { ok: false, error: 'Estimated amounts are never used: send the billed amounts' };
    const service = entry.service;
    const amount = entry.amount_cents;
    if (typeof service !== 'string' || !SERVICE.test(service) || typeof amount !== 'number' || !Number.isSafeInteger(amount) ||
        amount < 0 || amount > MAX_LINE_CENTS) {
      return { ok: false, error: 'Each line needs a service name and a whole amount_cents' };
    }
    if (lines.some(line => line.service === service)) return { ok: false, error: 'A service appears twice in one bill: ' + service };
    lines.push({ service, amount_cents: amount });
  }
  return { ok: true, lines };
}

/** Line by line: every service in either bill, before minus after. */
export function savingsLines(before: BillLine[], after: BillLine[]): { lines: SavingsLine[]; saved: number } {
  const services = [...new Set([...before.map(line => line.service), ...after.map(line => line.service)])].sort();
  const lines = services.map(service => {
    const b = before.find(line => line.service === service)?.amount_cents ?? 0;
    const a = after.find(line => line.service === service)?.amount_cents ?? 0;
    return { service, before_cents: b, after_cents: a, saved_cents: b - a };
  });
  return { lines, saved: lines.reduce((sum, line) => sum + line.saved_cents, 0) };
}

/** The fee: a share of positive verified savings, rounded down to a whole cent. */
export function savingsFee(saved: number, shareBps: number): number {
  return saved > 0 ? Math.floor((saved * shareBps) / 10000) : 0;
}

interface ClaimRow {
  id: string; holder_ref: string; period: string; currency: string; source: string; lines: string; saved_cents: number;
  share_bps: number; fee_cents: number; status: string; created_at: string; decided_at: string | null;
}

function claimView(row: ClaimRow): object {
  return {
    id: row.id, period: row.period, currency: row.currency, source: row.source, status: row.status,
    lines: JSON.parse(row.lines) as SavingsLine[],
    saved_cents: row.saved_cents, share_bps: row.share_bps, fee_cents: row.fee_cents,
    calculation: 'saved = sum over lines of (before - after); fee = floor(max(saved, 0) x ' + row.share_bps + ' / 10000)',
    created_at: row.created_at, decided_at: row.decided_at,
    next: row.status === 'awaiting_confirmation'
      ? 'Check every line. To accept, POST /savings/claims/' + row.id + '/confirm with { key, figure_cents: ' + row.saved_cents + ' }; to refuse, POST .../dispute. Nothing is invoiced before you confirm.'
      : undefined,
  };
}

// ---- the handler -------------------------------------------------------------

export interface EconomyHooks {
  /** Feature 181: runs the read-only capability. Default: the operator's daemon over HTTP. */
  paidCallRunner?: PaidCallRunner;
}

function bearer(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  const value = header.slice(7).trim();
  return isLicenseKey(value) ? value : undefined;
}

export function createEconomyHandler(deps: Dependencies & EconomyHooks, readBody: (request: IncomingMessage, limit: number) => Promise<Buffer>) {
  const { config, db, clock } = deps;
  ensureEconomyTables(db);
  const paid = config.economy?.paidCalls;
  const runner = deps.paidCallRunner ?? (paid ? daemonRunner(paid.daemonUrl, paid.daemonKey) : undefined);
  const listings = listingsFor(config);
  const shareBps = config.economy?.savingsShareBps;
  const limiter = createRelayLimiter();

  function send(response: ServerResponse, status: number, body: object, headers: Record<string, string | number> = {}): void {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    response.end(JSON.stringify(body));
  }

  async function jsonBody(request: IncomingMessage, limit = 4096): Promise<Record<string, unknown> | undefined> {
    const raw = await readBody(request, limit);
    if (raw.length === 0) return {};
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
    } catch {
      return undefined;
    }
  }

  function limited(response: ServerResponse, key: string): boolean {
    const wait = limiter.take(hashKey(key), clock().getTime());
    if (wait === undefined) return false;
    send(response, 429, { error: 'Too many requests' }, { 'Retry-After': wait });
    return true;
  }

  return async function handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? '/', 'http://x').pathname;
    } catch {
      return false;
    }
    const method = request.method ?? '';

    // 180: a signed usage report. The daemon never sends it; the operator does.
    if (pathname === '/usage/report' && method === 'POST') {
      const body = await jsonBody(request, MAX_BODY);
      const result = ingestUsageReport(db, config, body, clock());
      if (!result.ok) send(response, result.status, { error: result.error });
      else send(response, 200, { ok: true, period: result.period });
      return true;
    }

    // 181: pay-per-call.
    if (paid && runner && pathname.startsWith('/v1/paid/')) {
      const name = pathname.slice('/v1/paid/'.length);
      if (name === 'prices' && method === 'GET') {
        send(response, 200, { products: paid.products.map(product => ({ id: product.id, credits: product.credits, read_only: true })),
          note: 'One credit is one feature 109 command credit. Buy credits at /credits. Paid calls only read.' });
        return true;
      }
      const key = bearer(request);
      if (name === 'usage' && method === 'GET') {
        const holder = key ? currentHolder(db, hashKey(key), clock().getTime()) : undefined;
        if (!key || holder?.kind !== 'credits') {
          send(response, 401, { error: 'Send a credits key as Authorization: Bearer' }, { 'WWW-Authenticate': 'Bearer' });
          return true;
        }
        send(response, 200, callUsage(db, holder.account.id));
        return true;
      }
      const product = paid.products.find(entry => entry.id === name);
      if (!product) {
        send(response, 404, { error: 'No such paid product' });
        return true;
      }
      if (method !== 'POST') {
        send(response, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        return true;
      }
      const body = await jsonBody(request);
      // Read-only and parameterless: nothing in a request can turn a read into a write.
      if (body === undefined || Object.keys(body).length > 0) {
        send(response, 400, { error: 'Paid calls are read-only and take no parameters' });
        return true;
      }
      if (!key) {
        send(response, 401, { error: 'Send a credits key as Authorization: Bearer' }, { 'WWW-Authenticate': 'Bearer' });
        return true;
      }
      if (limited(response, key)) return true;
      const holder = currentHolder(db, hashKey(key), clock().getTime());
      if (holder?.kind !== 'credits') {
        send(response, 401, { error: 'Send a credits key as Authorization: Bearer' }, { 'WWW-Authenticate': 'Bearer' });
        return true;
      }
      const charge = chargeCall(db, holder.account.id, product, clock());
      if (!charge.ok) {
        send(response, 402, { error: 'Not enough credits', price: product.credits, balance: charge.balance, buy: '/credits' });
        return true;
      }
      try {
        const result = await runner(product.capability);
        send(response, 200, { product: product.id, credits_charged: product.credits, balance: charge.balance, result });
      } catch {
        // The capability did not answer: the credits come back.
        refundCall(db, charge.id);
        send(response, 502, { error: 'The capability did not answer; no credits were spent', balance: availableCredits(db, holder.account.id) });
      }
      return true;
    }

    // 182: listings and reviews.
    if (pathname === '/marketplace/agents' && method === 'GET') {
      send(response, 200, { agents: listings.map(listing => listingView(db, listing, false)) });
      return true;
    }
    if (pathname.startsWith('/marketplace/agents/')) {
      const rest = pathname.slice('/marketplace/agents/'.length).split('/');
      const listing = listings.find(entry => entry.name === rest[0]);
      if (!listing) {
        send(response, 404, { error: 'No such agent' });
        return true;
      }
      if (rest.length === 1 && method === 'GET') {
        send(response, 200, listingView(db, listing, true));
        return true;
      }
      if (rest.length === 2 && rest[1] === 'reviews' && method === 'POST') {
        const body = await jsonBody(request);
        const key = body?.key;
        const rating = body?.rating;
        const text = typeof body?.text === 'string' ? body.text.trim() : '';
        if (!isLicenseKey(key) || typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5 ||
            text.length > 1000 || hasControl(text)) {
          send(response, 400, { error: 'Send JSON: { key, rating: 1-5, text (up to 1000 characters) }' });
          return true;
        }
        if (limited(response, key)) return true;
        const holder = currentHolder(db, hashKey(key), clock().getTime());
        if (!holder || holder.kind === 'credits') {
          send(response, 403, { error: 'Licence not valid' });
          return true;
        }
        db.prepare(`INSERT INTO agent_reviews (listing, holder_ref, rating, text, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (listing, holder_ref) DO UPDATE SET rating = excluded.rating, text = excluded.text, updated_at = excluded.updated_at`)
          .run(listing.name, holder.ref, rating, text, clock().toISOString());
        send(response, 200, { ok: true });
        return true;
      }
      send(response, 404, { error: 'Not found' });
      return true;
    }

    // 183: savings share, only when SAVINGS_SHARE_BPS is set.
    if (shareBps !== undefined && pathname === '/savings/invoices' && method === 'GET') {
      const header = request.headers.authorization;
      const admin = config.adminKey;
      const given = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!admin || !sameText(createHash('sha256').update(given).digest('hex'), createHash('sha256').update(admin).digest('hex'))) {
        send(response, 401, { error: 'Admin key required' }, { 'WWW-Authenticate': 'Bearer' });
        return true;
      }
      send(response, 200, {
        invoices: (db.prepare('SELECT * FROM savings_invoices ORDER BY created_at').all() as object[]).map(row => ({ ...row })),
        note: 'Each fee was confirmed by the customer from verified bills. Invoices are sent by hand; nothing is charged from here.',
      });
      return true;
    }
    if (shareBps !== undefined && pathname.startsWith('/savings/claims')) {
      if (pathname === '/savings/claims' && method === 'POST') {
        const body = await jsonBody(request, MAX_BODY);
        const key = body?.key;
        if (!body || !isLicenseKey(key)) {
          send(response, 400, { error: 'Send JSON: { key, accept_share_bps, period, currency, source, before, after }' });
          return true;
        }
        if (limited(response, key)) return true;
        const holder = currentHolder(db, hashKey(key), clock().getTime());
        if (!holder || holder.kind === 'credits') {
          send(response, 403, { error: 'Licence not valid' });
          return true;
        }
        // The plan is optional: the customer names the share they accept, and it must be the one offered.
        if (body.accept_share_bps !== shareBps) {
          send(response, 400, { error: 'The savings-share plan takes ' + shareBps + ' basis points of verified savings; send accept_share_bps: ' + shareBps + ' to accept it' });
          return true;
        }
        const source = body.source;
        if (typeof source !== 'string' || !(VERIFIED_BILL_SOURCES as readonly string[]).includes(source)) {
          send(response, 400, { error: 'Savings come only from bills: source is ' + VERIFIED_BILL_SOURCES.join(' or ') + '. Estimates and forecasts are never used.' });
          return true;
        }
        if (typeof body.period !== 'string' || !PERIOD.test(body.period) || typeof body.currency !== 'string' || !CURRENCY.test(body.currency)) {
          send(response, 400, { error: 'period is YYYY-MM and currency a code such as usd' });
          return true;
        }
        const before = parseBill(body.before);
        const after = parseBill(body.after);
        if (!before.ok || !after.ok) {
          send(response, 400, { error: !before.ok ? 'before: ' + before.error : !after.ok ? 'after: ' + after.error : '' });
          return true;
        }
        if (db.prepare(`SELECT 1 FROM savings_claims WHERE holder_ref = ? AND period = ? AND status = 'confirmed'`).get(holder.ref, body.period)) {
          send(response, 409, { error: 'Savings for this period are already confirmed' });
          return true;
        }
        const { lines, saved } = savingsLines(before.lines, after.lines);
        const id = 'sv_' + randomBytes(12).toString('base64url');
        const at = clock().toISOString();
        transaction(db, () => {
          db.prepare(`DELETE FROM savings_claims WHERE holder_ref = ? AND period = ? AND status != 'confirmed'`).run(holder.ref, body.period as string);
          db.prepare(`INSERT INTO savings_claims (id, holder_ref, period, currency, source, lines, saved_cents, share_bps, fee_cents, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_confirmation', ?)`)
            .run(id, holder.ref, body.period as string, body.currency as string, source, JSON.stringify(lines), saved, shareBps, savingsFee(saved, shareBps), at);
        });
        send(response, 200, claimView(db.prepare('SELECT * FROM savings_claims WHERE id = ?').get(id) as unknown as ClaimRow));
        return true;
      }
      const parts = pathname.slice('/savings/claims/'.length).split('/');
      const id = parts[0] ?? '';
      if (!CLAIM_ID.test(id)) {
        send(response, 404, { error: 'No such claim' });
        return true;
      }
      // The claim belongs to the licence that made it; any other key sees nothing.
      const own = (key: unknown): ClaimRow | undefined => {
        if (!isLicenseKey(key)) return undefined;
        const holder = currentHolder(db, hashKey(key), clock().getTime());
        if (!holder) return undefined;
        return db.prepare('SELECT * FROM savings_claims WHERE id = ? AND holder_ref = ?').get(id, holder.ref) as ClaimRow | undefined;
      };
      if (parts.length === 1 && method === 'GET') {
        const row = own(bearer(request));
        if (!row) send(response, 404, { error: 'No such claim' });
        else send(response, 200, claimView(row));
        return true;
      }
      if (parts.length === 2 && method === 'POST' && (parts[1] === 'confirm' || parts[1] === 'dispute')) {
        const body = await jsonBody(request);
        const row = own(body?.key);
        if (!row) {
          send(response, 404, { error: 'No such claim' });
          return true;
        }
        if (row.status !== 'awaiting_confirmation') {
          send(response, 409, { error: 'This claim is already ' + row.status });
          return true;
        }
        const at = clock().toISOString();
        if (parts[1] === 'dispute') {
          db.prepare(`UPDATE savings_claims SET status = 'disputed', decided_at = ? WHERE id = ?`).run(at, id);
          send(response, 200, { id, status: 'disputed', invoice: null });
          return true;
        }
        // The customer confirms the exact figure they were shown, not just "yes".
        if (body?.figure_cents !== row.saved_cents) {
          send(response, 400, { error: 'figure_cents must be the saved figure shown on the claim (' + row.saved_cents + '). Nothing was confirmed.' });
          return true;
        }
        transaction(db, () => {
          db.prepare(`UPDATE savings_claims SET status = 'confirmed', decided_at = ? WHERE id = ? AND status = 'awaiting_confirmation'`).run(at, id);
          if (row.fee_cents > 0) {
            db.prepare(`INSERT OR IGNORE INTO savings_invoices (claim_id, holder_ref, fee_cents, currency, status, created_at) VALUES (?, ?, ?, ?, 'ready', ?)`)
              .run(id, row.holder_ref, row.fee_cents, row.currency, at);
          }
        });
        send(response, 200, { id, status: 'confirmed', invoice: row.fee_cents > 0 ? { fee_cents: row.fee_cents, currency: row.currency, status: 'ready' } : null });
        return true;
      }
      send(response, 404, { error: 'Not found' });
      return true;
    }
    return false;
  };
}
