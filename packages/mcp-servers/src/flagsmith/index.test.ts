import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createFlagsmithApi, registerFlagsmithTools } from './index';

const KEY = fakeSecret('flagsmith');
const ENV = { FLAGSMITH_API_KEY: KEY, FLAGSMITH_PROJECT: '12' };
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = ENV) {
  const fake = await startFake('/api/v1', replies);
  servers.push(fake);
  const api = createFlagsmithApi(env, { baseUrl: fake.baseUrl });
  const tools = captureTools((server) => registerFlagsmithTools(server, api, env));
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const ENVIRONMENTS: FakeRoute = { body: { results: [{ api_key: 'envDev1', name: 'Development' }, { api_key: 'envProd1', name: 'Production' }] } };
const FEATURES: FakeRoute = { body: { results: [{ id: 7, name: 'banner', description: 'Promo banner' }] } };
const stateOf = (enabled: boolean): FakeRoute => ({ body: { results: [{ id: 70, feature: 7, enabled, feature_segment: null, identity: null }] } });

describe('Flagsmith server', () => {
  it('uses the SaaS API by default and a self-hosted https URL when set', async () => {
    const rec = urlRecorder();
    await createFlagsmithApi(ENV, { fetcher: rec.fetcher })('GET', '/projects/12/features/');
    await createFlagsmithApi({ ...ENV, FLAGSMITH_API_URL: 'https://fs.example.com/' }, { fetcher: rec.fetcher })('GET', '/projects/12/features/');
    assert.deepEqual(rec.urls, ['https://api.flagsmith.com/api/v1/projects/12/features/', 'https://fs.example.com/api/v1/projects/12/features/']);
    assert.throws(() => createFlagsmithApi({ ...ENV, FLAGSMITH_API_URL: 'ftp://fs.example.com' }), /must use https/);
  });

  it('tags every tool', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
  });

  it('toggles in development by the environment key, Api-Key auth', async () => {
    const { fake, call } = await setup([ENVIRONMENTS, FEATURES, ENVIRONMENTS, stateOf(false), stateOf(true), FEATURES, stateOf(false), { body: {} }]);
    const out = payload(await call('flagsmith_toggle_flag', { flag: 'banner', environment: 'envDev1', on: true }));
    assert.equal(out.previous, false);
    const patch = fake.requests[fake.requests.length - 1]!;
    assert.equal(patch.method, 'PATCH');
    assert.equal(patch.path, '/api/v1/environments/envDev1/featurestates/70/');
    assert.deepEqual(JSON.parse(patch.body), { enabled: true });
    assert.equal(patch.headers.authorization, 'Api-Key ' + KEY);
  });

  it('refuses the environment named Production through the write tool', async () => {
    const { fake, call } = await setup([ENVIRONMENTS]);
    assert.match(errorText(await call('flagsmith_toggle_flag', { flag: 'banner', environment: 'envProd1', on: true })), /production/);
    assert.equal(fake.requests.length, 1);
  });

  it('needs a numeric project id', async () => {
    const { fake, call } = await setup([], { FLAGSMITH_API_KEY: KEY, FLAGSMITH_PROJECT: 'shop' });
    assert.match(errorText(await call('flagsmith_list_flags', {})), /numeric project id/);
    assert.equal(fake.requests.length, 0);
  });
});
