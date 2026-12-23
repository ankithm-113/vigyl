import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { isSafeHttpsUrl, isValidEmail, openSafeUrl, parseBillingStatus, startCheckout, type FetchLike } from './billing';

const STATUS = {
  plan: 'free', used: 100, limit: 100,
  upgradeUrl: 'https://vigyl.dev/pricing', checkoutUrl: 'https://billing.vigyl.dev/checkout',
};

test('only plain https to a hostname is a safe URL', () => {
  for (const good of ['https://vigyl.dev/pricing', 'https://checkout.stripe.com/c/pay/cs_test_a1?x=1#y', 'https://billing.example:8443/checkout']) {
    assert.equal(isSafeHttpsUrl(good), true, good);
  }
  for (const bad of [
    'http://vigyl.dev', 'javascript:alert(1)', 'intent://x#Intent;end', 'HTTPS://vigyl.dev', 'https://',
    'https://good.com@evil.com/', 'https://evil.com' + String.fromCharCode(92) + '@good.com',
    'https://vigyl.dev/a b', 'https://vigyl.dev/' + String.fromCharCode(10), 'https://-bad.com', 'https://a..b',
    'https://vigyl.dev:0/', 'https://vigyl.dev:99999/', 'https://' + 'a'.repeat(2050), 'file:///etc/passwd', 42, null,
  ]) {
    assert.equal(isSafeHttpsUrl(bad), false, String(bad));
  }
});

test('email format', () => {
  for (const good of ['a@b.co', 'first.last+tag@mail.example.com', ' padded@example.com ']) assert.equal(isValidEmail(good), true, good);
  for (const bad of ['', 'no-at', '@x.com', 'a@', 'a@b', 'a@@b.com', 'a@b@c.com', 'a b@c.com', 'a@b .com', 'a@-b.com', '<a>@b.com', 'x'.repeat(65) + '@b.com']) {
    assert.equal(isValidEmail(bad), false, bad);
  }
});

test('a status is accepted only with safe URLs and sane numbers', () => {
  assert.deepEqual(parseBillingStatus({ ...STATUS, message: 'Free tier limit reached.' }), { ...STATUS, message: 'Free tier limit reached.' });
  const enterprise = { ...STATUS, plan: 'enterprise', limit: null };
  assert.deepEqual(parseBillingStatus(enterprise), enterprise);
  assert.equal(parseBillingStatus({ ...enterprise, limit: 100 }), null);
  assert.deepEqual(parseBillingStatus({ ...STATUS, plan: 'pro', limit: null }), { ...STATUS, plan: 'pro', limit: null });
  for (const bad of [
    { ...STATUS, plan: 'gold' }, { ...STATUS, used: -1 }, { ...STATUS, limit: 1.5 },
    { ...STATUS, upgradeUrl: 'http://vigyl.dev' }, { ...STATUS, checkoutUrl: 'javascript:x' },
    { ...STATUS, message: 7 }, null, [],
  ]) {
    assert.equal(parseBillingStatus(bad), null);
  }
});

function recorder(status: number, body: unknown) {
  const calls: Array<{ url: string; body: string; method: string }> = [];
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, body: init.body, method: init.method });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, impl };
}

test('checkout posts plan and email in the body and returns only an https page', async () => {
  const { calls, impl } = recorder(200, { url: 'https://checkout.stripe.com/c/pay/cs_1' });
  const done = await startCheckout({ checkoutUrl: STATUS.checkoutUrl, plan: 'team', email: ' me@example.com ' }, impl);
  assert.deepEqual(done, { ok: true, url: 'https://checkout.stripe.com/c/pay/cs_1' });
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.url, STATUS.checkoutUrl, 'nothing personal in the URL');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { plan: 'team', email: 'me@example.com' });

  for (const url of ['http://checkout.stripe.com/x', 'javascript:alert(1)', 'https://a@b.com', undefined]) {
    const r = await startCheckout({ checkoutUrl: STATUS.checkoutUrl, plan: 'pro', email: 'me@example.com' }, recorder(200, { url }).impl);
    assert.equal(r.ok, false, String(url));
  }
});

test('checkout refuses bad input before sending anything', async () => {
  const { calls, impl } = recorder(200, { url: 'https://checkout.stripe.com/x' });
  assert.equal((await startCheckout({ checkoutUrl: 'http://billing.example/checkout', plan: 'pro', email: 'me@example.com' }, impl)).ok, false);
  assert.equal((await startCheckout({ checkoutUrl: STATUS.checkoutUrl, plan: 'pro', email: 'not-an-email' }, impl)).ok, false);
  assert.equal((await startCheckout({ checkoutUrl: STATUS.checkoutUrl, plan: 'free' as never, email: 'me@example.com' }, impl)).ok, false);
  assert.equal(calls.length, 0);
});

test('checkout failures are reported, not thrown', async () => {
  const req = { checkoutUrl: STATUS.checkoutUrl, plan: 'pro' as const, email: 'me@example.com' };
  assert.match((await startCheckout(req, recorder(502, { error: 'x' }).impl) as { reason: string }).reason, /502/);
  assert.match((await startCheckout(req, async () => { throw new Error('offline'); }) as { reason: string }).reason, /Could not reach/);
});

test('openSafeUrl opens only safe URLs and swallows opener failures', async () => {
  const opened: string[] = [];
  const open = async (url: string) => { opened.push(url); };
  assert.equal(await openSafeUrl('https://vigyl.dev/pricing', open), true);
  assert.equal(await openSafeUrl('javascript:alert(1)', open), false);
  assert.equal(await openSafeUrl('http://vigyl.dev', open), false);
  assert.deepEqual(opened, ['https://vigyl.dev/pricing']);
  assert.equal(await openSafeUrl('https://vigyl.dev', async () => { throw new Error('no browser'); }), false);
});
