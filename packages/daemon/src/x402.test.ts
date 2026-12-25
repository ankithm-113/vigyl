import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PurchasesConfigSchema } from './purchases-config';
import { X402Provider, chooseRequirement, parsePaymentRequired, quoteToRequest, type X402Fetch, type X402Quote } from './x402';

const PAY_TO = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const payees = PurchasesConfigSchema.parse({ payees: [{ name: 'data-api', x402_pay_to: PAY_TO }] }).payees;

function header(body: unknown): string {
  return Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
}

const REQUIRED = {
  x402Version: 2,
  error: 'PAYMENT-SIGNATURE header is required',
  resource: { url: 'https://api.example.com/premium-data', description: 'Premium data' },
  accepts: [
    { scheme: 'upto', network: 'eip155:8453', amount: '50000', asset: '0xasset', payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC' } },
    { scheme: 'exact', network: 'eip155:8453', amount: '120000', asset: '0xasset', payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } },
  ],
};

describe('x402 (version 2)', () => {
  it('reads a PAYMENT-REQUIRED header and picks the exact USDC option for a listed payee', () => {
    const parsed = parsePaymentRequired(header(REQUIRED));
    assert.ok(parsed);
    const quote = chooseRequirement(parsed!, payees);
    assert.equal(typeof quote, 'object');
    const q = quote as X402Quote;
    assert.equal(q.amountMinor, 12, '120000 atomic USDC is 12 cents');
    assert.equal(q.payee.name, 'data-api');
    assert.deepEqual(quoteToRequest(q, 'premium data', 'needed for the incident'), { item: 'premium data', amountMinor: 12, currency: 'usd', payee: 'data-api', reason: 'needed for the incident' });
  });

  it('refuses version 1, plain http, unknown payees and fractions of a cent', () => {
    assert.equal(parsePaymentRequired(header({ ...REQUIRED, x402Version: 1 })), undefined);
    assert.equal(parsePaymentRequired(header({ ...REQUIRED, resource: { url: 'http://api.example.com/x' } })), undefined);
    assert.equal(parsePaymentRequired('not base64 json'), undefined);
    const stranger = parsePaymentRequired(header({ ...REQUIRED, accepts: [{ ...REQUIRED.accepts[1], payTo: '0xsomeoneelse000' }] }));
    assert.equal(typeof chooseRequirement(stranger!, payees), 'string');
    const fraction = parsePaymentRequired(header({ ...REQUIRED, accepts: [{ ...REQUIRED.accepts[1], amount: '12345' }] }));
    assert.equal(typeof chooseRequirement(fraction!, payees), 'string');
  });

  it('pays nothing without a signer, which Vigyl does not ship', async () => {
    let fetched = 0;
    const fetch: X402Fetch = async () => {
      fetched += 1;
      return { status: 200, headers: { get: () => null } };
    };
    const quote = chooseRequirement(parsePaymentRequired(header(REQUIRED))!, payees) as X402Quote;
    const provider = new X402Provider({ quotes: () => quote, fetch });
    const outcome = await provider.pay({ purchaseId: 'pur_AAAAAAAAAAAAAAAA', item: 'x', amountMinor: 12, currency: 'usd', payee: quote.payee, description: 'd' });
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? '' : outcome.reason, /signer/);
    assert.equal(fetched, 0);
  });

  it('with a signer, retries once with PAYMENT-SIGNATURE, and only for the approved amount', async () => {
    const sent: Array<Record<string, string>> = [];
    const fetch: X402Fetch = async (_url, init) => {
      sent.push(init.headers);
      return { status: 200, headers: { get: (name) => (name === 'PAYMENT-RESPONSE' ? header({ success: true, transaction: '0xtx01' }) : null) } };
    };
    const quote = chooseRequirement(parsePaymentRequired(header(REQUIRED))!, payees) as X402Quote;
    const provider = new X402Provider({ quotes: () => quote, fetch, signer: { sign: async () => ({ signature: 'fake' }) } });
    const wrong = await provider.pay({ purchaseId: 'pur_AAAAAAAAAAAAAAAA', item: 'x', amountMinor: 13, currency: 'usd', payee: quote.payee, description: 'd' });
    assert.equal(wrong.ok, false);
    assert.equal(sent.length, 0);
    const paid = await provider.pay({ purchaseId: 'pur_AAAAAAAAAAAAAAAA', item: 'x', amountMinor: 12, currency: 'usd', payee: quote.payee, description: 'd' });
    assert.deepEqual(paid, { ok: true, reference: '0xtx01', status: 'settled' });
    assert.equal(sent.length, 1);
    assert.ok(sent[0]!['PAYMENT-SIGNATURE']);
  });
});
