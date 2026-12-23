import { readFileSync } from 'node:fs';
import { DEFAULT_BILLING_URL } from './config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCsp, STRIPE_CHECKOUT_ORIGIN } from './csp';

function directives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const words = part.trim().split(' ').filter((w) => w !== '');
    const [name, ...values] = words;
    if (name) map.set(name, values);
  }
  return map;
}

const ORIGIN = 'https://billing.example.com';

test("connect-src is exactly 'self' plus the billing origin", () => {
  const d = directives(buildCsp({ billingOrigin: ORIGIN, dev: false }));
  assert.deepEqual(d.get('connect-src'), ["'self'", ORIGIN]);
});

test("form-action is exactly 'self', the billing origin and Stripe Checkout (the 303 target)", () => {
  const d = directives(buildCsp({ billingOrigin: ORIGIN, dev: false }));
  assert.equal(STRIPE_CHECKOUT_ORIGIN, 'https://checkout.stripe.com');
  assert.deepEqual(d.get('form-action'), ["'self'", ORIGIN, STRIPE_CHECKOUT_ORIGIN]);
  assert.ok(!(d.get('connect-src') ?? []).includes(STRIPE_CHECKOUT_ORIGIN));
});

test('nothing else names the billing origin or loosens', () => {
  const d = directives(buildCsp({ billingOrigin: ORIGIN, dev: false }));
  assert.deepEqual(d.get('default-src'), ["'self'"]);
  assert.deepEqual(d.get('script-src'), ["'self'", "'unsafe-inline'"]);
  assert.deepEqual(d.get('img-src'), ["'self'", 'data:']);
  assert.deepEqual(d.get('object-src'), ["'none'"]);
  assert.deepEqual(d.get('base-uri'), ["'self'"]);
  assert.deepEqual(d.get('frame-ancestors'), ["'none'"]);
  for (const [name, values] of d) {
    if (name === 'connect-src' || name === 'form-action') continue;
    assert.ok(!values.includes(ORIGIN), `${name} names the billing origin`);
    assert.ok(!values.includes('*'), `${name} allows *`);
    assert.ok(!values.includes('https:'), `${name} allows any https host`);
  }
});

test("'unsafe-eval' only under next dev", () => {
  assert.ok(!buildCsp({ billingOrigin: ORIGIN, dev: false }).includes('unsafe-eval'));
  assert.deepEqual(directives(buildCsp({ billingOrigin: ORIGIN, dev: true })).get('script-src'), [
    "'self'",
    "'unsafe-inline'",
    "'unsafe-eval'",
  ]);
});

test('static export keeps the production policy and security headers', () => {
  const config = readFileSync('netlify.toml', 'utf8');
  const policy = buildCsp({ billingOrigin: DEFAULT_BILLING_URL, dev: false });
  for (const header of [
    'Content-Security-Policy = "' + policy + '"',
    'X-Content-Type-Options = "nosniff"',
    'X-Frame-Options = "DENY"',
    'Referrer-Policy = "strict-origin-when-cross-origin"',
    'Permissions-Policy = "camera=(), microphone=(), geolocation=()"',
  ]) assert.ok(config.includes(header), header);
});

test('public/_headers carries the same headers as netlify.toml, for a folder upload of out/', () => {
  const toml = readFileSync('netlify.toml', 'utf8');
  const file = readFileSync('public/_headers', 'utf8');
  const tomlValues = new Map<string, string>();
  for (const line of toml.split(String.fromCharCode(10))) {
    const m = new RegExp('^ +([A-Za-z-]+) = "([^"]*)" *$').exec(line);
    if (m) tomlValues.set(m[1] as string, m[2] as string);
  }
  const fileValues = new Map<string, string>();
  for (const line of file.split(String.fromCharCode(10))) {
    const m = new RegExp('^  ([A-Za-z-]+): (.+)$').exec(line);
    if (m) fileValues.set(m[1] as string, m[2] as string);
  }
  assert.ok(file.includes(String.fromCharCode(10) + '/*' + String.fromCharCode(10)), 'applies to every path');
  assert.equal(fileValues.size, 5);
  for (const [name, value] of fileValues) assert.equal(value, tomlValues.get(name), name);
  assert.equal(fileValues.get('Content-Security-Policy'), buildCsp({ billingOrigin: new URL(DEFAULT_BILLING_URL).origin, dev: false }));
});
