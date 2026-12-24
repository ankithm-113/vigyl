import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkBearer, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { FENCE_CLOSE } from '../shared/untrusted';
import { TOOL_RISKS, createBetterStackApi, registerBetterStackTools } from './index';

const TOKEN = fakeSecret('betterstack');
const NOW = Date.parse('2026-12-24T12:00:00Z');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = { BETTERSTACK_TOKEN: TOKEN }, timeoutMs?: number) {
  const fake = await startFake('/api/v2', replies);
  servers.push(fake);
  const api = createBetterStackApi(env, { baseUrl: fake.baseUrl, timeoutMs });
  const tools = captureTools((server) => registerBetterStackTools(server, api, () => NOW), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const monitor = (id: string, status: string) => ({ id, type: 'monitor', attributes: { url: 'https://' + id + '.example.com', pronounceable_name: 'Site ' + id,
  monitor_type: 'status', status, paused: status === 'paused', last_checked_at: '2026-12-24T11:59:00Z', check_frequency: 60,
  phone: 'private-number' } });

describe('Better Stack server', () => {
  it('uses the fixed uptime.betterstack.com host and has only read tools', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.ok(Object.values(TOOL_RISKS).every((r) => r === 'read'));
    const rec = urlRecorder();
    await createBetterStackApi({ BETTERSTACK_TOKEN: TOKEN }, { fetcher: rec.fetcher })('GET', '/monitors');
    assert.equal(rec.urls[0], 'https://uptime.betterstack.com/api/v2/monitors');
  });

  it('names the missing token and sends nothing', async () => {
    const { fake, call } = await setup([], {});
    assert.equal(errorText(await call('bs_monitors', {})), 'BETTERSTACK_TOKEN is not set.');
    assert.equal(fake.requests.length, 0);
  });

  it('lists monitors with their status and filters by status', async () => {
    const list = { data: [monitor('a', 'up'), monitor('b', 'down'), monitor('c', 'paused')] };
    const { fake, call } = await setup([{ body: list }, { body: list }]);
    const all = payload(await call('bs_monitors', { limit: 2 }));
    checkBearer(fake.requests[0]!, TOKEN);
    assert.equal(fake.requests[0]!.path, '/api/v2/monitors');
    assert.equal(fake.requests[0]!.query.get('per_page'), '2');
    assert.equal(all.length, 2);
    assert.deepEqual(all[0], { id: 'a', name: 'Site a', url: 'https://a.example.com', type: 'status', status: 'up', paused: false,
      last_checked_at: '2026-12-24T11:59:00Z', check_frequency_s: 60 });
    const down = payload(await call('bs_monitors', { status: 'down' }));
    assert.equal(fake.requests[1]!.query.get('per_page'), '100');
    assert.deepEqual(down.map((m: { id: string }) => m.id), ['b']);
    assert.ok(!JSON.stringify(all).includes('private-number'));
  });

  it('lists only unresolved incidents of the last 30 days, newest first, fenced', async () => {
    const incidents = { data: [
      { id: '1', attributes: { name: 'API down', url: 'https://api.example.com', cause: 'Status 503 ' + FENCE_CLOSE, status: 'Started',
        started_at: '2026-12-23T10:00:00Z', resolved_at: null } },
      { id: '2', attributes: { name: 'Old', started_at: '2026-12-20T10:00:00Z', resolved_at: '2026-12-20T11:00:00Z' } },
      { id: '3', attributes: { name: 'Web slow', status: 'Acknowledged', started_at: '2026-12-24T09:00:00Z', acknowledged_at: '2026-12-24T09:05:00Z' } },
    ] };
    const { fake, call } = await setup([{ body: incidents }]);
    const result = await call('bs_incidents', {});
    assert.equal(result.content[0]!.text.split(FENCE_CLOSE).length, 2);
    const data = payload(result);
    const q = fake.requests[0]!.query;
    assert.equal(fake.requests[0]!.path, '/api/v2/incidents');
    assert.equal(q.get('from'), '2026-11-24');
    assert.equal(q.get('to'), '2026-12-24');
    assert.equal(q.get('resolved'), 'false');
    assert.deepEqual(data.map((i: { id: string }) => i.id), ['3', '1']);
    assert.equal(data[0].acknowledged_at, '2026-12-24T09:05:00Z');
  });

  it('validates filters before any request', async () => {
    const { fake, call } = await setup();
    for (const args of [{ status: 'DOWN' }, { status: 'broken' }, { limit: 0 }, { limit: 101 }]) {
      assert.equal((await call('bs_monitors', args)).isError, true, JSON.stringify(args));
    }
    assert.equal((await call('bs_incidents', { limit: 51 })).isError, true);
    assert.equal(fake.requests.length, 0);
  });

  it('relays errors fenced and refuses redirects, 401 and timeouts', async () => {
    const { call } = await setup([
      { status: 400, body: { errors: 'Invalid parameter ' + TOKEN } },
      { status: 302, raw: '', headers: { Location: 'https://evil.example' } },
      { status: 401, body: { errors: 'Invalid Team API token' } },
      'hang',
    ], undefined, 100);
    const text = errorText(await call('bs_incidents', {}));
    assert.match(text, /HTTP 400/);
    assert.ok(text.includes('Invalid parameter [redacted]'));
    assert.match(errorText(await call('bs_monitors', {})), /not followed/);
    assert.match(errorText(await call('bs_monitors', {})), /HTTP 401.*BETTERSTACK_TOKEN/);
    assert.match(errorText(await call('bs_monitors', {})), /did not answer/);
  });

  it('never puts the token in any result', () => {
    assert.ok(seen.length > 8);
    for (const text of seen) assert.ok(!text.includes(TOKEN));
  });
});
