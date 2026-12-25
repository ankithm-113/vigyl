import { loadBusinessConfig, type BusinessConfig } from './business-config';
import { loadPaidPlugins, type PaidPlugin } from './plugin-registry';
import { loadEconomyConfig, type EconomyConfig } from './economy-config';

export interface Config {
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  stripePricePro: string;
  stripePriceTeam: string;
  // Optional: when unset, annual billing is not offered for that plan.
  stripePriceProAnnual?: string;
  stripePriceTeamAnnual?: string;
  // Optional: when unset, Enterprise is not offered at all. Its annual price
  // is accepted only together with the monthly one.
  stripePriceEnterprise?: string;
  stripePriceEnterpriseAnnual?: string;
  // Optional: MSP mode (Month 16 feature 57) exists only when this is set.
  // One unit of the price gives MSP_ORGS_PER_UNIT client orgs.
  stripePriceMsp?: string;
  licenseKeySecret: string;
  adminKey?: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  mailFrom: string;
  publicUrl: string;
  dbPath: string;
  port: number;
  // Exact HTTPS origins allowed to call POST /license/validate from a browser.
  webOrigins: string[];
  // The customer portal (Sign in with GitHub) exists only when both are set
  // and PUBLIC_URL is safe for its cookies; otherwise its routes are 404s.
  githubClientId?: string;
  githubClientSecret?: string;
  // Referrals exist only when this Stripe coupon id is set (README: Referrals).
  stripeReferralCoupon?: string;
  // The relay (Month 10): POST /relay/credential exists only when this is set
  // (32+ characters). The relay holds the same value; nothing else does.
  relaySigningKey?: string;
  // Paid plugins (Month 16 feature 60), from PLUGIN_REGISTRY_PATH. Empty when
  // unset or invalid: POST /checkout/plugin then answers 404.
  paidPlugins: PaidPlugin[];
  // Part 2 features 109-112 (business-config.ts): credit packs, the student
  // and open-source programme, affiliates and the expert directory.
  business: BusinessConfig;
  // Part 3 features 181-183 (economy-config.ts): pay-per-call products,
  // packaged-agent listings and the savings-share plan. Optional so a Config
  // built by hand (tests) needs none.
  economy?: EconomyConfig;
}

// The msp plan sells client orgs in tens: a subscription quantity of 2 is 20.
export const MSP_ORGS_PER_UNIT = 10;

export type Billing = 'monthly' | 'annual';
export type PaidPlan = 'pro' | 'team' | 'enterprise' | 'msp';

// The configured price ids are the only source of truth for which plan a
// subscription is; prices themselves live in Stripe, never in this code.
export function planForPrice(config: Config, priceId: unknown):
    { plan: PaidPlan; billing: Billing } | undefined {
  if (typeof priceId !== 'string' || !priceId) return undefined;
  if (priceId === config.stripePricePro) return { plan: 'pro', billing: 'monthly' };
  if (priceId === config.stripePriceTeam) return { plan: 'team', billing: 'monthly' };
  if (priceId === config.stripePriceProAnnual) return { plan: 'pro', billing: 'annual' };
  if (priceId === config.stripePriceTeamAnnual) return { plan: 'team', billing: 'annual' };
  if (priceId === config.stripePriceEnterprise) return { plan: 'enterprise', billing: 'monthly' };
  if (priceId === config.stripePriceEnterpriseAnnual) return { plan: 'enterprise', billing: 'annual' };
  if (priceId === config.stripePriceMsp) return { plan: 'msp', billing: 'monthly' };
  return undefined;
}

// Undefined when that plan and period are not offered on this server.
export function monthlyPrice(config: Config, plan: PaidPlan): string | undefined {
  return plan === 'pro' ? config.stripePricePro
    : plan === 'team' ? config.stripePriceTeam
    : plan === 'msp' ? config.stripePriceMsp : config.stripePriceEnterprise;
}

export function annualPrice(config: Config, plan: PaidPlan): string | undefined {
  // MSP is monthly only.
  if (plan === 'msp') return undefined;
  return plan === 'pro' ? config.stripePriceProAnnual
    : plan === 'team' ? config.stripePriceTeamAnnual : config.stripePriceEnterpriseAnnual;
}

// A browser Origin header is scheme://host[:port] with no path, so only an
// exact HTTPS origin (an optional trailing slash aside) is accepted.
export function parseWebOrigins(value: string | undefined): { origins: string[]; ignored: number } {
  const origins: string[] = [];
  let ignored = 0;
  for (const entry of (value ?? '').split(',').map(part => part.trim()).filter(Boolean)) {
    let origin: string | undefined;
    try {
      const url = new URL(entry);
      if (url.protocol === 'https:' && !url.username && !url.password &&
          (entry === url.origin || entry === url.origin + '/')) origin = url.origin;
    } catch {
      // Unparseable entries are ignored below.
    }
    if (origin) {
      if (!origins.includes(origin)) origins.push(origin);
    } else {
      ignored++;
    }
  }
  return { origins, ignored };
}

// Plain http is allowed for the portal only on the developer's own machine:
// anywhere else its session cookie would travel unencrypted.
export function isLocalDevUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

export function isValidAdminKey(key: string | undefined): key is string {
  return key !== undefined && key.trim().length >= 32;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  function required(name: string, fallback?: string): string {
    const value = env[name] ?? fallback;
    if (!value?.trim()) throw new Error('Missing or empty ' + name);
    return value;
  }

  function port(name: string, fallback: string): number {
    const value = required(name, fallback);
    const number = Number(value);
    if (/[^0-9]/.test(value) || !Number.isInteger(number) || number < 1 || number > 65535) {
      throw new Error('Invalid ' + name + ': expected a port from 1 to 65535');
    }
    return number;
  }

  const licenseKeySecret = required('LICENSE_KEY_SECRET');
  if (licenseKeySecret.length < 32) {
    throw new Error('Invalid LICENSE_KEY_SECRET: expected at least 32 characters');
  }

  let publicUrl = required('PUBLIC_URL', 'https://vigyl.dev');
  try {
    const url = new URL(publicUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash) throw new Error();
    publicUrl = url.href;
    while (publicUrl.endsWith('/')) publicUrl = publicUrl.slice(0, -1);
  } catch {
    throw new Error('Invalid PUBLIC_URL: expected an HTTP(S) base URL');
  }

  function optional(name: string): string | undefined {
    const value = env[name]?.trim();
    return value ? value : undefined;
  }

  const prices = [required('STRIPE_PRICE_PRO'), required('STRIPE_PRICE_TEAM'),
    optional('STRIPE_PRICE_PRO_ANNUAL'), optional('STRIPE_PRICE_TEAM_ANNUAL'),
    optional('STRIPE_PRICE_ENTERPRISE'), optional('STRIPE_PRICE_ENTERPRISE_ANNUAL'),
    optional('STRIPE_PRICE_MSP')] as const;
  // An annual Enterprise price alone would sell a plan that /pricing never shows.
  if (prices[5] && !prices[4]) {
    throw new Error('Invalid Stripe prices: STRIPE_PRICE_ENTERPRISE_ANNUAL needs STRIPE_PRICE_ENTERPRISE');
  }
  const defined = prices.filter((price): price is string => price !== undefined);
  // One price id for two plans would let a purchase map to the wrong plan.
  if (new Set(defined).size !== defined.length) {
    throw new Error('Invalid Stripe prices: each STRIPE_PRICE_* must be a different price id');
  }

  let adminKey = optional('ADMIN_KEY');
  if (env.ADMIN_KEY !== undefined && !isValidAdminKey(adminKey)) {
    console.warn('Admin metrics disabled: ADMIN_KEY must be at least 32 characters');
    adminKey = undefined;
  }

  const web = parseWebOrigins(env.WEB_ORIGINS);
  if (web.ignored) {
    console.warn('Ignoring ' + web.ignored + ' invalid WEB_ORIGINS entr' + (web.ignored === 1 ? 'y' : 'ies') +
      ': expected exact https:// origins with no path or credentials');
  }

  const githubClientId = optional('GITHUB_CLIENT_ID');
  const githubClientSecret = optional('GITHUB_CLIENT_SECRET');
  let github = false;
  if (githubClientId || githubClientSecret) {
    if (!githubClientId || !githubClientSecret) {
      console.warn('Customer portal disabled: set both GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET');
    } else if (!publicUrl.startsWith('https://') && !isLocalDevUrl(publicUrl)) {
      console.warn('Customer portal disabled: PUBLIC_URL must be https:// (http only for localhost or 127.0.0.1)');
    } else {
      github = true;
    }
  }

  // A coupon id goes into a Stripe request as is, so anything unusual is
  // refused here rather than sent: referrals then stay off.
  let referralCoupon = optional('STRIPE_REFERRAL_COUPON');
  if (referralCoupon && (referralCoupon.length > 200 || /[^A-Za-z0-9_-]/.test(referralCoupon))) {
    console.warn('Referrals disabled: STRIPE_REFERRAL_COUPON must be a Stripe coupon id (letters, digits, _ and -)');
    referralCoupon = undefined;
  }

  // A bad registry turns plugin sales off; it never stops licences working.
  let paidPlugins: PaidPlugin[] = [];
  const registryPath = optional('PLUGIN_REGISTRY_PATH');
  if (registryPath) {
    try {
      paidPlugins = loadPaidPlugins(registryPath);
    } catch (error) {
      console.warn('Plugin sales disabled: PLUGIN_REGISTRY_PATH ' + (error instanceof Error ? error.message : 'is invalid'));
    }
    const pluginPrices = paidPlugins.map(plugin => plugin.stripePrice);
    if (paidPlugins.length && (new Set(pluginPrices).size !== pluginPrices.length ||
        pluginPrices.some(price => defined.includes(price)))) {
      console.warn('Plugin sales disabled: every paid plugin needs its own Stripe price, unlike any STRIPE_PRICE_*');
      paidPlugins = [];
    }
  }

  let relaySigningKey = optional('RELAY_SIGNING_KEY');
  if (relaySigningKey && relaySigningKey.length < 32) {
    console.warn('Relay credentials disabled: RELAY_SIGNING_KEY must be at least 32 characters');
    relaySigningKey = undefined;
  }

  return {
    stripeSecretKey: required('STRIPE_SECRET_KEY'),
    stripeWebhookSecret: required('STRIPE_WEBHOOK_SECRET'),
    stripePricePro: prices[0],
    stripePriceTeam: prices[1],
    ...(prices[2] ? { stripePriceProAnnual: prices[2] } : {}),
    ...(prices[3] ? { stripePriceTeamAnnual: prices[3] } : {}),
    ...(prices[4] ? { stripePriceEnterprise: prices[4] } : {}),
    ...(prices[5] ? { stripePriceEnterpriseAnnual: prices[5] } : {}),
    ...(prices[6] ? { stripePriceMsp: prices[6] } : {}),
    licenseKeySecret,
    ...(adminKey ? { adminKey } : {}),
    smtpHost: required('SMTP_HOST'),
    smtpPort: port('SMTP_PORT', '587'),
    smtpUser: required('SMTP_USER'),
    smtpPass: required('SMTP_PASS'),
    mailFrom: required('MAIL_FROM', 'Vigyl <hello@vigyl.dev>'),
    publicUrl,
    dbPath: required('DB_PATH', './billing.db'),
    port: port('PORT', '3001'),
    webOrigins: web.origins,
    ...(github ? { githubClientId, githubClientSecret } : {}),
    ...(referralCoupon ? { stripeReferralCoupon: referralCoupon } : {}),
    ...(relaySigningKey ? { relaySigningKey } : {}),
    paidPlugins,
    business: loadBusinessConfig(env, [...defined, ...paidPlugins.map(plugin => plugin.stripePrice)], github),
    economy: loadEconomyConfig(env),
  };
}
