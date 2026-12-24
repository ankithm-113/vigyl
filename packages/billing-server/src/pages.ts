import type { ServerResponse } from 'node:http';
import type { PaidPlan } from './config';
import type { Dependencies } from './webhook';

const PRICE_TTL_MS = 10 * 60 * 1000;
// A failed Stripe read is retried sooner: one blip should not hide the
// prices for the full ten minutes (found in review).
const FALLBACK_TTL_MS = 60 * 1000;
const FALLBACK = 'Price shown at checkout';

// An annual entry exists only when that plan has an annual price configured;
// the enterprise entries only when Enterprise is offered at all.
export type Prices = { pro: string; team: string; proAnnual?: string; teamAnnual?: string;
  enterprise?: string; enterpriseAnnual?: string };

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function createPriceCache({ stripe, config, clock }: Dependencies) {
  let cached: { expiresAt: number; prices: Promise<Prices> } | undefined;
  const optional = {
    ...(config.stripePriceProAnnual ? { proAnnual: config.stripePriceProAnnual } : {}),
    ...(config.stripePriceTeamAnnual ? { teamAnnual: config.stripePriceTeamAnnual } : {}),
    ...(config.stripePriceEnterprise ? { enterprise: config.stripePriceEnterprise } : {}),
    ...(config.stripePriceEnterpriseAnnual ? { enterpriseAnnual: config.stripePriceEnterpriseAnnual } : {}),
  };
  const fallbackPrices: Prices = { pro: FALLBACK, team: FALLBACK,
    ...Object.fromEntries(Object.keys(optional).map(name => [name, FALLBACK])) };

  async function retrieve(id: string): Promise<string> {
    try {
      const price = await stripe.prices.retrieve(id);
      const amount = price.unit_amount;
      const currency = price.currency;
      const interval = price.recurring?.interval;
      if (typeof amount !== 'number' || !Number.isFinite(amount) ||
          typeof currency !== 'string' || !currency.trim() ||
          typeof interval !== 'string' || !interval.trim()) return FALLBACK;
      return `${currency.toUpperCase()} ${(amount / 100).toFixed(2)} / ${interval}`;
    } catch {
      return FALLBACK;
    }
  }

  return {
    get(): Promise<Prices> {
      const now = clock().getTime();
      if (!cached || now >= cached.expiresAt) {
        const entry: { expiresAt: number; prices: Promise<Prices> } = { expiresAt: now + PRICE_TTL_MS, prices: Promise.resolve(fallbackPrices) };
        const ids: [keyof Prices, string][] = [['pro', config.stripePricePro], ['team', config.stripePriceTeam],
          ...Object.entries(optional) as [keyof Prices, string][]];
        entry.prices = Promise.all(ids.map(async ([name, id]) => [name, await retrieve(id)] as const))
          .then(found => {
            if (found.some(([, text]) => text === FALLBACK)) entry.expiresAt = Math.min(entry.expiresAt, now + FALLBACK_TTL_MS);
            return Object.fromEntries(found) as Prices;
          });
        cached = entry;
      }
      return cached.prices;
    },
    // Invalid form submissions must not trigger any Stripe calls, even on a
    // cold cache. The pricing page uses its fallback in that case.
    getCached(): Promise<Prices> {
      return cached && clock().getTime() < cached.expiresAt
        ? cached.prices : Promise.resolve(fallbackPrices);
    },
  };
}

export function html(response: ServerResponse, status: number, body: string, cacheControl = 'no-store'): void {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self' https://checkout.stripe.com; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cache-Control': cacheControl,
  });
  response.end(body);
}

function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | Vigyl</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #000000; color: #fff; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; line-height: 1.6; }
    main { max-width: 1080px; margin: 0 auto; padding: 48px 20px; }
    h1, h2 { line-height: 1.2; }
    a { color: inherit; text-underline-offset: 4px; }
    .plans { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 16px; }
    section { border: 1px solid #555; border-radius: 8px; padding: 20px; display: flex; flex-direction: column; }
    section h2 { margin: 0; }
    ul { padding-left: 20px; }
    form { display: grid; gap: 8px; margin-top: auto; }
    input, button { font: inherit; padding: 10px; border: 1px solid #fff; border-radius: 4px; min-width: 0; }
    input { background: #000000; color: #fff; }
    fieldset { border: 1px solid #555; border-radius: 4px; padding: 8px 12px; margin: 0; }
    fieldset label { display: flex; gap: 8px; align-items: center; }
    input[type="radio"] { padding: 0; margin: 0; }
    button { background: #fff; color: #000000; cursor: pointer; font-weight: bold; }
    code { overflow-wrap: anywhere; }
    footer { border-top: 1px solid #555; margin-top: 32px; padding-top: 16px; }
    [role="alert"] { border: 1px solid #fff; padding: 12px; }
  </style>
</head>
<body>
<main>
${content}
</main>
</body>
</html>`;
}

// Monthly is checked by default; the annual choice exists only when an
// annual price is configured. No script: the browser submits the radio value.
function billingChoice(annualOffered: boolean): string {
  if (!annualOffered) return '';
  return `<fieldset>
    <legend>Billing</legend>
    <label><input type="radio" name="billing" value="monthly" checked> Monthly</label>
    <label><input type="radio" name="billing" value="annual"> Annual</label>
  </fieldset>
  `;
}

// ref is a referral code the caller has checked for format only; the
// checkout decides whether it counts.
function checkoutForm(plan: PaidPlan, annual?: string, ref?: string): string {
  return `<form method="POST" action="/checkout" enctype="application/x-www-form-urlencoded">
  <input type="hidden" name="plan" value="${escapeHtml(plan)}">${ref === undefined ? '' : `
  <input type="hidden" name="ref" value="${escapeHtml(ref)}">`}
  ${billingChoice(annual !== undefined)}  <label for="${escapeHtml(plan)}-email">Email address</label>
  <input id="${escapeHtml(plan)}-email" name="email" type="email" required maxlength="254" autocomplete="email">
  <button type="submit">Choose ${escapeHtml(plan.toUpperCase())}</button>
</form>`;
}

export function pricingPage(prices: Prices, error?: string, ref?: string): string {
  return page('Pricing', `<h1>Vigyl / Pricing</h1>
${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}
<div class="plans">
  <section>
    <h2>FREE</h2>
    <ul>
      <li>100 commands a month</li>
      <li>1 device seat</li>
      <li>All seven integrations</li>
      <li>Self-hosted</li>
    </ul>
    <p><code>npm install -g @vigylx/cli</code></p>
  </section>
  <section>
    <h2>PRO</h2>
    <p>${escapeHtml(prices.pro)}</p>
    ${prices.proAnnual === undefined ? '' : `<p>Annual: ${escapeHtml(prices.proAnnual)}</p>`}
    <ul>
      <li>Unlimited commands</li>
      <li>Licence seats (default 1)</li>
    </ul>
    ${checkoutForm('pro', prices.proAnnual, ref)}
  </section>
  <section>
    <h2>TEAM</h2>
    <p>${escapeHtml(prices.team)}</p>
    ${prices.teamAnnual === undefined ? '' : `<p>Annual: ${escapeHtml(prices.teamAnnual)}</p>`}
    <ul>
      <li>Unlimited commands</li>
      <li>Team invites</li>
      <li>Default 10 seats</li>
    </ul>
    ${checkoutForm('team', prices.teamAnnual, ref)}
  </section>
${prices.enterprise === undefined ? '' : `  <section>
    <h2>ENTERPRISE</h2>
    <p>${escapeHtml(prices.enterprise)}</p>
    ${prices.enterpriseAnnual === undefined ? '' : `<p>Annual: ${escapeHtml(prices.enterpriseAnnual)}</p>`}
    <ul>
      <li>Unlimited commands</li>
      <li>Unlimited seats</li>
      <li>Team invites</li>
      <li>Priority email support</li>
    </ul>
    ${checkoutForm('enterprise', prices.enterpriseAnnual, ref)}
  </section>
`}</div>
${ref === undefined || ref.startsWith('aff_') ? '<p>Have a promotion code? Enter it on the checkout page.</p>'
    : `<p>You came with a referral link: a valid one adds the referral discount at checkout. Stripe takes one discount
per checkout, so a referral checkout has no promotion-code field. To use a promotion code instead,
<a href="/pricing">choose a plan without the referral</a>.</p>`}
<p>Already have a key? On the server run: <code>vigyl license activate &lt;key&gt;</code></p>
<footer>AGPL-3.0 | <a href="https://github.com/ankithm-113/vigyl">GitHub</a></footer>`);
}

export function activatedPage(): string {
  return page('Payment received', `<h1>Payment received</h1>
<p>Your licence key is emailed to the address used at checkout, usually within a minute. Check your spam folder if it does not arrive.</p>
<p>On the server run:</p>
<p><code>vigyl license activate &lt;key&gt;</code></p>
<p><code>vigyl license status</code></p>
<p><a href="/pricing">Back to pricing</a></p>`);
}

export function checkoutFailurePage(): string {
  return page('Checkout unavailable', `<h1>Checkout is not available right now. Nothing was charged.</h1>
<p><a href="/pricing">Back to pricing</a></p>`);
}
