import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPlan, formatUptime, parseServerInfo } from './serverInfo';
import { sampleServer as sample } from './serverInfo.fixture';

test('parses the server snapshot and the inclusive limits', () => {
  assert.deepEqual(parseServerInfo(sample), sample);
  const max = {
    ...sample, name: 'n'.repeat(255), platform: 'p'.repeat(32), arch: 'a'.repeat(32), version: 'v'.repeat(32),
    model: { provider: 'anthropic', name: 'm'.repeat(100) }, uptimeSeconds: 0,
    startedAt: '2026-12-23T12:30:00+05:30', integrations: Array(50).fill('i'.repeat(64)),
    plan: { tier: 'team', used: 0, limit: null },
  };
  assert.deepEqual(parseServerInfo(max), max);
  const enterprise = { ...sample, plan: { tier: 'enterprise', used: 301, limit: null } };
  assert.deepEqual(parseServerInfo(enterprise), enterprise);
  assert.equal(parseServerInfo({ ...sample, plan: { ...sample.plan, tier: 'enterprise' } }), null);
  const min = { ...sample, integrations: [], plan: { tier: 'pro', used: 0, limit: 1 } };
  assert.deepEqual(parseServerInfo(min), min);
});

test('rejects missing, mistyped or extra fields at every object level', () => {
  for (const value of [null, [], 'server_info', false]) assert.equal(parseServerInfo(value), null);
  function check(fields: object, wrap: (changed: object) => object) {
    for (const key of Object.keys(fields)) {
      const changed: Record<string, unknown> = { ...fields };
      delete changed[key];
      assert.equal(parseServerInfo(wrap(changed)), null, 'missing ' + key);
      changed[key] = {};
      assert.equal(parseServerInfo(wrap(changed)), null, 'wrong type for ' + key);
    }
    assert.equal(parseServerInfo(wrap({ ...fields, extra: false })), null);
  }
  check(sample, value => value);
  for (const key of ['model', 'agents', 'dashboard', 'plan'] as const) {
    check(sample[key], value => ({ ...sample, [key]: value }));
  }
});

test('rejects other statuses, malformed server ids and invalid dates', () => {
  assert.equal(parseServerInfo({ ...sample, status: 'team' }), null);
  for (const serverId of ['srv_', sample.serverId.slice(1), sample.serverId + '0', 'srv_' + 'A'.repeat(16), 'srv_' + 'g'.repeat(16)]) {
    assert.equal(parseServerInfo({ ...sample, serverId }), null);
  }
  for (const startedAt of ['yesterday', '12/23/2026', '2026-02-30T07:00:00Z', '2026-12-23T26:00:00Z']) {
    assert.equal(parseServerInfo({ ...sample, startedAt }), null);
  }
});

test('rejects invalid counts, tiers and model providers', () => {
  for (const count of [-1, 1.5, '1', Infinity, NaN]) {
    assert.equal(parseServerInfo({ ...sample, uptimeSeconds: count }), null);
    assert.equal(parseServerInfo({ ...sample, plan: { ...sample.plan, used: count } }), null);
    assert.equal(parseServerInfo({ ...sample, plan: { ...sample.plan, limit: count } }), null);
  }
  assert.equal(parseServerInfo({ ...sample, plan: { ...sample.plan, limit: 0 } }), null);
  assert.equal(parseServerInfo({ ...sample, plan: { ...sample.plan, tier: 'other' } }), null);
  assert.equal(parseServerInfo({ ...sample, model: { ...sample.model, provider: 'other' } }), null);
});

test('bounds all names, agent states and integration entries', () => {
  for (const [key, length] of Object.entries({ name: 255, platform: 32, arch: 32, version: 32 })) {
    for (const value of ['', 'a'.repeat(length + 1)]) assert.equal(parseServerInfo({ ...sample, [key]: value }), null);
  }
  for (const name of ['', 'a'.repeat(101)]) assert.equal(parseServerInfo({ ...sample, model: { ...sample.model, name } }), null);
  for (const key of Object.keys(sample.agents)) {
    for (const state of ['', 'a'.repeat(65)]) {
      assert.equal(parseServerInfo({ ...sample, agents: { ...sample.agents, [key]: state } }), null);
    }
  }
  for (const integrations of [[''], [false], ['a'.repeat(65)], Array(51).fill('github'), Array(1)]) {
    assert.equal(parseServerInfo({ ...sample, integrations }), null);
  }
});

test('formats uptime and monthly usage', () => {
  assert.equal(formatUptime(0), '0 s');
  assert.equal(formatUptime(60), '1 min');
  assert.equal(formatUptime(3600), '1 h 0 min');
  assert.equal(formatUptime(sample.uptimeSeconds + 59), '3 h 12 min');
  assert.equal(formatPlan(sample.plan), '12 / 100 commands this month');
  assert.equal(formatPlan({ tier: 'pro', used: 300, limit: null }), 'Unlimited');
});
