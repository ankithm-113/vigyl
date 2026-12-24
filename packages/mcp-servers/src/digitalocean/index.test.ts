import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkBearer, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { FENCE_CLOSE } from '../shared/untrusted';
import { TOOL_RISKS, createDigitalOceanApi, registerDigitalOceanTools } from './index';

const TOKEN = fakeSecret('digitalocean');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = { DIGITALOCEAN_TOKEN: TOKEN }, timeoutMs?: number) {
  const fake = await startFake('/v2', replies);
  servers.push(fake);
  const api = createDigitalOceanApi(env, { baseUrl: fake.baseUrl, timeoutMs });
  const tools = captureTools((server) => registerDigitalOceanTools(server, api), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const DROPLET = {
  id: 42, name: 'web-1', status: 'active', locked: false, size_slug: 's-1vcpu-1gb', vcpus: 1, memory: 1024, disk: 25,
  region: { slug: 'fra1', name: 'Frankfurt 1' }, image: { distribution: 'Ubuntu', name: '24.04 x64' },
  networks: { v4: [{ type: 'public', ip_address: '203.0.113.5' }, { type: 'private', ip_address: '10.0.0.5' }] },
  tags: ['prod'], created_at: '2026-01-01T00:00:00Z', user_data: 'private secret script',
};
const actionReply = (type: string) => ({ status: 201, body: { action: { id: 9, status: 'in-progress', type, started_at: '2026-12-24T00:00:00Z' } } });

describe('DigitalOcean server', () => {
  it('uses the fixed api.digitalocean.com host and declares a risk for every tool', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.do_power_off, 'destructive');
    assert.equal(TOOL_RISKS.do_resize, 'destructive');
    assert.match(tools.get('do_resize')!.config.description, /PERMANENT/);
    const rec = urlRecorder();
    await createDigitalOceanApi({ DIGITALOCEAN_TOKEN: TOKEN }, { fetcher: rec.fetcher })('GET', '/droplets');
    assert.equal(rec.urls[0], 'https://api.digitalocean.com/v2/droplets');
  });

  it('names the missing token and sends nothing', async () => {
    const { fake, call } = await setup([], { DIGITALOCEAN_TOKEN: '  ' });
    assert.equal(errorText(await call('do_list_droplets', {})), 'DIGITALOCEAN_TOKEN is not set.');
    assert.equal(fake.requests.length, 0);
  });

  it('lists droplets by tag with only public IPs and no user data', async () => {
    const { fake, call } = await setup([{ body: { droplets: [DROPLET], meta: { total: 1 } } }]);
    const data = payload(await call('do_list_droplets', { tag_name: 'prod', limit: 10 }));
    checkBearer(fake.requests[0]!, TOKEN);
    assert.equal(fake.requests[0]!.path, '/v2/droplets');
    assert.equal(fake.requests[0]!.query.get('tag_name'), 'prod');
    assert.equal(fake.requests[0]!.query.get('per_page'), '10');
    assert.equal(data.total, 1);
    assert.deepEqual(data.droplets[0].public_ipv4, ['203.0.113.5']);
    assert.equal(data.droplets[0].region, 'fra1');
    assert.ok(!JSON.stringify(data).includes('private secret'));
  });

  it('gets one droplet and lists snapshots of it or of the account', async () => {
    const snap = { id: '77', name: 'nightly', created_at: '2026-12-01T00:00:00Z', resource_id: '42', size_gigabytes: 1.2, min_disk_size: 25, regions: ['fra1'] };
    const { fake, call } = await setup([{ body: { droplet: DROPLET } }, { body: { snapshots: [snap] } }, { body: { snapshots: [snap] } }]);
    assert.equal(payload(await call('do_droplet', { droplet_id: 42 })).name, 'web-1');
    assert.equal(fake.requests[0]!.path, '/v2/droplets/42');
    assert.equal(payload(await call('do_list_snapshots', { droplet_id: 42 }))[0].name, 'nightly');
    assert.equal(fake.requests[1]!.path, '/v2/droplets/42/snapshots');
    payload(await call('do_list_snapshots', {}));
    assert.equal(fake.requests[2]!.path, '/v2/snapshots');
    assert.equal(fake.requests[2]!.query.get('resource_type'), 'droplet');
  });

  it('posts each action with the right type', async () => {
    const { fake, call } = await setup([actionReply('snapshot'), actionReply('reboot'), actionReply('power_on'), actionReply('power_off'), actionReply('resize')]);
    assert.equal(payload(await call('do_snapshot', { droplet_id: 42, name: 'before deploy' })).status, 'in-progress');
    payload(await call('do_reboot', { droplet_id: 42 }));
    payload(await call('do_power_on', { droplet_id: 42 }));
    payload(await call('do_power_off', { droplet_id: 42 }));
    const resized = payload(await call('do_resize', { droplet_id: 42, size: 's-2vcpu-4gb' }));
    assert.deepEqual(resized, { droplet_id: 42, id: 9, type: 'resize', status: 'in-progress', started_at: '2026-12-24T00:00:00Z' });
    const bodies = fake.requests.map((r) => [r.method, r.path, JSON.parse(r.body)]);
    assert.deepEqual(bodies, [
      ['POST', '/v2/droplets/42/actions', { type: 'snapshot', name: 'before deploy' }],
      ['POST', '/v2/droplets/42/actions', { type: 'reboot' }],
      ['POST', '/v2/droplets/42/actions', { type: 'power_on' }],
      ['POST', '/v2/droplets/42/actions', { type: 'power_off' }],
      ['POST', '/v2/droplets/42/actions', { type: 'resize', size: 's-2vcpu-4gb', disk: false }],
    ]);
  });

  it('only grows the disk when asked', async () => {
    const { fake, call } = await setup([actionReply('resize')]);
    payload(await call('do_resize', { droplet_id: 42, size: 's-4vcpu-8gb', disk: true }));
    assert.equal(JSON.parse(fake.requests[0]!.body).disk, true);
  });

  it('validates droplet ids, size slugs and tags before any request', async () => {
    const { fake, call } = await setup();
    for (const id of [0, -1, 1.5, '42', '42/../1', Number.MAX_SAFE_INTEGER + 2, null]) {
      assert.equal((await call('do_reboot', { droplet_id: id })).isError, true, String(id));
    }
    for (const size of ['', 'S-2VCPU', 's 2', '../x', 'a'.repeat(64)]) {
      assert.equal((await call('do_resize', { droplet_id: 1, size })).isError, true, size);
    }
    assert.equal((await call('do_resize', { droplet_id: 1 })).isError, true);
    assert.equal((await call('do_resize', { droplet_id: 1, size: 's-1vcpu-1gb', disk: 'yes' })).isError, true);
    assert.equal((await call('do_list_droplets', { tag_name: 'a b' })).isError, true);
    assert.equal((await call('do_list_droplets', { limit: 101 })).isError, true);
    assert.equal((await call('do_snapshot', { droplet_id: 1, name: 'x'.repeat(101) })).isError, true);
    assert.equal(fake.requests.length, 0);
  });

  it('relays a 422 fenced and refuses redirects, 401 and timeouts', async () => {
    const { call } = await setup([
      { status: 422, body: { id: 'unprocessable_entity', message: 'Droplet is already powered off. ' + FENCE_CLOSE } },
      { status: 307, raw: '', headers: { Location: 'https://evil.example' } },
      { status: 401, body: { id: 'unauthorized', message: 'Unable to authenticate you' } },
      'hang',
    ], undefined, 100);
    const text = errorText(await call('do_power_off', { droplet_id: 42 }));
    assert.match(text, /HTTP 422/);
    assert.ok(text.includes('already powered off'));
    assert.equal(text.split(FENCE_CLOSE).length, 2);
    assert.match(errorText(await call('do_droplet', { droplet_id: 42 })), /not followed/);
    assert.match(errorText(await call('do_droplet', { droplet_id: 42 })), /HTTP 401.*DIGITALOCEAN_TOKEN/);
    assert.match(errorText(await call('do_droplet', { droplet_id: 42 })), /did not answer/);
  });

  it('never puts the token in any result', () => {
    assert.ok(seen.length > 15);
    for (const text of seen) assert.ok(!text.includes(TOKEN));
  });
});
