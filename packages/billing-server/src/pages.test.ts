import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, pricingPage } from './pages';

test('escapeHtml escapes all five HTML-sensitive characters without double-escaping its own entities', () => {
  assert.equal(escapeHtml("&<>" + '"' + "'"), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(escapeHtml('plain text'), 'plain text');
  assert.equal(escapeHtml('&lt;'), '&amp;lt;');
  assert.equal(escapeHtml(''), '');
});

test('pricing escapes all dynamic price and error text', () => {
  const body = pricingPage({ pro: 'USD 29.00 / <script>', team: 'USD 79.00 / month' },
    '<strong>Invalid & rejected</strong>');
  assert.ok(body.includes('USD 29.00 / &lt;script&gt;'));
  assert.ok(body.includes('&lt;strong&gt;Invalid &amp; rejected&lt;/strong&gt;'));
  assert.ok(!body.includes('<script>'));
  assert.ok(!body.includes('<strong>'));
});
