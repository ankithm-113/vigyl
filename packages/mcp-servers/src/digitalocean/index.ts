#!/usr/bin/env node
/** DigitalOcean MCP server: droplets and snapshots, plus approved snapshot, reboot, power and resize actions. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { bool, createJsonApi, num, positiveId, runMain, str, strings, text, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-digitalocean';
const VERSION = SERVER_VERSION;

export const DIGITALOCEAN_API = 'https://api.digitalocean.com/v2';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  do_list_droplets: 'read',
  do_droplet: 'read',
  do_list_snapshots: 'read',
  do_snapshot: 'write',
  do_reboot: 'write',
  do_power_on: 'write',
  do_power_off: 'destructive',
  do_resize: 'destructive',
});

const tag = z.string().regex(/^[A-Za-z0-9_:.-]{1,255}$/);
const listSchema = z.object({
  tag_name: tag.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
const dropletSchema = z.object({ droplet_id: positiveId });
const snapshotsSchema = z.object({
  droplet_id: positiveId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
const snapshotSchema = z.object({ droplet_id: positiveId, name: text(1, 100).optional() });
const resizeSchema = z.object({
  droplet_id: positiveId,
  size: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  disk: z.boolean().default(false),
});

export function createDigitalOceanApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const token = env.DIGITALOCEAN_TOKEN?.trim() ?? '';
  return createJsonApi({
    vendor: 'DigitalOcean',
    base: DIGITALOCEAN_API,
    credentials: [{ name: 'DIGITALOCEAN_TOKEN', value: token }],
    headers: { Authorization: 'Bearer ' + token },
    authHint: 'Check DIGITALOCEAN_TOKEN.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;

function droplet(value: unknown): Obj {
  const d = obj(value);
  const v4 = Array.isArray(obj(d.networks).v4) ? (obj(d.networks).v4 as unknown[]) : [];
  return {
    id: num(d.id),
    name: str(d.name, 255),
    status: str(d.status, 20),
    locked: bool(d.locked),
    size: str(d.size_slug, 64),
    vcpus: num(d.vcpus),
    memory_mb: num(d.memory),
    disk_gb: num(d.disk),
    region: str(obj(d.region).slug, 20),
    image: str(obj(d.image).distribution, 50) ?? str(obj(d.image).name, 100),
    public_ipv4: v4.map(obj).filter((n) => n.type === 'public').map((n) => str(n.ip_address, 45)).slice(0, 4),
    tags: strings(d.tags),
    created_at: str(d.created_at, 40),
  };
}

function snapshot(value: unknown): Obj {
  const s = obj(value);
  return {
    id: str(s.id, 40) ?? num(s.id),
    name: str(s.name, 255),
    created_at: str(s.created_at, 40),
    droplet_id: str(s.resource_id, 40) ?? num(s.resource_id),
    size_gb: num(s.size_gigabytes),
    min_disk_gb: num(s.min_disk_size),
    regions: strings(s.regions, 20, 20),
  };
}

function action(value: unknown): Obj {
  const a = obj(obj(value).action);
  return { id: num(a.id), type: str(a.type, 40), status: str(a.status, 20), started_at: str(a.started_at, 40) };
}

export function registerDigitalOceanTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'DigitalOcean', TOOL_RISKS);
  const invalidId = 'droplet_id is a positive integer.';
  const act = async (id: number, body: Obj, label: string) => {
    const res = await api<unknown>('POST', '/droplets/' + id + '/actions', { body });
    return dataResult(label, { droplet_id: id, ...action(res) });
  };

  tool('do_list_droplets', {
    title: 'List DigitalOcean droplets',
    description: 'List droplets, optionally by tag (default 50, max 100).',
    schema: listSchema,
    invalid: 'Invalid filter: tag_name is letters, digits and _:.-, limit 1-100.',
  }, async ({ tag_name, limit }) => {
    const res = await api<{ droplets?: unknown; meta?: { total?: unknown } }>('GET', '/droplets', { query: { tag_name, per_page: limit } });
    return dataResult('digitalocean droplets', {
      total: num(res.meta?.total),
      droplets: (Array.isArray(res.droplets) ? res.droplets : []).slice(0, limit).map(droplet),
    });
  });

  tool('do_droplet', {
    title: 'Get a DigitalOcean droplet',
    description: 'Show one droplet: status, size, region, public IPs and tags.',
    schema: dropletSchema,
    invalid: 'Invalid droplet: ' + invalidId,
  }, async ({ droplet_id }) => {
    const res = await api<{ droplet?: unknown }>('GET', '/droplets/' + droplet_id);
    return dataResult('digitalocean droplet', droplet(res.droplet));
  });

  tool('do_list_snapshots', {
    title: 'List DigitalOcean snapshots',
    description: 'List droplet snapshots, of one droplet or of the whole account (default 50, max 100).',
    schema: snapshotsSchema,
    invalid: 'Invalid filter: ' + invalidId + ' limit 1-100.',
  }, async ({ droplet_id, limit }) => {
    const res = droplet_id
      ? await api<{ snapshots?: unknown }>('GET', '/droplets/' + droplet_id + '/snapshots', { query: { per_page: limit } })
      : await api<{ snapshots?: unknown }>('GET', '/snapshots', { query: { resource_type: 'droplet', per_page: limit } });
    return dataResult('digitalocean snapshots', (Array.isArray(res.snapshots) ? res.snapshots : []).slice(0, limit).map(snapshot));
  });

  tool('do_snapshot', {
    title: 'Snapshot a DigitalOcean droplet',
    description: 'Take a snapshot of a droplet (billed per GB per month). Best taken powered off for a consistent disk. Requires approval.',
    schema: snapshotSchema,
    invalid: 'Invalid snapshot: ' + invalidId + ' name 1-100 printable characters.',
  }, async ({ droplet_id, name }) => act(droplet_id, { type: 'snapshot', ...(name ? { name } : {}) }, 'digitalocean snapshot started'));

  tool('do_reboot', {
    title: 'Reboot a DigitalOcean droplet',
    description: 'Gracefully reboot a droplet. It is unreachable while it restarts. Requires approval.',
    schema: dropletSchema,
    invalid: 'Invalid droplet: ' + invalidId,
  }, async ({ droplet_id }) => act(droplet_id, { type: 'reboot' }, 'digitalocean reboot started'));

  tool('do_power_on', {
    title: 'Power on a DigitalOcean droplet',
    description: 'Power on a droplet that is off. Requires approval.',
    schema: dropletSchema,
    invalid: 'Invalid droplet: ' + invalidId,
  }, async ({ droplet_id }) => act(droplet_id, { type: 'power_on' }, 'digitalocean power on started'));

  tool('do_power_off', {
    title: 'Power off a DigitalOcean droplet',
    description: 'Hard power off a droplet, like pulling the plug: unsaved data can be lost and it serves nothing until ' +
      'powered on. A powered-off droplet is still billed. Requires approval.',
    schema: dropletSchema,
    invalid: 'Invalid droplet: ' + invalidId,
  }, async ({ droplet_id }) => act(droplet_id, { type: 'power_off' }, 'digitalocean power off started'));

  tool('do_resize', {
    title: 'Resize a DigitalOcean droplet',
    description: 'Resize a droplet to another size slug (for example s-2vcpu-4gb); the droplet must be powered off. ' +
      'With disk false (default) only CPU and RAM change, which can be undone. With disk true the disk grows too, ' +
      'and that is PERMANENT: the droplet can never be resized back to a smaller disk. Requires approval.',
    schema: resizeSchema,
    invalid: 'Invalid resize: ' + invalidId + ' size is a size slug such as s-2vcpu-4gb, disk true or false.',
  }, async ({ droplet_id, size, disk }) => act(droplet_id, { type: 'resize', size, disk }, 'digitalocean resize started'));
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerDigitalOceanTools(server, createDigitalOceanApi()));
}
