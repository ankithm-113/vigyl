import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkBearer, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createHomeAssistantApi, parseAllowedDomains, registerHomeAssistantTools } from './index';

const TOKEN = fakeSecret('ha');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], extra: Record<string, string | undefined> = {}) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const env = { HA_URL: fake.baseUrl, HA_ALLOW_PRIVATE_HTTP: 'true', HA_TOKEN: TOKEN, ...extra };
  const tools = captureTools((server) => registerHomeAssistantTools(server, createHomeAssistantApi(env)), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const turnOn = (domain: string, entity: string, data?: unknown) => ({ domain, service: 'turn_on', entity_ids: [entity], ...(data ? { data } : {}) });

describe('Home Assistant server', () => {
  it('declares a risk for every tool; a service call is a write', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.ha_call_service, 'write');
  });

  it('lists states by domain and reads one entity history', async () => {
    const { fake, call } = await setup([
      { body: [{ entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen' } }, { entity_id: 'sensor.temp', state: '21', attributes: { unit_of_measurement: 'C' } }] },
      { body: [[{ state: 'off', last_changed: 'a' }, { state: 'on', last_changed: 'b' }]] },
    ]);
    const states = payload(await call('ha_states', { domain: 'light' }));
    assert.deepEqual(states.states.map((s: { entity_id: string }) => s.entity_id), ['light.kitchen']);
    checkBearer(fake.requests[0]!, TOKEN);
    assert.equal(fake.requests[0]!.path, '/api/states');
    const history = payload(await call('ha_history', { entity_id: 'light.kitchen', hours: 2 }));
    assert.equal(history.points.length, 2);
    assert.ok(fake.requests[1]!.path.startsWith('/api/history/period/'));
    assert.equal(fake.requests[1]!.query.get('filter_entity_id'), 'light.kitchen');
    assert.equal((await call('ha_history', { entity_id: 'light.kitchen', hours: 25 })).isError, true);
  });

  it('calls a light service with the entities as the only target', async () => {
    const { fake, call } = await setup([{ body: [{ entity_id: 'light.kitchen', state: 'on' }] }]);
    const data = payload(await call('ha_call_service', turnOn('light', 'light.kitchen', { brightness_pct: 40 })));
    assert.equal(data.changed[0].state, 'on');
    assert.equal(fake.requests[0]!.path, '/api/services/light/turn_on');
    assert.deepEqual(JSON.parse(fake.requests[0]!.body), { brightness_pct: 40, entity_id: ['light.kitchen'] });
  });

  it('refuses locks, alarms and unlisted domains before sending, and honours a custom list', async () => {
    const { fake, call } = await setup();
    assert.match(errorText(await call('ha_call_service', { domain: 'lock', service: 'unlock', entity_ids: ['lock.front_door'] })), /open doors.*explicitly/);
    assert.match(errorText(await call('ha_call_service', { domain: 'alarm_control_panel', service: 'alarm_disarm', entity_ids: ['alarm_control_panel.home'] })), /explicitly/);
    assert.match(errorText(await call('ha_call_service', turnOn('cover', 'cover.garage'))), /not in HA_ALLOWED_DOMAINS/);
    assert.match(errorText(await call('ha_call_service', turnOn('homeassistant', 'lock.front_door'))), /not in HA_ALLOWED_DOMAINS/);
    // A light call cannot reach a lock through its entity list or through data targets.
    assert.match(errorText(await call('ha_call_service', turnOn('light', 'lock.front_door'))), /not a light entity/);
    assert.match(errorText(await call('ha_call_service', turnOn('light', 'light.kitchen', { area_id: 'hall' }))), /entity_ids only/);
    assert.equal((await call('ha_call_service', turnOn('light', 'light.kitchen', { nested: { a: 1 } }))).isError, true);
    assert.equal(fake.requests.length, 0);

    const custom = await setup([{ body: [] }], { HA_ALLOWED_DOMAINS: 'lock, Climate' });
    payload(await custom.call('ha_call_service', { domain: 'lock', service: 'lock', entity_ids: ['lock.front_door'] }));
    assert.match(errorText(await custom.call('ha_call_service', turnOn('light', 'light.kitchen'))), /allowed: lock, climate/);
    assert.equal(custom.fake.requests.length, 1);
  });

  it('parses the allow-list strictly', () => {
    assert.deepEqual(parseAllowedDomains(undefined).domains, ['light', 'switch']);
    assert.deepEqual(parseAllowedDomains(' ').domains, ['light', 'switch']);
    assert.deepEqual(parseAllowedDomains('fan,fan,light').domains, ['fan', 'light']);
    assert.ok(parseAllowedDomains('light;lock').error);
  });

  it('a malformed allow-list, a missing token or http without the opt-in fail before sending', async () => {
    const a = await setup([], { HA_ALLOWED_DOMAINS: 'light lock' });
    assert.match(errorText(await a.call('ha_states', {})), /HA_ALLOWED_DOMAINS is a comma-separated list/);
    const b = await setup([], { HA_TOKEN: undefined });
    assert.equal(errorText(await b.call('ha_states', {})), 'HA_TOKEN is not set.');
    const c = await setup([], { HA_ALLOW_PRIVATE_HTTP: undefined });
    assert.match(errorText(await c.call('ha_states', {})), /HA_URL must use https/);
    assert.equal(a.fake.requests.length + b.fake.requests.length + c.fake.requests.length, 0);
  });

  it('never puts the token in any result', () => {
    assert.ok(seen.length > 10);
    for (const text of seen) assert.ok(!text.includes(TOKEN));
  });
});
