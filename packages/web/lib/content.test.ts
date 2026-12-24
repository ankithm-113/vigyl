import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { content, INTEGRATIONS, PLAN_NAMES, REPO_URL } from './content';
import { pages } from './docs';
import { billingUrl, DEFAULT_BILLING_URL } from './config';

const serialised = JSON.stringify({ content, pages });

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
  'Haiku', '5 servers', 'TestFlight', 'Play Store', 'App Store', 'no cloud',
  'never leaves', 'nothing leaves', 'seven services', 'Phi-3', '$15B', '29',
  'download the app', '3 MCP servers', 'priority support', 'vigyl-x ',
  'SLA', 'uptime', '99.9', 'guarantee',
];

test('only approved dollar amounts may appear', () => {
  const prices = new Set(['$0', '$49', '$149', '$392', '$1,192', '$499', '$3,990', '$1,998']);
  for (const text of strings([content, pages])) {
    const prose = text.replace(/[$][{][A-Z_]+[}]/g, '');
    for (const amount of prose.match(/[$][ ]*[0-9,]*([.][0-9]+)?[a-zA-Z]*/g) ?? []) {
      assert.ok(prices.has(amount), 'unexpected price ' + amount);
    }
  }
});

test('content makes no unsupported claims', () => {
  // Only these two defaults may name the exact Anthropic model identifier.
  const claims = JSON.stringify({ content, pages }, (_, value) => {
    if (Array.isArray(value) && ['anthropic.model', 'VIGYL_MODEL'].includes(value[0]) && typeof value[1] === 'string') {
      return [value[0], value[1].replace('claude-haiku-4-5', ''), ...value.slice(2)];
    }
    return value;
  });
  for (const phrase of FORBIDDEN) {
    // Match the acronym without flagging the Slack integration.
    const found = phrase === 'SLA' ? /(^|[^a-z])slas?([^a-z]|$)/i.test(claims) : claims.toLowerCase().includes(phrase.toLowerCase());
    assert.ok(!found, `content must not contain ${JSON.stringify(phrase)}`);
  }
});

test('Enterprise lists only the documented features and makes no service or certification claims', () => {
  const { features, pricing } = content.enterprise;
  assert.deepEqual(features.map(feature => feature.title), [
    'SAML sign-in', 'Unlimited seats', 'On-call rotation', 'PagerDuty escalation', 'Signed webhooks', 'Priority email support',
  ]);
  const page = strings(content.enterprise).join(' ').toLowerCase().replaceAll('-', ' ');
  for (const phrase of [
    'dedicated slack', 'slack channel', 'dedicated infrastructure', 'multi tenant isolation', 'multitenant isolation',
    'soc', 'hipaa', 'gdpr', 'logo', 'testimonial',
  ]) assert.ok(!page.includes(phrase), 'Enterprise mentions ' + phrase);
  assert.equal(pricing.price + pricing.period, '$499 / month');
  assert.equal(pricing.annualPrice, '$3,990 / year');
  assert.equal(pricing.saving, 'Save $1,998 a year');
  assert.equal(pricing.action.href, '/checkout?plan=enterprise');
});

test('the install command is the scoped package, never an unscoped "vigyl"', () => {
  // Spaces as a character class: escape sequences do not survive saving here.
  const unscoped = new RegExp('npm[ ]+(i|install)[ ]+((-g|--global)[ ]+)?vigyl', 'i');
  assert.doesNotMatch(serialised, /@vigyl[/]|npmjs[.]com[/]package[/]vigyl/i);
  assert.ok(!unscoped.test(serialised), 'found an unscoped npm install of vigyl');
  assert.ok(serialised.includes('@vigylx/cli'));
  assert.ok(strings(pages).includes('npm install -g @vigylx/cli'));
});

test('content links the real repository', () => {
  assert.equal(REPO_URL, 'https://github.com/ankithm-113/vigyl');
  assert.ok(serialised.includes(REPO_URL));
});

const ALLOWED_HOSTS = new Set(['github.com', 'billing.vigyl.dev', 'www.npmjs.com']);

test('every external link is https and on the allowlist', () => {
  const external = strings(content).filter((s) => s.includes('://'));
  external.push(...hrefs([content, pages]).filter((h) => !h.startsWith('#') && !isInternal(h)));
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
const ROUTES = ['/', '/activate', '/checkout', '/docs', '/works', '/security', '/about', '/pricing', '/enterprise', '/blog', '/terms', '/privacy'];

function isInternal(href: string): boolean {
  return href.startsWith('/') && !href.startsWith('//');
}

test('internal links point only at pages that exist', () => {
  for (const href of hrefs(content)) {
    if (href.startsWith('#')) continue;
    if (isInternal(href)) {
      const path = href.split(/[?#]/)[0] ?? '';
      assert.ok(ROUTES.includes(path), `${href} is not a page on this site`);
      continue;
    }
    assert.ok(href.startsWith('https://'), `${href} is neither internal nor an https link`);
  }
  for (const missing of ['/changelog', '/dashboard']) {
    assert.ok(!hrefs(content).some((h) => h.startsWith(missing)), `links to ${missing}`);
  }
  for (const missing of ['twitter.com', 'https://x.com/', 'discord']) {
    assert.ok(!serialised.toLowerCase().includes(missing), `mentions ${missing}`);
  }
});

test('the footer links the licence check', () => {
  assert.ok(hrefs(content.footer).includes('/activate'));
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

test('plans state the released limits and monthly prices', () => {
  const [free, pro, team, enterprise] = content.plans.list;
  assert.equal(free?.name, 'Free');
  assert.ok(free?.features.includes('100 commands a month'));
  assert.ok(free?.features.includes('1 device seat'));
  assert.equal(pro?.name, 'Pro');
  assert.ok(pro?.features.includes('Unlimited commands'));
  assert.equal(team?.name, 'Team');
  assert.ok(team?.features.includes('Unlimited commands'));
  assert.ok(team?.features.includes('Team invites'));
  assert.deepEqual(content.plans.list.map((plan) => plan.price), ['$0', '$49', '$149', '$499']);
  assert.equal(PLAN_NAMES.enterprise, 'Enterprise');
  assert.equal(enterprise?.name, PLAN_NAMES.enterprise);
  assert.equal(enterprise?.price + (enterprise?.period ?? ''), '$499 / month');
  assert.equal(enterprise?.annualPrice, '$3,990 / year');
  assert.equal(enterprise?.action.href, '/checkout?plan=enterprise');
  for (const feature of ['Unlimited commands', 'Unlimited seats', 'Team invites', 'Priority email support']) {
    assert.ok(enterprise?.features.includes(feature));
  }
  assert.doesNotMatch(JSON.stringify([free, pro, team]), /priority email/i);
  for (const feature of ['All four agents', 'Self-healing loop', 'Nine integrations']) {
    assert.ok(free?.features.includes(feature));
  }
  assert.ok(team?.summary.includes('10 seats by default'));
  const plans = JSON.stringify(content.plans.list).toLowerCase();
  for (const phrase of ['priority support', 'push notification', 'server nodes', 'priority and slack']) {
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

test('only the two footer strings name the company', () => {
  const { footer: { credit, copyright, ...footer }, ...rest } = content;
  assert.equal(credit, 'Built by Nulldesk. Made in India.');
  assert.equal(copyright, '© 2026 Nulldesk');
  assert.doesNotMatch(JSON.stringify({ ...rest, footer }), /nulldesk|©/i);
});

test('the docs explain transport and model access and use real commands', () => {
  const docs = strings(pages);
  for (const command of ['vigyl init', 'vigyl start', 'vigyl dashboard', 'vigyl device list']) {
    assert.ok(docs.includes(command));
  }
  assert.ok(docs.indexOf('vigyl device add "my phone"') > docs.indexOf('vigyl init'));
  assert.ok(docs.indexOf('vigyl start') > docs.indexOf('vigyl device add "my phone"'));
  for (const claim of ['no TLS', 'VPN', 'gpt-4o-mini', 'Anthropic', 'off by default', 'Expo Go']) {
    assert.ok(docs.some((line) => line.includes(claim)));
  }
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
    ['pro', 'team', 'enterprise'],
  );
  for (const card of content.checkout.cards) {
    assert.ok(content.plans.list.some((p) => p.name === card.name), `${card.name} has no plan entry`);
  }
});

test('the plans section keeps "See prices" and links the checkout page', () => {
  assert.equal(content.plans.pricingLinkLabel, 'See prices');
  assert.deepEqual(content.plans.checkoutLink, { label: 'Buy Pro, Team or Enterprise', href: '/checkout' });
});

test('Netlify can discover all forms and their posted fields', () => {
  const page = readFileSync('public/__forms.html', 'utf8');
  const forms = page.split('<form ').slice(1).map((part) => part.split('</form>')[0]!);
  assert.equal(forms.length, 3);
  for (const name of ['waitlist', 'newsletter', 'enterprise']) {
    const form = forms.find((part) => part.startsWith('name="' + name + '"'));
    assert.ok(form);
    for (const field of [
      'data-netlify="true"', 'method="post"', 'action="/__forms.html"',
      'name="form-name" value="' + name + '"', 'name="email" type="email"',
      'data-netlify-honeypot="bot-field"', 'name="bot-field"',
    ]) assert.ok(form.includes(field), name + ' missing ' + field);
  }
});
