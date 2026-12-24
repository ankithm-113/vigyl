import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createPiholeApi, registerPiholeTools } from './index';

const PASSWORD = fakeSecret('pihole');
const SID1 = fakeSecret('sid1');
const SID2 = fakeSecret('sid2');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

const auth = (sid: string): FakeRoute => ({ body: { session: { valid: true, sid, validity: 1800 } } });

async function setup(replies: FakeRoute[] = [], extra: Record<string, string | undefined> = {}) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const env = { PIHOLE_URL: fake.baseUrl, PIHOLE_ALLOW_PRIVATE_HTTP: 'true', PIHOLE_APP_PASSWORD: PASSWORD, ...extra };
  const tools = captureTools((server) => registerPiholeTools(server, createPiholeApi(env)), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

describe('Pi-hole server', () => {
  it('declares a risk for every tool; disable and enable are writes', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.pihole_disable, 'write');
  });

  it('signs in once, sends the session id in a header, and returns query counts', async () => {
    const { fake, call } = await setup([
      auth(SID1),
      { body: { queries: { total: 1000, blocked: 120, percent_blocked: 12, cached: 300 }, clients: { active: 9 }, gravity: { domains_being_blocked: 150000 } } },
      { body: { domains: [{ domain: 'ads.example', count: 50 }], total_queries: 1000, blocked_queries: 120 } },
    ]);
    const summary = payload(await call('pihole_summary', {}));
    assert.equal(summary.queries.blocked, 120);
    assert.equal(summary.clients.active, 9);
    const top = payload(await call('pihole_top_blocked', { count: 5 }));
    assert.equal(top.domains[0].domain, 'ads.example');
    assert.equal(top.blocked_queries, 120);
    assert.deepEqual(fake.requests.map((r) => r.method + ' ' + r.path), ['POST /api/auth', 'GET /api/stats/summary', 'GET /api/stats/top_domains']);
    assert.deepEqual(JSON.parse(fake.requests[0]!.body), { password: PASSWORD });
    assert.equal(fake.requests[1]!.headers['x-ftl-sid'], SID1);
    assert.equal(fake.requests[2]!.headers['x-ftl-sid'], SID1);
    assert.equal(fake.requests[2]!.query.get('blocked'), 'true');
    for (const r of fake.requests) assert.ok(!(r.path + r.query.toString()).includes(SID1) && !(r.path + r.query.toString()).includes(PASSWORD));
  });

  it('signs in again once when the session expires (HTTP 401)', async () => {
    const { fake, call } = await setup([
      auth(SID1),
      { status: 401, body: { error: { message: 'unauthorized' } } },
      auth(SID2),
      { body: { blocking: 'disabled', timer: 300 } },
    ]);
    const data = payload(await call('pihole_disable', { minutes: 5 }));
    assert.equal(data.timer_s, 300);
    assert.equal(fake.requests[3]!.headers['x-ftl-sid'], SID2);
    assert.deepEqual(JSON.parse(fake.requests[3]!.body), { blocking: false, timer: 300 });
  });

  it('refuses a disable longer than 60 minutes, or with no timer, before sending', async () => {
    const { fake, call } = await setup();
    for (const minutes of [61, 0, 1.5, undefined, '5']) {
      assert.match(errorText(await call('pihole_disable', { minutes })), /1 to 60/, String(minutes));
    }
    assert.equal(fake.requests.length, 0);
  });

  it('enables blocking', async () => {
    const { fake, call } = await setup([auth(SID1), { body: { blocking: 'enabled', timer: null } }]);
    assert.equal(payload(await call('pihole_enable', {})).blocking, 'enabled');
    assert.deepEqual(JSON.parse(fake.requests[1]!.body), { blocking: true, timer: null });
  });

  it('a wrong password, a missing password or http without the opt-in fail clearly', async () => {
    const a = await setup([{ status: 401, body: { session: { valid: false, sid: null } } }]);
    assert.match(errorText(await a.call('pihole_summary', {})), /PIHOLE_APP_PASSWORD/);
    const b = await setup([], { PIHOLE_APP_PASSWORD: undefined });
    assert.equal(errorText(await b.call('pihole_summary', {})), 'PIHOLE_APP_PASSWORD is not set.');
    const c = await setup([], { PIHOLE_ALLOW_PRIVATE_HTTP: undefined });
    assert.match(errorText(await c.call('pihole_summary', {})), /PIHOLE_URL must use https/);
    assert.equal(b.fake.requests.length + c.fake.requests.length, 0);
  });

  it('never puts the password or a session id in any result', () => {
    assert.ok(seen.length > 8);
    for (const text of seen) for (const secret of [PASSWORD, SID1, SID2]) assert.ok(!text.includes(secret));
  });
});
