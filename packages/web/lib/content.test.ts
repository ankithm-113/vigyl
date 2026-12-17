import { test } from 'node:test';
import assert from 'node:assert/strict';
import { content, INTEGRATIONS, REPO_URL } from './content';
import { billingUrl, DEFAULT_BILLING_URL } from './config';

const serialised = JSON.stringify(content);

/** Every string value anywhere in the content tree. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) strings(item, out);
  }
  return out;
}

/** Every href anywhere in the content tree. */
function hrefs(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) hrefs(item, out);
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'href' && typeof item === 'string') out.push(item);
      else hrefs(item, out);
    }
  }
  return out;
}

const FORBIDDEN = [
  '$',
  'Haiku',
  'nulldesk',
  'Nulldesk',
  '5 servers',
  'TestFlight',
  'Play Store',
  'App Store',
  'no cloud',
  'never leaves',
  'seven services',
];

test('content makes none of the claims v0.5.0 cannot back', () => {
  for (const phrase of FORBIDDEN) {
    assert.ok(!serialised.includes(phrase), `content must not contain ${JSON.stringify(phrase)}`);
  }
});

test('the install command is the scoped package, never an unscoped "vigyl"', () => {
  // Spaces as a character class: escape sequences do not survive saving here.
  const unscoped = new RegExp('npm[ ]+(i|install)[ ]+((-g|--global)[ ]+)?vigyl', 'i');
  assert.ok(!unscoped.test(serialised), 'found an unscoped npm install of vigyl');
  assert.ok(serialised.includes('@vigylx/cli'));
  assert.ok(content.hero.install.lines.includes('npm install -g @vigylx/cli'));
});

test('content links the real repository', () => {
  assert.equal(REPO_URL, 'https://github.com/ankithm-113/vigyl');
  assert.ok(serialised.includes(REPO_URL));
});

const ALLOWED_HOSTS = new Set(['github.com', 'billing.vigyl.dev', 'www.npmjs.com']);

test('every external link is https and on the allowlist', () => {
  const external = strings(content).filter((s) => s.includes('://'));
  external.push(...hrefs(content).filter((h) => !h.startsWith('#') && !isInternal(h)));
  external.push(billingUrl(content.plans.pricingPath));
  assert.ok(external.length >= 3);
  for (const link of external) {
    const url = new URL(link);
    assert.equal(url.protocol, 'https:', `${link} is not https`);
    assert.ok(ALLOWED_HOSTS.has(url.hostname), `${link} is not on the allowlist`);
  }
  assert.equal(billingUrl(content.plans.pricingPath), `${DEFAULT_BILLING_URL}/pricing`);
});

/** Root-relative links to pages this site actually has. */
const ROUTES = ['/', '/activate', '/checkout'];

function isInternal(href: string): boolean {
  return href.startsWith('/') && !href.startsWith('//');
}

test('internal links point only at pages that exist (no /docs, /privacy and friends)', () => {
  for (const href of hrefs(content)) {
    if (href.startsWith('#')) continue;
    if (isInternal(href)) {
      const path = href.split('#')[0] ?? '';
      assert.ok(ROUTES.includes(path), `${href} is not a page on this site`);
      continue;
    }
    assert.ok(href.startsWith('https://'), `${href} is neither internal nor an https link`);
  }
  for (const missing of ['/docs', '/changelog', '/privacy', '/terms', '/dashboard']) {
    assert.ok(!hrefs(content).some((h) => h.startsWith(missing)), `links to ${missing}`);
  }
  for (const missing of ['twitter.com', 'x.com/', 'discord']) {
    assert.ok(!serialised.toLowerCase().includes(missing), `mentions ${missing}`);
  }
});

test('the nav links the licence check', () => {
  assert.ok(content.nav.anchors.some((a) => a.label === 'licence' && a.href === '/activate'));
});

test('the licence page shows no usage counts: the billing server does not know them', () => {
  const page = JSON.stringify(content.activate).toLowerCase();
  for (const phrase of ['commands used', 'used this month', 'remaining', 'quota']) {
    assert.ok(!page.includes(phrase), `licence page mentions ${phrase}`);
  }
  assert.equal(content.activate.result.usageCommand, 'vigyl license status');
});

test('the licence errors do not guess why a key is not valid', () => {
  assert.ok(content.activate.errors.invalid.includes('may be'));
  assert.equal(content.activate.errors.network.startsWith('Could not reach the billing server'), true);
});

test('the integrations list is exactly the nine that ship', () => {
  assert.deepEqual(
    [...INTEGRATIONS],
    ['GitHub', 'Firebase', 'Postgres', 'Vercel', 'Railway', 'Supabase', 'AWS CloudWatch', 'Datadog', 'PagerDuty'],
  );
  assert.deepEqual(content.agents.integrations.list, [...INTEGRATIONS]);
});

test('the four agents are named as in the daemon', () => {
  assert.deepEqual(
    content.agents.list.map((a) => a.name),
    ['Supervisor', 'Machine Peer', 'Monitor', 'MCP Guy'],
  );
});

test('plans state limits, not prices', () => {
  const [free, pro, team] = content.plans.list;
  assert.equal(free?.name, 'Free');
  assert.ok(free?.features.includes('100 commands a month'));
  assert.ok(free?.features.includes('1 device seat'));
  assert.equal(pro?.name, 'Pro');
  assert.ok(pro?.features.includes('Unlimited commands'));
  assert.equal(team?.name, 'Team');
  assert.ok(team?.features.includes('Unlimited commands'));
  assert.ok(team?.features.includes('Team invites'));
  const plans = JSON.stringify(content.plans).toLowerCase();
  for (const phrase of ['priority support', 'push notification', 'annual', 'per month', '/mo']) {
    assert.ok(!plans.includes(phrase), `plans mention ${phrase}`);
  }
});

test('the self-heal example is a code error fixed by a patch, not a missing dependency', () => {
  const example = JSON.stringify(content.howItWorks.example).toLowerCase();
  assert.ok(example.includes('error ts'));
  assert.ok(example.includes('patched'));
  for (const phrase of ['missing dep', 'npm install', 'module not found', 'cannot find module']) {
    assert.ok(!example.includes(phrase), `example mentions ${phrase}`);
  }
});

test('there is no company name or copyright holder', () => {
  assert.ok(!serialised.includes('©'));
  assert.ok(!serialised.toLowerCase().includes('copyright'));
  assert.ok(!serialised.includes('Inc.'));
  assert.ok(!serialised.includes('Ltd'));
});

test('the checkout copy makes no price or discount claim', () => {
  const page = JSON.stringify(content.checkout);
  const lower = page.toLowerCase();
  for (const phrase of ['$', '€', '£']) {
    assert.ok(!page.includes(phrase), `checkout mentions ${phrase}`);
  }
  for (const phrase of ['save', '2 months free', 'two months free', 'discount', '% off', 'cheaper']) {
    assert.ok(!lower.includes(phrase), `checkout mentions ${phrase}`);
  }
  assert.equal(billingUrl(content.checkout.pricesPath), `${DEFAULT_BILLING_URL}/pricing`);
});

test('the checkout page says how the key arrives and how promotion codes work', () => {
  assert.equal(content.checkout.after.command, 'vigyl license activate <key>');
  assert.ok(content.checkout.after.emailed.toLowerCase().includes('emailed'));
  assert.ok(content.checkout.after.promo.includes('Stripe checkout page'));
  assert.deepEqual(
    content.checkout.cards.map((c) => c.plan),
    ['pro', 'team'],
  );
  for (const card of content.checkout.cards) {
    assert.ok(content.plans.list.some((p) => p.name === card.name), `${card.name} has no plan entry`);
  }
});

test('the plans section keeps "See prices" and links the checkout page', () => {
  assert.equal(content.plans.pricingLinkLabel, 'See prices');
  assert.deepEqual(content.plans.checkoutLink, { label: 'Buy Pro or Team', href: '/checkout' });
});
