import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createUnleashApi, registerUnleashTools } from './index';

const TOKEN = fakeSecret('unleash');
const ENV = { UNLEASH_API_TOKEN: TOKEN, UNLEASH_URL: 'https://flags.example.com/unleash/' };
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = ENV) {
  const fake = await startFake('/api/admin', replies);
  servers.push(fake);
  const api = createUnleashApi(env, { baseUrl: fake.baseUrl });
  const tools = captureTools((server) => registerUnleashTools(server, api, env));
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const FEATURE = { name: 'dark-mode', description: 'Dark UI', environments: [{ name: 'development', enabled: true }, { name: 'production', enabled: false }] };

describe('Unleash server', () => {
  it('uses the self-hosted URL, https only', async () => {
    const rec = urlRecorder();
    await createUnleashApi(ENV, { fetcher: rec.fetcher })('GET', '/projects/default/features');
    assert.deepEqual(rec.urls, ['https://flags.example.com/unleash/api/admin/projects/default/features']);
    assert.throws(() => createUnleashApi({ ...ENV, UNLEASH_URL: 'http://flags.example.com' }), /UNLEASH_URL must use https/);
    assert.throws(() => createUnleashApi({ UNLEASH_API_TOKEN: TOKEN }), /UNLEASH_URL is not set/);
  });

  it('tags every tool', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
  });

  it('reads a flag per environment in the default project', async () => {
    const { fake, call } = await setup([{ body: FEATURE }]);
    assert.deepEqual(payload(await call('unleash_flag_state', { flag: 'dark-mode' })).environments, { development: true, production: false });
    assert.equal(fake.requests[0]!.path, '/api/admin/projects/default/features/dark-mode');
    assert.equal(fake.requests[0]!.headers.authorization, TOKEN);
  });

  it('turns a flag on in development', async () => {
    const { fake, call } = await setup([{ body: { name: 'development', type: 'development' } }, { body: FEATURE }, { body: {} }]);
    const out = payload(await call('unleash_toggle_flag', { flag: 'dark-mode', environment: 'development', on: false }));
    assert.equal(out.previous, true);
    assert.equal(fake.requests[2]!.method, 'POST');
    assert.equal(fake.requests[2]!.path, '/api/admin/projects/default/features/dark-mode/environments/development/off');
  });

  it('refuses an environment of type production through the write tool', async () => {
    const { fake, call } = await setup([{ body: { name: 'eu-main', type: 'production' } }]);
    assert.match(errorText(await call('unleash_toggle_flag', { flag: 'dark-mode', environment: 'eu-main', on: true })), /production/);
    assert.equal(fake.requests.length, 1);
  });

  it('rolls back in production through the destructive tool', async () => {
    const { fake, call } = await setup([{ body: { name: 'production', type: 'production' } }, { body: FEATURE }, { body: {} }]);
    assert.equal(payload(await call('unleash_rollback_flag', { flag: 'dark-mode', environment: 'production' })).on, false);
    assert.ok(fake.requests[2]!.path.endsWith('/environments/production/off'));
  });
});
