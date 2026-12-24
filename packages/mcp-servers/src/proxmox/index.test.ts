import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createProxmoxApi, registerProxmoxTools } from './index';

const SECRET = fakeSecret('pve');
const TOKEN_ID = 'vigyl@pve!ops';
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], extra: Record<string, string | undefined> = {}) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const env = {
    PROXMOX_URL: fake.baseUrl, PROXMOX_ALLOW_PRIVATE_HTTP: 'true', PROXMOX_TOKEN_ID: TOKEN_ID, PROXMOX_TOKEN_SECRET: SECRET, ...extra,
  };
  const tools = captureTools((server) => registerProxmoxTools(server, createProxmoxApi(env)), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

describe('Proxmox server', () => {
  it('declares a risk for every tool; hard stop and snapshot delete are destructive', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.pve_stop, 'destructive');
    assert.equal(TOOL_RISKS.pve_delete_snapshot, 'destructive');
    assert.equal(TOOL_RISKS.pve_shutdown, 'write');
  });

  it('sends the API token header and lists nodes', async () => {
    const { fake, call } = await setup([{ body: { data: [{ node: 'pve1', status: 'online', cpu: 0.1, maxcpu: 8, mem: 1, maxmem: 2, uptime: 99 }] } }]);
    const data = payload(await call('pve_nodes', {}));
    assert.equal(data[0].node, 'pve1');
    assert.equal(data[0].cores, 8);
    assert.equal(fake.requests[0]!.path, '/api2/json/nodes');
    assert.equal(fake.requests[0]!.headers.authorization, 'PVEAPIToken=' + TOKEN_ID + '=' + SECRET);
  });

  it('lists VMs and containers of a node, and its storage', async () => {
    const { fake, call } = await setup([
      { body: { data: [{ vmid: 101, name: 'web', status: 'running' }] } },
      { body: { data: [{ vmid: '200', name: 'dns', status: 'stopped' }] } },
      { body: { data: [{ storage: 'local-lvm', type: 'lvmthin', used: 5, total: 10, avail: 5, active: 1 }] } },
    ]);
    const guests = payload(await call('pve_guests', { node: 'pve1' }));
    assert.deepEqual(guests.guests.map((g: { kind: string; vmid: number }) => [g.kind, g.vmid]), [['qemu', 101], ['lxc', 200]]);
    assert.equal(payload(await call('pve_storage', { node: 'pve1' })).storage[0].avail_bytes, 5);
    assert.deepEqual(fake.requests.map((r) => r.path), ['/api2/json/nodes/pve1/qemu', '/api2/json/nodes/pve1/lxc', '/api2/json/nodes/pve1/storage']);
  });

  it('posts power actions and deletes snapshots at their endpoints', async () => {
    const upid = { data: 'UPID:pve1:0001:task' };
    const { fake, call } = await setup([{ body: upid }, { body: upid }, { body: upid }, { body: upid }, { body: upid }]);
    for (const name of ['pve_start', 'pve_shutdown', 'pve_reboot', 'pve_stop']) {
      assert.equal(payload(await call(name, { node: 'pve1', kind: 'qemu', vmid: 101 })).task, upid.data);
    }
    payload(await call('pve_delete_snapshot', { node: 'pve1', kind: 'lxc', vmid: 200, snapshot: 'before-upgrade' }));
    assert.deepEqual(fake.requests.map((r) => r.method + ' ' + r.path), [
      'POST /api2/json/nodes/pve1/qemu/101/status/start',
      'POST /api2/json/nodes/pve1/qemu/101/status/shutdown',
      'POST /api2/json/nodes/pve1/qemu/101/status/reboot',
      'POST /api2/json/nodes/pve1/qemu/101/status/stop',
      'DELETE /api2/json/nodes/pve1/lxc/200/snapshot/before-upgrade',
    ]);
  });

  it('validates nodes, kinds, vmids and snapshot names before any request', async () => {
    const { fake, call } = await setup();
    for (const args of [
      { node: '../x', kind: 'qemu', vmid: 101 }, { node: 'pve1', kind: 'vm', vmid: 101 }, { node: 'pve1', kind: 'qemu', vmid: 99 },
      { node: 'pve1', kind: 'qemu', vmid: 1_000_000_000 }, { node: 'pve1', kind: 'qemu', vmid: '101' },
    ]) assert.equal((await call('pve_stop', args)).isError, true, JSON.stringify(args));
    for (const snapshot of ['1abc', 'a', 'a/b', '../x', 'x'.repeat(41)]) {
      assert.equal((await call('pve_delete_snapshot', { node: 'pve1', kind: 'qemu', vmid: 101, snapshot })).isError, true, snapshot);
    }
    assert.equal(fake.requests.length, 0);
  });

  it('names missing credentials and refuses plain http without the opt-in; nothing is sent', async () => {
    const a = await setup([], { PROXMOX_TOKEN_SECRET: undefined });
    assert.equal(errorText(await a.call('pve_nodes', {})), 'PROXMOX_TOKEN_SECRET is not set.');
    const b = await setup([], { PROXMOX_ALLOW_PRIVATE_HTTP: undefined });
    assert.match(errorText(await b.call('pve_nodes', {})), /PROXMOX_URL must use https/);
    const c = await setup([], { PROXMOX_TOKEN_ID: 'not a token' });
    assert.match(errorText(await c.call('pve_nodes', {})), /PROXMOX_TOKEN_ID is not a token id/);
    assert.equal(a.fake.requests.length + b.fake.requests.length + c.fake.requests.length, 0);
  });

  it('never puts the secret in any result', () => {
    assert.ok(seen.length > 10);
    for (const text of seen) assert.ok(!text.includes(SECRET));
  });
});
