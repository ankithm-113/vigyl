import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkoutForms, highlightedPlan, PAID_PLANS } from './checkout';
import { DEFAULT_BILLING_URL } from './config';

test('one form per paid plan, posting to billingUrl("/checkout") as a urlencoded form', () => {
  const forms = checkoutForms(undefined, 'https://billing.example.com');
  assert.deepEqual(
    forms.map((f) => f.plan),
    ['pro', 'team', 'enterprise'],
  );
  for (const form of forms) {
    assert.equal(form.action, 'https://billing.example.com/checkout');
    assert.equal(form.method, 'post');
    assert.equal(form.encType, 'application/x-www-form-urlencoded');
  }
  assert.equal(checkoutForms(undefined, DEFAULT_BILLING_URL)[0]?.action, `${DEFAULT_BILLING_URL}/checkout`);
});

test('the fields are exactly plan, billing and email, as the billing server reads them', () => {
  for (const form of checkoutForms(undefined, DEFAULT_BILLING_URL)) {
    assert.deepEqual(form.hidden, [{ name: 'plan', value: form.plan }]);
    assert.equal(form.billing.name, 'billing');
    assert.deepEqual(form.billing.options, [
      { value: 'monthly', checked: true },
      { value: 'annual', checked: false },
    ]);
    assert.deepEqual(form.email, {
      name: 'email',
      type: 'email',
      required: true,
      maxLength: 254,
      autoComplete: 'email',
    });
  }
});

test('the plan allowlist is pro, team and enterprise only', () => {
  assert.deepEqual([...PAID_PLANS], ['pro', 'team', 'enterprise']);
  assert.equal(highlightedPlan('pro'), 'pro');
  assert.equal(highlightedPlan('team'), 'team');
  for (const raw of ['free', 'Pro', 'TEAM', ' pro', 'pro ', '', '<script>', 'team&x=1', undefined]) {
    assert.equal(highlightedPlan(raw), null, String(raw));
  }
  // A repeated ?plan= arrives as an array: highlight nothing rather than guess.
  assert.equal(highlightedPlan(['pro', 'team']), null);
});

test('?plan= highlights exactly one card, and an unknown value highlights none', () => {
  const pick = (raw: string | string[] | undefined) =>
    checkoutForms(raw, DEFAULT_BILLING_URL)
      .filter((f) => f.highlighted)
      .map((f) => f.plan);
  assert.deepEqual(pick('pro'), ['pro']);
  assert.deepEqual(pick('team'), ['team']);
  assert.deepEqual(pick(undefined), []);
  assert.deepEqual(pick('enterprise'), ['enterprise']);
  assert.deepEqual(pick('other'), []);
  assert.deepEqual(pick('"><img src=x>'), []);
});

test('the raw ?plan= value never reaches the form data', () => {
  const raw = '"><script>alert(1)</script>';
  assert.ok(!JSON.stringify(checkoutForms(raw, DEFAULT_BILLING_URL)).includes('script'));
});
