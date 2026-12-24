import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { SHOPIFY_API_VERSION, TOOL_RISKS, createShopifyApi, registerShopifyTools, shopDomain } from './index';

const TOKEN = fakeSecret('shopify');
const servers: FakeServer[] = [];
const seen: string[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = { SHOPIFY_SHOP: 'my-store', SHOPIFY_ADMIN_TOKEN: TOKEN }) {
  const fake = await startFake('/admin/api/' + SHOPIFY_API_VERSION, replies);
  servers.push(fake);
  const shopify = createShopifyApi(env, { baseUrl: fake.baseUrl });
  const tools = captureTools((server) => registerShopifyTools(server, shopify, () => Date.UTC(2026, 11, 25)), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

describe('Shopify server', () => {
  it('is read only and talks only to the shop on myshopify.com', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    for (const risk of Object.values(TOOL_RISKS)) assert.equal(risk, 'read');
    const rec = urlRecorder();
    const shopify = createShopifyApi({ SHOPIFY_SHOP: 'my-store.myshopify.com', SHOPIFY_ADMIN_TOKEN: TOKEN }, { fetcher: rec.fetcher });
    await shopify.api('POST', '/graphql.json', { body: {} });
    assert.equal(rec.urls[0], 'https://my-store.myshopify.com/admin/api/' + SHOPIFY_API_VERSION + '/graphql.json');
  });

  it('accepts only myshopify.com shop names', () => {
    assert.equal(shopDomain('My-Store'), 'my-store.myshopify.com');
    assert.equal(shopDomain('https://my-store.myshopify.com/'), 'my-store.myshopify.com');
    for (const bad of ['evil.com', 'a.b.myshopify.com', 'x.myshopify.com.evil.com', '', 'store/../x']) assert.equal(shopDomain(bad), '', bad);
  });

  it('names missing settings and sends nothing', async () => {
    const a = await setup([], { SHOPIFY_ADMIN_TOKEN: TOKEN });
    assert.equal(errorText(await a.call('shopify_shop', {})), 'SHOPIFY_SHOP is not set.');
    const b = await setup([], { SHOPIFY_SHOP: 'evil.com', SHOPIFY_ADMIN_TOKEN: TOKEN });
    assert.match(errorText(await b.call('shopify_shop', {})), /myshopify.com name/);
    const c = await setup([], { SHOPIFY_SHOP: 'my-store' });
    assert.equal(errorText(await c.call('shopify_shop', {})), 'SHOPIFY_ADMIN_TOKEN is not set.');
    assert.equal(a.fake.requests.length + b.fake.requests.length + c.fake.requests.length, 0);
  });

  it('reads the shop with the token in its header', async () => {
    const { fake, call } = await setup([{ body: { data: { shop: {
      name: 'Mugs', myshopifyDomain: 'my-store.myshopify.com', currencyCode: 'EUR', ianaTimezone: 'Europe/Berlin', setupRequired: false,
      checkoutApiSupported: true, primaryDomain: { host: 'mugs.example', sslEnabled: true }, plan: { displayName: 'Basic', partnerDevelopment: false, shopifyPlus: false },
    } } } }]);
    const data = payload(await call('shopify_shop', {}));
    assert.equal(fake.requests[0]!.headers['x-shopify-access-token'], TOKEN);
    assert.equal(fake.requests[0]!.path, '/admin/api/' + SHOPIFY_API_VERSION + '/graphql.json');
    assert.equal(data.plan, 'Basic');
    assert.equal(data.ssl, true);
  });

  it('counts recent orders with fixed queries and variables', async () => {
    const { fake, call } = await setup([{ body: { data: {
      all: { count: 40, precision: 'EXACT' }, unfulfilled: { count: 3, precision: 'EXACT' }, unpaid: { count: 1, precision: 'EXACT' }, refunded: { count: 0, precision: 'EXACT' },
    } } }]);
    const data = payload(await call('shopify_order_counts', { days: 7 }));
    const sent = JSON.parse(fake.requests[0]!.body);
    assert.equal(sent.variables.all, 'created_at:>=2026-12-18');
    assert.equal(sent.variables.unfulfilled, 'created_at:>=2026-12-18 fulfillment_status:unfulfilled');
    assert.ok(!sent.query.includes('email') && !sent.query.includes('customer'));
    assert.equal(data.orders.count, 40);
    assert.equal(data.unfulfilled.count, 3);
    assert.match(errorText(await call('shopify_order_counts', { days: 91 })), /Invalid days/);
  });

  it('lists apps and reports GraphQL errors as fenced data', async () => {
    const { call } = await setup([
      { body: { data: { appInstallations: { nodes: [{ app: { title: 'Reviews', handle: 'reviews', developerName: 'Acme' } }] } } } },
      { body: { errors: [{ message: 'Access denied for appInstallations field.' }] } },
    ]);
    assert.equal(payload(await call('shopify_apps', {})).apps[0].title, 'Reviews');
    assert.match(errorText(await call('shopify_apps', {})), /Access denied/);
    for (const text of seen) assert.ok(!text.includes(TOKEN));
  });
});
