import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createGatewayDeps, maskKey, registerGatewayTools } from './index';

const MASTER = fakeSecret('litellm-master');
const PORTKEY = fakeSecret('portkey');
const APP_KEY = fakeSecret('app-virtual-key');
const PROVIDER_KEY = fakeSecret('provider-credential');
const HASHED = createHash('sha256').update(APP_KEY).digest('hex');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = {}) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const hooks = { baseUrl: fake.baseUrl };
  const deps = createGatewayDeps({ LITELLM_URL: 'https://litellm.example', LITELLM_MASTER_KEY: MASTER, PORTKEY_API_KEY: PORTKEY, ...env }, { litellm: hooks, portkey: hooks });
  const tools = captureTools((server) => registerGatewayTools(server, deps), seen);
  return { fake, tools, call: (n: string, args: unknown) => tools.get(n)!.call(args) };
}

const deployments = {
  data: [
    { model_name: 'chat', litellm_params: { model: 'openai/gpt-x', weight: 9, api_key: PROVIDER_KEY, api_base: 'https://p.example' }, model_info: { id: 'dep-old' } },
    { model_name: 'chat', litellm_params: { model: 'anthropic/claude-y', weight: 1, api_key: PROVIDER_KEY }, model_info: { id: 'dep-new' } },
    { model_name: 'embed', litellm_params: { model: 'openai/emb' }, model_info: { id: 'dep-emb' } },
  ],
};

describe('aigateway server', () => {
  it('declares a risk for every tool: changes are writes, revoke is destructive', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.aigateway_revoke_key, 'destructive');
    for (const n of ['aigateway_set_budget', 'aigateway_set_rate_limit', 'aigateway_set_failover', 'aigateway_set_weights']) assert.equal(TOOL_RISKS[n], 'write', n);
  });

  it('masks every key to its last four characters', () => {
    assert.equal(maskKey(APP_KEY), '****' + APP_KEY.slice(-4));
    assert.equal(maskKey('short'), '****');
    assert.equal(maskKey(undefined), null);
  });

  it('lists LiteLLM keys masked, with the master key only in the header', async () => {
    const { fake, call } = await setup([{ body: { keys: [{ token: HASHED, key_name: APP_KEY, key_alias: 'web', spend: 12.5, max_budget: 13, rpm_limit: 60 }, { token: APP_KEY, key_alias: 'legacy' }], total_count: 2 } }]);
    const data = payload(await call('aigateway_keys', { backend: 'litellm' }));
    assert.equal(data.keys[0].key_id, HASHED);
    assert.equal(data.keys[0].key, '****' + APP_KEY.slice(-4));
    assert.equal(data.keys[1].key_id, null, 'an unhashed token is never used as an id');
    assert.equal(fake.requests[0]!.headers.authorization, 'Bearer ' + MASTER);
    assert.equal(fake.requests[0]!.query.get('return_full_object'), 'true');
  });

  it('deployments never carry provider keys or URLs', async () => {
    const { call } = await setup([{ body: deployments }]);
    const data = payload(await call('aigateway_models', { model_group: 'chat' }));
    assert.deepEqual(data.deployments.map((d: { deployment_id: string; weight: number }) => [d.deployment_id, d.weight]), [['dep-old', 9], ['dep-new', 1]]);
    const text = JSON.stringify(data);
    assert.equal(text.includes(PROVIDER_KEY) || text.includes('p.example'), false);
  });

  it('set weights checks every deployment belongs to the group and returns the previous weights', async () => {
    const { fake, call } = await setup([{ body: deployments }, { body: deployments }, { body: {} }, { body: {} }]);
    assert.match(errorText(await call('aigateway_set_weights', { model_group: 'chat', weights: { 'dep-emb': 5 } })), /Not deployments of chat/);
    const data = payload(await call('aigateway_set_weights', { model_group: 'chat', weights: { 'dep-old': 7, 'dep-new': 3 } }));
    assert.deepEqual(data.previous, { 'dep-old': 9, 'dep-new': 1 });
    assert.deepEqual(fake.requests.slice(2).map((r) => r.method + ' ' + r.path), ['PATCH /model/dep-old/update', 'PATCH /model/dep-new/update']);
    assert.deepEqual(JSON.parse(fake.requests[2]!.body), { litellm_params: { weight: 7 } });
  });

  it('refuses all-zero weights', async () => {
    const { fake, call } = await setup([{ body: deployments }]);
    assert.match(errorText(await call('aigateway_set_weights', { model_group: 'chat', weights: { 'dep-old': 0, 'dep-new': 0 } })), /weight 0/);
    assert.equal(fake.requests.length, 1);
  });

  it('budgets and limits take the hashed id, never a key', async () => {
    const { fake, call } = await setup([{ body: { token: HASHED, max_budget: 50 } }, { body: { token: HASHED, rpm_limit: 10 } }]);
    assert.match(errorText(await call('aigateway_set_budget', { backend: 'litellm', key_id: APP_KEY, max_budget: 50 })), /hashed key id/);
    assert.equal(payload(await call('aigateway_set_budget', { backend: 'litellm', key_id: HASHED, max_budget: 50, budget_duration: '30d' })).max_budget, 50);
    assert.deepEqual(JSON.parse(fake.requests[0]!.body), { key: HASHED, max_budget: 50, budget_duration: '30d' });
    assert.equal(payload(await call('aigateway_set_rate_limit', { backend: 'litellm', key_id: HASHED, rpm: 10 })).rpm_limit, 10);
    assert.deepEqual(JSON.parse(fake.requests[1]!.body), { key: HASHED, rpm_limit: 10 });
  });

  it('LiteLLM failover reads and changes one group, reporting the previous order', async () => {
    const { fake, call } = await setup([{ body: { model: 'chat', fallback_models: ['chat-b'] } }, { body: { model: 'chat', fallback_models: ['chat-b'] } }, { body: {} }]);
    assert.deepEqual(payload(await call('aigateway_failover', { backend: 'litellm', model_group: 'chat' })).fallbacks, ['chat-b']);
    assert.match(errorText(await call('aigateway_set_failover', { backend: 'litellm', model_group: 'chat', order: ['chat'] })), /itself/);
    const data = payload(await call('aigateway_set_failover', { backend: 'litellm', model_group: 'chat', order: ['chat-c', 'chat-b'] }));
    assert.deepEqual(data.previous, ['chat-b']);
    assert.deepEqual(JSON.parse(fake.requests[2]!.body), { model: 'chat', fallback_models: ['chat-c', 'chat-b'], fallback_type: 'general' });
  });

  it('Portkey failover reorders the targets of a fallback config only', async () => {
    const config = { strategy: { mode: 'fallback' }, targets: [{ virtual_key: 'openai-prod' }, { virtual_key: 'anthropic-prod' }] };
    const { fake, call } = await setup([{ body: { config: JSON.stringify(config) } }, { body: { config } }, { body: {} }]);
    assert.match(errorText(await call('aigateway_set_failover', { backend: 'portkey', config: 'main', order: ['openai-prod'] })), /every current target/);
    const data = payload(await call('aigateway_set_failover', { backend: 'portkey', config: 'main', order: ['anthropic-prod', 'openai-prod'] }));
    assert.deepEqual(data.previous, ['openai-prod', 'anthropic-prod']);
    const sent = JSON.parse(fake.requests[2]!.body);
    assert.deepEqual(sent.config.targets.map((t: { virtual_key: string }) => t.virtual_key), ['anthropic-prod', 'openai-prod']);
    assert.equal(fake.requests[2]!.headers['x-portkey-api-key'], PORTKEY);
  });

  it('a revoke needs confirm to repeat the id', async () => {
    const { fake, call } = await setup([{ body: {} }]);
    assert.match(errorText(await call('aigateway_revoke_key', { backend: 'litellm', key_id: HASHED, confirm: 'x' })), /confirm must repeat/);
    assert.equal(fake.requests.length, 0);
    assert.equal(payload(await call('aigateway_revoke_key', { backend: 'litellm', key_id: HASHED, confirm: HASHED })).revoked, true);
    assert.deepEqual(JSON.parse(fake.requests[0]!.body), { keys: [HASHED] });
  });

  it('health does not call the paid /health endpoint', async () => {
    const { fake, call } = await setup([{ body: { status: 'healthy', db: 'connected', litellm_version: '1.115.0' } }, { body: deployments }]);
    const data = payload(await call('aigateway_health', { backend: 'litellm' }));
    assert.equal(data.model_groups.chat, 2);
    assert.deepEqual(data.single_deployment_groups, ['embed']);
    assert.deepEqual(fake.requests.map((r) => r.path), ['/health/readiness', '/model/info']);
  });

  it('never puts the master key, an app key or a provider key in any result', () => {
    assert.ok(seen.length > 10);
    for (const text of seen) for (const s of [MASTER, PORTKEY, APP_KEY, PROVIDER_KEY]) assert.equal(text.includes(s), false);
  });
});
