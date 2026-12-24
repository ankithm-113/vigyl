#!/usr/bin/env node
/** Proxmox VE MCP server (home-lab mode): nodes, guests and storage, plus approved power actions and snapshot deletes. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { createSelfHostedApi, privateHttpAllowed, selfHostedUrl } from '../shared/self-hosted';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-proxmox';

/**
 * A graceful shutdown or reboot asks the guest OS and can be refused by it,
 * so they are writes. A hard stop pulls the plug (unsaved data is lost) and a
 * deleted snapshot cannot be brought back, so both are destructive.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  pve_nodes: 'read',
  pve_guests: 'read',
  pve_storage: 'read',
  pve_start: 'write',
  pve_shutdown: 'write',
  pve_reboot: 'write',
  pve_stop: 'destructive',
  pve_delete_snapshot: 'destructive',
});

const NODE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/;
/** user@realm!tokenname, as Proxmox shows it when the token is made. */
const TOKEN_ID = /^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9._-]{1,64}![A-Za-z0-9._-]{1,64}$/;
/** Proxmox snapshot names start with a letter and are 2-40 characters. */
const SNAPSHOT = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/;

const node = z.string().regex(NODE);
const kind = z.enum(['qemu', 'lxc']);
const vmid = z.number().int().min(100).max(999_999_999);
const guestSchema = z.object({ node, kind, vmid });

export function createProxmoxApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const id = env.PROXMOX_TOKEN_ID?.trim() ?? '';
  const secret = env.PROXMOX_TOKEN_SECRET?.trim() ?? '';
  let url = selfHostedUrl('PROXMOX_URL', env.PROXMOX_URL, privateHttpAllowed(env, 'PROXMOX_ALLOW_PRIVATE_HTTP'), 'PROXMOX_ALLOW_PRIVATE_HTTP');
  if (!url.error && id && !TOKEN_ID.test(id)) url = { base: '', error: 'PROXMOX_TOKEN_ID is not a token id (user@realm!tokenname).' };
  return createSelfHostedApi({
    vendor: 'Proxmox',
    url,
    apiPath: '/api2/json',
    credentials: [{ name: 'PROXMOX_TOKEN_ID', value: id }, { name: 'PROXMOX_TOKEN_SECRET', value: secret }],
    headers: { Authorization: 'PVEAPIToken=' + id + '=' + secret },
    authHint: 'Check PROXMOX_TOKEN_ID and PROXMOX_TOKEN_SECRET.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function nodeView(value: unknown): Obj {
  const n = obj(value);
  return {
    node: str(n.node, 63),
    status: str(n.status, 20),
    cpu: num(n.cpu),
    cores: num(n.maxcpu),
    mem_bytes: num(n.mem),
    mem_total_bytes: num(n.maxmem),
    disk_bytes: num(n.disk),
    disk_total_bytes: num(n.maxdisk),
    uptime_s: num(n.uptime),
  };
}

function guestView(type: 'qemu' | 'lxc', value: unknown): Obj {
  const g = obj(value);
  return {
    kind: type,
    vmid: num(g.vmid) ?? (typeof g.vmid === 'string' ? Number(g.vmid) : undefined),
    name: str(g.name, 100),
    status: str(g.status, 20),
    cpu: num(g.cpu),
    cpus: num(g.cpus),
    mem_bytes: num(g.mem),
    mem_total_bytes: num(g.maxmem),
    uptime_s: num(g.uptime),
    template: g.template === 1 || g.template === true ? true : undefined,
  };
}

function storageView(value: unknown): Obj {
  const s = obj(value);
  return {
    storage: str(s.storage, 100),
    type: str(s.type, 30),
    content: str(s.content, 200),
    active: num(s.active),
    used_bytes: num(s.used),
    total_bytes: num(s.total),
    avail_bytes: num(s.avail),
  };
}

export function registerProxmoxTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'Proxmox', TOOL_RISKS);
  const invalidGuest = 'Invalid guest: node is a node name, kind qemu or lxc, vmid an integer from 100.';
  const power = async (args: z.infer<typeof guestSchema>, action: string, label: string) => {
    const res = await api<{ data?: unknown }>('POST', '/nodes/' + args.node + '/' + args.kind + '/' + args.vmid + '/status/' + action);
    return dataResult(label, { node: args.node, kind: args.kind, vmid: args.vmid, task: str(res.data, 200) });
  };

  tool('pve_nodes', {
    title: 'List Proxmox nodes',
    description: 'List the cluster nodes with status, CPU, memory, disk and uptime.',
    schema: z.object({}),
    invalid: 'pve_nodes takes no arguments.',
  }, async () => {
    const res = await api<{ data?: unknown }>('GET', '/nodes');
    return dataResult('proxmox nodes', list(res.data).slice(0, 64).map(nodeView));
  });

  tool('pve_guests', {
    title: 'List Proxmox VMs and containers',
    description: 'List the VMs (qemu) and LXC containers of one node with status, CPU, memory and uptime.',
    schema: z.object({ node }),
    invalid: 'Invalid node: a Proxmox node name.',
  }, async ({ node: name }) => {
    const qemu = await api<{ data?: unknown }>('GET', '/nodes/' + name + '/qemu');
    const lxc = await api<{ data?: unknown }>('GET', '/nodes/' + name + '/lxc');
    return dataResult('proxmox guests', {
      node: name,
      guests: [
        ...list(qemu.data).slice(0, 200).map((g) => guestView('qemu', g)),
        ...list(lxc.data).slice(0, 200).map((g) => guestView('lxc', g)),
      ],
    });
  });

  tool('pve_storage', {
    title: 'List Proxmox storage',
    description: 'List the storage of one node: type, content, used, total and available bytes.',
    schema: z.object({ node }),
    invalid: 'Invalid node: a Proxmox node name.',
  }, async ({ node: name }) => {
    const res = await api<{ data?: unknown }>('GET', '/nodes/' + name + '/storage');
    return dataResult('proxmox storage', { node: name, storage: list(res.data).slice(0, 100).map(storageView) });
  });

  tool('pve_start', {
    title: 'Start a Proxmox guest',
    description: 'Start a VM or container that is stopped. Requires approval.',
    schema: guestSchema,
    invalid: invalidGuest,
  }, async (args) => power(args, 'start', 'proxmox start started'));

  tool('pve_shutdown', {
    title: 'Shut down a Proxmox guest',
    description: 'Ask a VM or container to shut down cleanly (ACPI or init). The guest may take a while or refuse. Requires approval.',
    schema: guestSchema,
    invalid: invalidGuest,
  }, async (args) => power(args, 'shutdown', 'proxmox shutdown started'));

  tool('pve_reboot', {
    title: 'Reboot a Proxmox guest',
    description: 'Reboot a VM or container cleanly. It is unreachable while it restarts. Requires approval.',
    schema: guestSchema,
    invalid: invalidGuest,
  }, async (args) => power(args, 'reboot', 'proxmox reboot started'));

  tool('pve_stop', {
    title: 'Hard stop a Proxmox guest',
    description: 'Stop a VM or container immediately, like pulling the plug: unsaved data can be lost and filesystems may need repair. ' +
      'Prefer pve_shutdown. Requires approval.',
    schema: guestSchema,
    invalid: invalidGuest,
  }, async (args) => power(args, 'stop', 'proxmox hard stop started'));

  tool('pve_delete_snapshot', {
    title: 'Delete a Proxmox snapshot',
    description: 'Delete one snapshot of a VM or container. A deleted snapshot cannot be restored. Requires approval.',
    schema: guestSchema.extend({ snapshot: z.string().regex(SNAPSHOT) }),
    invalid: invalidGuest + ' snapshot is a snapshot name (a letter, then 1-39 letters, digits, _ or -).',
  }, async ({ node: name, kind: type, vmid: id, snapshot }) => {
    const res = await api<{ data?: unknown }>('DELETE', '/nodes/' + name + '/' + type + '/' + id + '/snapshot/' + snapshot);
    return dataResult('proxmox snapshot delete started', { node: name, kind: type, vmid: id, snapshot, task: str(res.data, 200) });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, SERVER_VERSION, (server) => registerProxmoxTools(server, createProxmoxApi()));
}
