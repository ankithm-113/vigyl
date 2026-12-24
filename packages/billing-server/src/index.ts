import { createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import Stripe from 'stripe';
import nodemailer from 'nodemailer';
import { annualPrice, loadConfig, monthlyPrice, type Billing, type PaidPlan } from './config';
import { byHash, openDatabase } from './db';
import { hashKey, isLicenseKey } from './keys';
import { createAdminHandler } from './admin';
import { createWebhookHandler, isEmail, isPlan, type Dependencies } from './webhook';
import { activatedPage, checkoutFailurePage, createPriceCache, html, pricingPage } from './pages';
import { createPortalHandler, type PortalHooks } from './portal';
import { checkReferralCoupon, checkoutReferral, isReferralCode } from './referrals';
import { createRelayLimiter, isClientKey, isServerId, issueServerCredential, roomFor } from './relay';

const SIGNATURE_ERROR = { error: 'Invalid webhook signature' };
// GET /r/<code> does no database or Stripe work, but it is public, so it gets
// one rolling window for all clients like the admin route: behind the host's
// proxy every request shares an address anyway.
export const REFERRAL_REDIRECT_LIMIT = 120;
const REFERRAL_REDIRECT_WINDOW_MS = 60_000;

class BodyTooLarge extends Error {}

function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        reject(new BodyTooLarge());
      } else {
        chunks.push(chunk);
      }
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
    request.on('aborted', () => reject(new Error('Request aborted')));
  });
}

function json(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function parseObject(raw: Buffer): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Invalid JSON is handled like an invalid request shape.
  }
  return {};
}

// Absent means monthly: the mobile app sends no billing field, and its
// requests must behave exactly as before annual plans existed.
function billingOf(value: unknown): Billing | undefined {
  if (value === undefined) return 'monthly';
  return value === 'monthly' || value === 'annual' ? value : undefined;
}

export function createServer(deps: Dependencies & PortalHooks) {
  const handleWebhook = createWebhookHandler(deps);
  const { config, db, stripe, clock } = deps;
  const prices = createPriceCache(deps);
  const handleAdmin = createAdminHandler(deps, json);
  // Undefined without both GitHub settings: its paths then reach the 404 below.
  const handlePortal = createPortalHandler(deps, async request => {
    const raw = await readBody(request, 4096);
    const type = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    return new URLSearchParams(type === 'application/x-www-form-urlencoded' ? raw.toString('utf8') : '');
  });

  async function checkoutSession(plan: PaidPlan, email: string, price: string, billing: Billing,
      referral?: string): Promise<string> {
    const coupon = referral ? config.stripeReferralCoupon : undefined;
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer_email: email,
      line_items: [{ price, quantity: 1 }],
      success_url: config.publicUrl + '/activated?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: config.publicUrl + '/pricing' + (coupon ? '?ref=' + referral : ''),
      // Monthly sessions keep today's metadata exactly. The webhook decides the
      // plan from the price id; this is a readable label in the dashboard only.
      // referral_code is read back by the webhook to attach the referral.
      metadata: { plan, ...(billing === 'annual' ? { billing } : {}), ...(coupon ? { referral_code: referral! } : {}) },
      // A Checkout Session takes at most one discount, and Stripe refuses
      // `discounts` together with `allow_promotion_codes`. A referral checkout
      // therefore carries the referral coupon and no promotion-code field;
      // every other checkout keeps the field, without which the waitlist code
      // (WAITLIST40) could never be entered (found writing the Week 4
      // campaign). Stripe does the discount maths either way.
      ...(coupon ? { discounts: [{ coupon }] } : { allow_promotion_codes: true }),
    });
    if (!session.url) throw new Error();
    return session.url;
  }

  // Only the website's licence check is cross-origin, and only for listed
  // origins: never '*', never credentials, never an echo of an unlisted origin.
  function allowCors(request: IncomingMessage, response: ServerResponse): void {
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || !config.webOrigins.includes(origin)) return;
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'POST');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    response.setHeader('Access-Control-Max-Age', '600');
  }

  // Referral links work only while the referral coupon is configured; the
  // ref field is otherwise ignored everywhere. Pages keep only a well-formed
  // code and never say whether it exists.
  const referrals = !!config.stripeReferralCoupon;
  const refField = (value: unknown) => referrals && isReferralCode(value) ? value : undefined;
  let redirects: number[] = [];
  const relayLimiter = createRelayLimiter();

  return httpServer(async (request, response) => {
    try {
      const path = request.url;
      if (path === '/license/validate' && (request.method === 'POST' || request.method === 'OPTIONS')) {
        allowCors(request, response);
        if (request.method === 'OPTIONS') {
          response.writeHead(204);
          response.end();
          return;
        }
      }
      if (request.method === 'GET' && path === '/health') {
        json(response, 200, { ok: true });
        return;
      }
      if (handlePortal && await handlePortal(request, response)) return;
      if (request.method === 'GET') {
        if (handleAdmin && path?.split('?', 1)[0] === '/admin/metrics') {
          handleAdmin(request, response);
          return;
        }
        let pathname: string | undefined;
        try {
          pathname = new URL(path ?? '', 'http://x').pathname;
        } catch {
          // Malformed URLs fall through to the usual 404 response.
        }
        if (pathname === '/') {
          response.writeHead(302, { Location: '/pricing' });
          response.end();
          return;
        }
        if (pathname === '/pricing') {
          const ref = refField(new URL(path ?? '', 'http://x').searchParams.get('ref'));
          html(response, 200, pricingPage(await prices.get(), undefined, ref), 'public, max-age=300');
          return;
        }
        // GET /r/<code>: format only, then always our own fixed path. No
        // database read or write, no cookie and no outside redirect target.
        if (referrals && pathname?.startsWith('/r/')) {
          const code = pathname.slice(3);
          if (!isReferralCode(code)) {
            json(response, 404, { error: 'Not found' });
            return;
          }
          const time = clock().getTime();
          redirects = redirects.filter(at => at > time - REFERRAL_REDIRECT_WINDOW_MS);
          if (redirects.length >= REFERRAL_REDIRECT_LIMIT) {
            response.setHeader('Retry-After', Math.ceil((redirects[0]! + REFERRAL_REDIRECT_WINDOW_MS - time) / 1000));
            json(response, 429, { error: 'Too many requests' });
            return;
          }
          redirects.push(time);
          response.writeHead(303, { Location: '/pricing?ref=' + code, 'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer' });
          response.end();
          return;
        }
        if (pathname === '/activated') {
          html(response, 200, activatedPage());
          return;
        }
      }
      // POST /relay/credential (Month 10): a daemon's licence key in the body,
      // checked exactly as /license/validate checks it, for a short-lived relay
      // server credential. Absent entirely (404) without RELAY_SIGNING_KEY.
      if (path === '/relay/credential' && request.method === 'POST' && config.relaySigningKey) {
        const body = parseObject(await readBody(request, 4096));
        if (!isLicenseKey(body.key) || !isServerId(body.serverId) || !isClientKey(body.clientKey)) {
          json(response, 400, { error: 'Send JSON: { key, serverId, clientKey }' });
          return;
        }
        const keyHash = hashKey(body.key);
        const wait = relayLimiter.take(keyHash, clock().getTime());
        if (wait !== undefined) {
          response.setHeader('Retry-After', wait);
          json(response, 429, { error: 'Too many requests' });
          return;
        }
        const license = byHash(db, keyHash);
        if (!license || !license.active || !(Date.parse(license.valid_until) > clock().getTime())) {
          json(response, 403, { error: 'Licence not valid for the relay' });
          return;
        }
        const room = roomFor(config.relaySigningKey, license, body.serverId);
        json(response, 200, issueServerCredential(config.relaySigningKey, room, body.clientKey, clock().getTime()));
        return;
      }
      if (request.method !== 'POST' || !['/webhooks/stripe', '/license/validate', '/checkout'].includes(path ?? '')) {
        json(response, 404, { error: 'Not found' });
        return;
      }
      const raw = await readBody(request, path === '/webhooks/stripe' ? 1024 * 1024 : 4096);
      if (path === '/webhooks/stripe') {
        const signature = request.headers['stripe-signature'];
        let event: Stripe.Event;
        try {
          if (typeof signature !== 'string' || !signature) throw new Error();
          // Verify the original bytes, not JSON reserialized after parsing.
          event = stripe.webhooks.constructEvent(raw, signature, config.stripeWebhookSecret);
        } catch {
          json(response, 400, SIGNATURE_ERROR);
          return;
        }
        json(response, 200, await handleWebhook(event));
        return;
      }

      const form = path === '/checkout' &&
        request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded';
      const body = form
        ? Object.fromEntries(new URLSearchParams(raw.toString('utf8')))
        : parseObject(raw);
      if (path === '/license/validate') {
        if (!isLicenseKey(body.key)) {
          json(response, 400, { valid: false });
          return;
        }
        const license = byHash(db, hashKey(body.key));
        if (!license || !license.active || !(Date.parse(license.valid_until) > clock().getTime())) {
          json(response, 200, { valid: false });
          return;
        }
        // The daemon accepts an optional string, not a nullable teamId. Seats
        // are null for Enterprise only (stored 0, unlimited); PRO and TEAM
        // replies are exactly what they were.
        json(response, 200, {
          valid: true, plan: license.plan, validUntil: license.valid_until,
          seats: license.plan === 'enterprise' ? null : license.seats,
          ...(license.team_id === null ? {} : { teamId: license.team_id }),
        });
        return;
      }

      const ref = refField(body.ref);
      if (!isPlan(body.plan) || !isEmail(body.email)) {
        if (form) {
          html(response, 400, pricingPage(await prices.getCached(), 'Enter a valid email address.', ref));
        } else {
          json(response, 400, { error: 'Invalid plan or email' });
        }
        return;
      }
      const billing = billingOf(body.billing);
      // Enterprise exists only when its monthly price is configured.
      const offered = monthlyPrice(config, body.plan) !== undefined;
      const price = !offered ? undefined
        : billing === 'annual' ? annualPrice(config, body.plan)
        : billing === 'monthly' ? monthlyPrice(config, body.plan)
        : undefined;
      if (!billing || !price) {
        // Fixed messages only: the submitted value is never echoed back.
        const message = !billing ? 'Invalid billing period'
          : !offered ? 'This plan is not available' : 'Annual billing is not available for this plan';
        if (form) {
          html(response, 400, pricingPage(await prices.getCached(), message + '.', ref));
        } else {
          json(response, 400, { error: message });
        }
        return;
      }
      try {
        // Never a discount from the request: only a code, checked here.
        const referral = checkoutReferral(db, config, ref, body.email, clock().getTime());
        const url = await checkoutSession(body.plan, body.email, price, billing, referral);
        if (form) {
          const target = new URL(url);
          if (target.protocol !== 'https:' || target.username || target.password) throw new Error();
          response.writeHead(303, { Location: target.href, 'Cache-Control': 'no-store' });
          response.end();
        } else {
          json(response, 200, { url });
        }
      } catch {
        if (form) {
          html(response, 502, checkoutFailurePage());
        } else {
          json(response, 502, { error: 'Could not create checkout session' });
        }
      }
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        json(response, 413, { error: 'Request body too large' });
      } else {
        console.error('Billing request failed');
        json(response, 500, { error: 'Internal server error' });
      }
    }
  });
}

export function main(): void {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  const stripe = new Stripe(config.stripeSecretKey);
  const mailer = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpPort === 465,
    auth: { user: config.smtpUser, pass: config.smtpPass },
  });
  createServer({ config, db, stripe, mailer, clock: () => new Date() }).listen(config.port, () => {
    console.log('Billing server listening on port ' + config.port);
  });
  if (config.stripeReferralCoupon) {
    void checkReferralCoupon(stripe, config.stripeReferralCoupon).then(problems => {
      for (const problem of problems) console.warn('Referrals: ' + problem);
    });
  }
}

if (require.main === module) main();
