import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createLaunchDarklyApi, registerLaunchDarklyTools } from './index';

const TOKEN = fakeSecret('launchdarkly');
const ENV = { LAUNCHDARKLY_API_TOKEN: TOKEN, LAUNCHDARKLY_PROJECT: 'shop' };
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = ENV) {
  const fake = await startFake('/api/v2', replies);
  servers.push(fake);
  const api = createLaunchDarklyApi(env, { baseUrl: fake.baseUrl });
  const tools = captureTools((server) => registerLaunchDarklyTools(server, api, env));
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const FLAG = { key: 'new-checkout', name: 'New checkout', environments: { staging: { on: false }, production: { on: true } } };

describe('LaunchDarkly server', () => {
  it('talks to the fixed API host', async () => {
    const rec = urlRecorder();
    await createLaunchDarklyApi(ENV, { fetcher: rec.fetcher })('GET', '/flags/shop');
    assert.deepEqual(rec.urls, ['https://app.launchdarkly.com/api/v2/flags/shop']);
  });

  it('tags every tool: reads, a non-production write, production and roll back destructive', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.ld_toggle_flag, 'write');
    assert.equal(TOOL_RISKS.ld_toggle_flag_production, 'destructive');
    assert.equal(TOOL_RISKS.ld_rollback_flag, 'destructive');
  });

  it('lists flags with their state per environment, the token in the header only', async () => {
    const { fake, call } = await setup([{ body: { items: [FLAG] } }]);
    const flags = payload(await call('ld_list_flags', {}));
    assert.deepEqual(flags, [{ key: 'new-checkout', name: 'New checkout', environments: { staging: false, production: true } }]);
    assert.equal(fake.requests[0]!.path, '/api/v2/flags/shop');
    assert.equal(fake.requests[0]!.headers.authorization, TOKEN);
    assert.ok(!fake.requests[0]!.query.toString().includes(TOKEN));
  });

  it('toggles in staging with a JSON patch and reports the previous state', async () => {
    const { fake, call } = await setup([{ body: { key: 'staging', name: 'Staging' } }, { body: FLAG }, { body: {} }]);
    const out = payload(await call('ld_toggle_flag', { flag: 'new-checkout', environment: 'staging', on: true, reason: 'test the fix' }));
    assert.deepEqual(out, { vendor: 'LaunchDarkly', project: 'shop', flag: 'new-checkout', environment: 'staging', production: false, on: true, previous: false, reason: 'test the fix' });
    const patch = fake.requests[2]!;
    assert.equal(patch.method, 'PATCH');
    assert.equal(patch.path, '/api/v2/flags/shop/new-checkout');
    assert.deepEqual(JSON.parse(patch.body), { comment: 'test the fix', patch: [{ op: 'replace', path: '/environments/staging/on', value: true }] });
  });

  it('refuses production through the write tool and sends no change', async () => {
    const { fake, call } = await setup([{ body: { key: 'production', name: 'Production' } }]);
    const text = errorText(await call('ld_toggle_flag', { flag: 'new-checkout', environment: 'production', on: false }));
    assert.match(text, /production environment/);
    assert.equal(fake.requests.length, 1);
    assert.equal(fake.requests[0]!.method, 'GET');
  });

  it('refuses an environment whose display name says production, or one the operator lists', async () => {
    const named = await setup([{ body: { key: 'env-a', name: 'Live EU' } }]);
    assert.match(errorText(await named.call('ld_toggle_flag', { flag: 'f', environment: 'env-a', on: true })), /production/);
    const listed = await setup([{ body: { key: 'main', name: 'Main' } }], { ...ENV, FLAG_PRODUCTION_ENVIRONMENTS: 'main, other' });
    assert.match(errorText(await listed.call('ld_toggle_flag', { flag: 'f', environment: 'main', on: true })), /production/);
    assert.equal(listed.fake.requests.length, 1);
  });

  it('changes production only through the destructive tool, and rolls back by turning the flag off', async () => {
    const prod = await setup([{ body: { key: 'production', name: 'Production' } }, { body: FLAG }, { body: {} }]);
    const out = payload(await prod.call('ld_toggle_flag_production', { flag: 'new-checkout', environment: 'production', on: false }));
    assert.equal(out.production, true);
    assert.equal(out.previous, true);
    const back = await setup([{ body: { key: 'production', name: 'Production' } }, { body: FLAG }, { body: {} }]);
    const rolled = payload(await back.call('ld_rollback_flag', { flag: 'new-checkout', environment: 'production' }));
    assert.equal(rolled.on, false);
    assert.deepEqual(JSON.parse(back.fake.requests[2]!.body).patch[0].value, false);
  });

  it('names a missing token and sends nothing; refuses a key with a slash', async () => {
    const { fake, call } = await setup([], { LAUNCHDARKLY_PROJECT: 'shop' });
    assert.equal(errorText(await call('ld_list_flags', {})), 'LAUNCHDARKLY_API_TOKEN is not set.');
    assert.match(errorText(await call('ld_flag_state', { flag: 'a/b' })), /Invalid request/);
    assert.equal(fake.requests.length, 0);
  });
});
