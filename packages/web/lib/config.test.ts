import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_BILLING_URL, billingBaseUrl, billingOrigin, billingUrl, resolveBillingUrl } from './config';

test('unset or empty falls back to the default', () => {
  assert.equal(resolveBillingUrl(undefined), DEFAULT_BILLING_URL);
  assert.equal(resolveBillingUrl(null), DEFAULT_BILLING_URL);
  assert.equal(resolveBillingUrl(''), DEFAULT_BILLING_URL);
  assert.equal(resolveBillingUrl('   '), DEFAULT_BILLING_URL);
});

test('http is refused', () => {
  assert.equal(resolveBillingUrl('http://billing.example.com'), DEFAULT_BILLING_URL);
});

test('javascript: is refused', () => {
  assert.equal(resolveBillingUrl('javascript:alert(1)'), DEFAULT_BILLING_URL);
  assert.equal(resolveBillingUrl('JavaScript:alert(1)'), DEFAULT_BILLING_URL);
});

test('a URL carrying credentials is refused', () => {
  assert.equal(resolveBillingUrl('https://user:pass@billing.example.com'), DEFAULT_BILLING_URL);
  assert.equal(resolveBillingUrl('https://user@billing.example.com'), DEFAULT_BILLING_URL);
});

test('garbage is refused', () => {
  assert.equal(resolveBillingUrl('not a url'), DEFAULT_BILLING_URL);
  assert.equal(resolveBillingUrl('//billing.example.com'), DEFAULT_BILLING_URL);
  assert.equal(resolveBillingUrl('data:text/html,hi'), DEFAULT_BILLING_URL);
  assert.equal(resolveBillingUrl('https://billing.example.com/?next=evil'), DEFAULT_BILLING_URL);
});

test('a trailing slash is stripped', () => {
  assert.equal(resolveBillingUrl('https://billing.example.com/'), 'https://billing.example.com');
  assert.equal(resolveBillingUrl('https://billing.example.com/base//'), 'https://billing.example.com/base');
});

test('a good https override is used', () => {
  assert.equal(resolveBillingUrl('https://billing.example.com'), 'https://billing.example.com');
  assert.equal(
    billingUrl('/pricing', resolveBillingUrl('https://billing.example.com/')),
    'https://billing.example.com/pricing',
  );
  assert.equal(billingOrigin('https://billing.example.com/base'), 'https://billing.example.com');
});

test('billingBaseUrl reads NEXT_PUBLIC_BILLING_URL through the same validation', () => {
  const saved = process.env.NEXT_PUBLIC_BILLING_URL;
  try {
    delete process.env.NEXT_PUBLIC_BILLING_URL;
    assert.equal(billingBaseUrl(), DEFAULT_BILLING_URL);
    process.env.NEXT_PUBLIC_BILLING_URL = 'https://billing.example.com/';
    assert.equal(billingBaseUrl(), 'https://billing.example.com');
    process.env.NEXT_PUBLIC_BILLING_URL = 'http://billing.example.com';
    assert.equal(billingBaseUrl(), DEFAULT_BILLING_URL);
  } finally {
    if (saved === undefined) delete process.env.NEXT_PUBLIC_BILLING_URL;
    else process.env.NEXT_PUBLIC_BILLING_URL = saved;
  }
});

test('billingUrl joins a path that starts with a slash, and refuses anything else', () => {
  assert.equal(billingUrl('/pricing', DEFAULT_BILLING_URL), 'https://billing.vigyl.dev/pricing');
  assert.equal(billingUrl('/activated', 'https://billing.example.com'), 'https://billing.example.com/activated');
  assert.throws(() => billingUrl('pricing', DEFAULT_BILLING_URL));
  assert.throws(() => billingUrl('', DEFAULT_BILLING_URL));
  assert.throws(() => billingUrl('//evil.example.com', DEFAULT_BILLING_URL));
});
