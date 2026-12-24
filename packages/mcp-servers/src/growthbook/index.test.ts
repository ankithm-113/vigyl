import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createGrowthbookApi, registerGrowthbookTools } from './index';

const KEY = fakeSecret('growthbook');
const ENV = { GROWTHBOOK_API_KEY: KEY };
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = ENV) {
  const fake = await startFake('/api/v1', replies);
  servers.push(fake);
  const api = createGrowthbookApi(env, { baseUrl: fake.baseUrl });
  const tools = captureTools((server) => registerGrowthbookTools(server, api, env));
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const FEATURE = { feature: { id: 'pricing-v2', description: '', environments: { dev: { enabled: true }, production: { enabled: false } } } };
const ENVIRONMENTS = { body: { environments: [{ id: 'dev', description: 'Development' }, { id: 'production', description: 'Production' }] } };

describe('GrowthBook server', () => {
  it('uses GrowthBook Cloud by default and a self-hosted https URL when set', async () => {
    const rec = urlRecorder();
    await createGrowthbookApi(ENV, { fetcher: rec.fetcher })('GET', '/features');
    await createGrowthbookApi({ ...ENV, GROWTHBOOK_API_URL: 'https://gb.example.com' }, { fetcher: rec.fetcher })('GET', '/features');
    assert.deepEqual(rec.urls, ['https://api.growthbook.io/api/v1/features', 'https://gb.example.com/api/v1/features']);
    assert.throws(() => createGrowthbookApi({ ...ENV, GROWTHBOOK_API_URL: 'http://gb.example.com' }), /must use https/);
  });

  it('tags every tool', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
  });

  it('toggles in dev with the reason, bearer auth', async () => {
    const { fake, call } = await setup([ENVIRONMENTS, { body: FEATURE }, { body: {} }]);
    const out = payload(await call('gb_toggle_flag', { flag: 'pricing-v2', environment: 'dev', on: false, reason: 'flaky' }));
    assert.equal(out.previous, true);
    const req = fake.requests[2]!;
    assert.equal(req.path, '/api/v1/features/pricing-v2/toggle');
    assert.deepEqual(JSON.parse(req.body), { environments: { dev: false }, reason: 'flaky' });
    assert.equal(req.headers.authorization, 'Bearer ' + KEY);
  });

  it('refuses production through the write tool', async () => {
    const { fake, call } = await setup([ENVIRONMENTS]);
    assert.match(errorText(await call('gb_toggle_flag', { flag: 'pricing-v2', environment: 'production', on: true })), /production/);
    assert.equal(fake.requests.length, 1);
  });

  it('turns production on through the destructive tool', async () => {
    const { fake, call } = await setup([ENVIRONMENTS, { body: FEATURE }, { body: {} }]);
    assert.equal(payload(await call('gb_toggle_flag_production', { flag: 'pricing-v2', environment: 'production', on: true })).production, true);
    assert.deepEqual(JSON.parse(fake.requests[2]!.body), { environments: { production: true } });
  });
});
