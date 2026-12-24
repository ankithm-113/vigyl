import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkBearer, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createTrueNasApi, registerTrueNasTools } from './index';

const KEY = fakeSecret('truenas');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], extra: Record<string, string | undefined> = {}) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const env = { TRUENAS_URL: fake.baseUrl, TRUENAS_ALLOW_PRIVATE_HTTP: 'true', TRUENAS_API_KEY: KEY, ...extra };
  const tools = captureTools((server) => registerTrueNasTools(server, createTrueNasApi(env)), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

describe('TrueNAS server', () => {
  it('declares a risk for every tool; nothing deletes', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.ok(!Object.values(TOOL_RISKS).includes('destructive'));
  });

  it('lists pools, datasets and undismissed alerts with the bearer key', async () => {
    const { fake, call } = await setup([
      { body: [{ id: 1, name: 'tank', status: 'ONLINE', healthy: true, size: 10, free: 4, scan: { function: 'SCRUB', state: 'FINISHED', errors: 0 } }] },
      { body: [{ name: 'tank/media', type: 'FILESYSTEM', used: { parsed: 7 }, available: { parsed: 3 } }] },
      { body: [{ level: 'WARNING', formatted: 'Pool tank is 80% full', dismissed: false }, { level: 'INFO', formatted: 'old', dismissed: true }] },
    ]);
    assert.equal(payload(await call('truenas_pools', {}))[0].last_scan.state, 'FINISHED');
    checkBearer(fake.requests[0]!, KEY);
    assert.equal(fake.requests[0]!.path, '/api/v2.0/pool');
    assert.equal(payload(await call('truenas_datasets', { pool: 'tank', limit: 5 }))[0].used_bytes, 7);
    assert.equal(fake.requests[1]!.query.get('pool'), 'tank');
    const alerts = payload(await call('truenas_alerts', {}));
    assert.equal(alerts.count, 1);
    assert.equal(alerts.alerts[0].text, 'Pool tank is 80% full');
  });

  it('lists disks with SMART results, and says so when SMART is not available', async () => {
    const { call } = await setup([
      { body: [{ name: 'sda', model: 'WD', serial: 'S1', size: 4 }] },
      { body: [{ disk: 'sda', tests: [{ description: 'Short offline', status: 'SUCCESS', lifetime: 100 }] }] },
      { body: [{ name: 'sdb' }] },
      { status: 404, body: { message: 'not found' } },
    ]);
    assert.equal(payload(await call('truenas_disks', {})).smart.sda[0].status, 'SUCCESS');
    assert.equal(payload(await call('truenas_disks', {})).smart, 'not available from this TrueNAS version');
  });

  it('starts a scrub and creates a snapshot with the expected bodies', async () => {
    const { fake, call } = await setup([{ body: 42 }, { body: { id: 'tank/media@pre' } }, { body: { id: 'tank/media@auto' } }]);
    assert.equal(payload(await call('truenas_scrub_start', { pool: 'tank' })).job_id, 42);
    assert.equal(payload(await call('truenas_snapshot_create', { dataset: 'tank/media', name: 'pre' })).id, 'tank/media@pre');
    const auto = payload(await call('truenas_snapshot_create', { dataset: 'tank/media' }));
    assert.match(auto.name, /^vigyl-[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}$/);
    assert.deepEqual(fake.requests.map((r) => [r.method, r.path, JSON.parse(r.body)]), [
      ['POST', '/api/v2.0/pool/scrub/run', { name: 'tank', threshold: 0 }],
      ['POST', '/api/v2.0/zfs/snapshot', { dataset: 'tank/media', name: 'pre', recursive: false }],
      ['POST', '/api/v2.0/zfs/snapshot', { dataset: 'tank/media', name: auto.name, recursive: false }],
    ]);
  });

  it('validates pools, datasets and names before any request', async () => {
    const { fake, call } = await setup();
    for (const pool of ['', '../x', 'a b', '-x']) assert.equal((await call('truenas_scrub_start', { pool })).isError, true, pool);
    for (const dataset of ['tank/../etc', 'tank//x', 'tank/', '/tank']) {
      assert.equal((await call('truenas_snapshot_create', { dataset })).isError, true, dataset);
    }
    assert.equal((await call('truenas_snapshot_create', { dataset: 'tank', name: 'a@b' })).isError, true);
    assert.equal((await call('truenas_datasets', { limit: 201 })).isError, true);
    assert.equal(fake.requests.length, 0);
  });

  it('names a missing key and refuses http without the opt-in; nothing is sent', async () => {
    const a = await setup([], { TRUENAS_API_KEY: undefined });
    assert.equal(errorText(await a.call('truenas_pools', {})), 'TRUENAS_API_KEY is not set.');
    const b = await setup([], { TRUENAS_ALLOW_PRIVATE_HTTP: 'yes' });
    assert.match(errorText(await b.call('truenas_pools', {})), /TRUENAS_URL must use https/);
    assert.equal(a.fake.requests.length + b.fake.requests.length, 0);
  });

  it('never puts the key in any result', () => {
    assert.ok(seen.length > 8);
    for (const text of seen) assert.ok(!text.includes(KEY));
  });
});
