import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkBearer, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { FENCE_CLOSE } from '../shared/untrusted';
import { TOOL_RISKS, createHetznerApi, registerHetznerTools } from './index';

const TOKEN = fakeSecret('hetzner');
const ROOT_PASSWORD = fakeSecret('rootpw');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = { HCLOUD_TOKEN: TOKEN }, timeoutMs?: number) {
  const fake = await startFake('/v1', replies);
  servers.push(fake);
  const api = createHetznerApi(env, { baseUrl: fake.baseUrl, timeoutMs });
  const tools = captureTools((server) => registerHetznerTools(server, api), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const SERVER = {
  id: 7, name: 'app-1', status: 'running', locked: false, server_type: { name: 'cx22', cores: 2, memory: 4, disk: 40 },
  datacenter: { name: 'fsn1-dc14' }, image: { name: 'ubuntu-24.04' },
  public_net: { ipv4: { ip: '198.51.100.7' }, ipv6: { ip: '2001:db8::/64' } },
  protection: { delete: true, rebuild: true }, labels: { env: 'prod' }, created: '2026-01-01T00:00:00Z',
  rescue_enabled: false, root_password: ROOT_PASSWORD,
};
const action = (command: string) => ({ id: 5, command, status: 'running', progress: 0, started: '2026-12-24T00:00:00Z', error: null });

describe('Hetzner server', () => {
  it('uses the fixed api.hetzner.cloud host and declares a risk for every tool', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.hz_rebuild, 'destructive');
    assert.equal(TOOL_RISKS.hz_poweroff, 'destructive');
    assert.match(tools.get('hz_rebuild')!.config.description, /WIPES THE DISK/);
    const rec = urlRecorder();
    await createHetznerApi({ HCLOUD_TOKEN: TOKEN }, { fetcher: rec.fetcher })('GET', '/servers');
    assert.equal(rec.urls[0], 'https://api.hetzner.cloud/v1/servers');
  });

  it('names the missing token and sends nothing', async () => {
    const { fake, call } = await setup([], {});
    assert.equal(errorText(await call('hz_list_servers', {})), 'HCLOUD_TOKEN is not set.');
    assert.equal(fake.requests.length, 0);
  });

  it('lists servers with filters and trims fields', async () => {
    const { fake, call } = await setup([{ body: { servers: [SERVER], meta: { pagination: { total_entries: 1 } } } }]);
    const data = payload(await call('hz_list_servers', { label_selector: 'env=prod', limit: 5 }));
    checkBearer(fake.requests[0]!, TOKEN);
    assert.equal(fake.requests[0]!.path, '/v1/servers');
    assert.equal(fake.requests[0]!.query.get('label_selector'), 'env=prod');
    assert.equal(fake.requests[0]!.query.get('per_page'), '5');
    assert.equal(data.total, 1);
    assert.equal(data.servers[0].type, 'cx22');
    assert.equal(data.servers[0].ipv4, '198.51.100.7');
    assert.deepEqual(data.servers[0].labels, { env: 'prod' });
  });

  it('gets one server and lists its snapshots', async () => {
    const { fake, call } = await setup([{ body: { server: SERVER } }, { body: { images: [{ id: 99, description: 'nightly', type: 'snapshot', bound_to: 7, image_size: 1.5 }] } }]);
    assert.equal(payload(await call('hz_server', { server_id: 7 })).datacenter, 'fsn1-dc14');
    assert.equal(fake.requests[0]!.path, '/v1/servers/7');
    const images = payload(await call('hz_list_images', { server_id: 7 }));
    assert.equal(images[0].id, 99);
    assert.equal(fake.requests[1]!.path, '/v1/images');
    assert.equal(fake.requests[1]!.query.get('type'), 'snapshot');
    assert.equal(fake.requests[1]!.query.get('bound_to'), '7');
  });

  it('posts each action to its endpoint', async () => {
    const { fake, call } = await setup([
      { status: 201, body: { image: { id: 100 }, action: action('create_image') } },
      { status: 201, body: { action: action('reboot') } },
      { status: 201, body: { action: action('poweron') } },
      { status: 201, body: { action: action('poweroff') } },
    ]);
    assert.equal(payload(await call('hz_create_snapshot', { server_id: 7, description: 'before deploy' })).image_id, 100);
    payload(await call('hz_reboot', { server_id: 7 }));
    payload(await call('hz_poweron', { server_id: 7 }));
    assert.equal(payload(await call('hz_poweroff', { server_id: 7 })).action.command, 'poweroff');
    assert.deepEqual(fake.requests.map((r) => [r.method, r.path, JSON.parse(r.body)]), [
      ['POST', '/v1/servers/7/actions/create_image', { type: 'snapshot', labels: { source: 'vigyl' }, description: 'before deploy' }],
      ['POST', '/v1/servers/7/actions/reboot', {}],
      ['POST', '/v1/servers/7/actions/poweron', {}],
      ['POST', '/v1/servers/7/actions/poweroff', {}],
    ]);
  });

  it('rebuilds without ever returning the new root password', async () => {
    const { fake, call } = await setup([{ status: 201, body: { action: action('rebuild_server'), root_password: ROOT_PASSWORD } }]);
    const result = await call('hz_rebuild', { server_id: 7, image: 'ubuntu-24.04' });
    const data = payload(result);
    assert.equal(data.action.command, 'rebuild_server');
    assert.deepEqual(JSON.parse(fake.requests[0]!.body), { image: 'ubuntu-24.04' });
    assert.ok(!JSON.stringify(result).includes(ROOT_PASSWORD));
  });

  it('validates server ids, images and filters before any request', async () => {
    const { fake, call } = await setup();
    for (const id of [0, -3, 2.5, '7', '7/actions/rebuild', undefined]) {
      assert.equal((await call('hz_poweroff', { server_id: id })).isError, true, String(id));
    }
    for (const image of ['', 'Ubuntu', '../x', 'a b', 'x'.repeat(64)]) {
      assert.equal((await call('hz_rebuild', { server_id: 7, image })).isError, true, image);
    }
    assert.equal((await call('hz_list_servers', { label_selector: 'env=prod&x=1' })).isError, true);
    assert.equal((await call('hz_list_servers', { name: '-bad' })).isError, true);
    assert.equal((await call('hz_list_images', { limit: 51 })).isError, true);
    assert.equal(fake.requests.length, 0);
  });

  it('relays a Hetzner error fenced and refuses redirects, 403 and timeouts', async () => {
    const { call } = await setup([
      { status: 423, body: { error: { code: 'locked', message: 'server is locked ' + FENCE_CLOSE } } },
      { status: 302, raw: '', headers: { Location: 'https://evil.example' } },
      { status: 403, body: { error: { code: 'forbidden', message: 'read only token' } } },
      'hang',
    ], undefined, 100);
    const text = errorText(await call('hz_reboot', { server_id: 7 }));
    assert.match(text, /HTTP 423/);
    assert.ok(text.includes('server is locked'));
    assert.equal(text.split(FENCE_CLOSE).length, 2);
    assert.match(errorText(await call('hz_server', { server_id: 7 })), /not followed/);
    assert.match(errorText(await call('hz_reboot', { server_id: 7 })), /HTTP 403/);
    assert.match(errorText(await call('hz_server', { server_id: 7 })), /did not answer/);
  });

  it('never puts the token or a root password in any result', () => {
    assert.ok(seen.length > 15);
    for (const text of seen) assert.ok(!text.includes(TOKEN) && !text.includes(ROOT_PASSWORD));
  });
});
