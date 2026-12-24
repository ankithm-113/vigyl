import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { BillingManager, type BillingOptions } from './billing';

// Month 16: an MSP client licence carries its org and branding, and any
// licence may list paid plugins it bought. The daemon keeps both from the
// validation reply and drops a malformed value rather than the plan.
const KEY = 'fixture-client_ab12';
const BRANDING = { display_name: 'Acme Ops', logo_url: 'https://cdn.example.test/acme.png', accent_color: '#ff6600' };
const CLIENT = {
  valid: true, plan: 'team', validUntil: '2028-01-01T00:00:00Z', seats: 5,
  org: { id: 'org_AAAAAAAAAAAAAAAA', name: 'Acme Ops' }, branding: BRANDING, plugins: ['splunk'],
};
let stateDir: string;
let date: Date;

function manager(reply: unknown | (() => unknown), overrides: Partial<BillingOptions> = {}): BillingManager {
  return new BillingManager({
    stateDir, billingUrl: 'https://billing.example', now: () => date,
    fetch: async () => Response.json(typeof reply === 'function' ? (reply as () => unknown)() : reply), ...overrides,
  });
}

beforeEach(() => {
  stateDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m16-billing-')), '.vigyl');
  date = new Date('2026-12-25T12:00:00Z');
});
afterEach(() => fs.rmSync(path.dirname(stateDir), { recursive: true, force: true }));

describe('MSP branding and bought plugins from the licence reply', () => {
  it('stores the branding and plugins, keeps them across a restart, and drops them when the plan lapses', async () => {
    const billing = manager(CLIENT);
    assert.equal(billing.branding(), undefined);
    assert.equal((await billing.activateLicense(KEY)).success, true);
    assert.deepEqual(billing.branding(), BRANDING);
    assert.deepEqual(billing.purchasedPlugins(), ['splunk']);
    assert.equal(billing.seatLimit(), 5);

    const restarted = manager({ valid: false });
    await restarted.init();
    assert.deepEqual(restarted.branding(), BRANDING);
    assert.deepEqual(restarted.purchasedPlugins(), ['splunk']);

    date = new Date('2028-01-02T00:00:00Z');
    assert.equal(restarted.branding(), undefined);
    assert.deepEqual(restarted.purchasedPlugins(), []);
  });

  it('a malformed branding or plugin list is dropped; the licence itself still works', async () => {
    for (const bad of [
      { branding: { display_name: 'Acme', logo_url: 'http://cdn.example.test/a.png' } },
      { branding: { display_name: 'Acme', accent_color: 'orange' } },
      { branding: { display_name: 'bell' + String.fromCharCode(7) } },
      { branding: 'Acme' },
    ]) {
      fs.rmSync(stateDir, { recursive: true, force: true });
      const billing = manager({ ...CLIENT, ...bad });
      assert.equal((await billing.activateLicense(KEY)).success, true, JSON.stringify(bad));
      assert.equal(billing.branding(), undefined);
      assert.equal(billing.getUsageSummary().plan, 'team');
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
    const billing = manager({ ...CLIENT, plugins: ['Bad Name'] });
    assert.equal((await billing.activateLicense(KEY)).success, true);
    assert.deepEqual(billing.purchasedPlugins(), []);
    assert.deepEqual(billing.branding(), BRANDING);
  });

  it('an ordinary licence has no branding and no plugins', async () => {
    const billing = manager({ valid: true, plan: 'pro', validUntil: '2028-01-01T00:00:00Z' });
    assert.equal((await billing.activateLicense(KEY)).success, true);
    assert.equal(billing.branding(), undefined);
    assert.deepEqual(billing.purchasedPlugins(), []);
  });

  it('refresh() asks the billing server now, past the day-long cache', async () => {
    let reply: unknown = { ...CLIENT, plugins: [] };
    const billing = manager(() => reply);
    assert.equal(await billing.refresh(), 'none');
    await billing.activateLicense(KEY);
    assert.deepEqual(billing.purchasedPlugins(), []);
    reply = CLIENT;
    assert.equal(await billing.refresh(), 'valid');
    assert.deepEqual(billing.purchasedPlugins(), ['splunk']);
    const offline = manager(CLIENT, { fetch: async () => { throw new TypeError('offline'); } });
    await offline.init();
    assert.equal(await offline.refresh(), 'unavailable');
    reply = { valid: false };
    assert.equal(await billing.refresh(), 'invalid');
    assert.equal(billing.getUsageSummary().plan, 'free');
    assert.equal(fs.existsSync(path.join(stateDir, 'license.key')), false);
  });

  it('pluginCheckout() returns only an https Checkout link and plain reasons otherwise', async () => {
    const sent: unknown[] = [];
    let status = 200;
    let body: unknown = { url: 'https://checkout.example.test/s' };
    const billing = manager(CLIENT, { fetch: async (url, init) => {
      sent.push({ url: String(url), body: init?.body });
      return url.toString().endsWith('/license/validate') ? Response.json(CLIENT) : Response.json(body, { status });
    } });
    assert.deepEqual(await billing.pluginCheckout('splunk'), { ok: false,
      message: 'Activate a licence first: vigyl license activate <key>' });
    await billing.activateLicense(KEY);
    assert.deepEqual(await billing.pluginCheckout('splunk'), { ok: true, url: 'https://checkout.example.test/s' });
    assert.deepEqual(sent.at(-1), { url: 'https://billing.example/checkout/plugin', body: JSON.stringify({ plugin: 'splunk', key: KEY }) });
    body = { url: 'http://checkout.example.test/s' };
    assert.equal((await billing.pluginCheckout('splunk')).ok, false);
    for (const [code, pattern] of [[409, /already/], [403, /not valid/], [404, /sells no plugins/], [502, /Try again/]] as const) {
      status = code;
      body = { error: 'x' };
      const result = await billing.pluginCheckout('splunk');
      assert.ok(!result.ok && pattern.test(result.message), String(code));
    }
  });
});
