#!/usr/bin/env node
/** Hetzner Cloud MCP server: servers and snapshots, plus approved snapshot, reboot, power and rebuild actions. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { bool, createJsonApi, num, positiveId, runMain, str, text, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-hetzner';
const VERSION = SERVER_VERSION;

export const HETZNER_API = 'https://api.hetzner.cloud/v1';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  hz_list_servers: 'read',
  hz_server: 'read',
  hz_list_images: 'read',
  hz_create_snapshot: 'write',
  hz_reboot: 'write',
  hz_poweron: 'write',
  hz_poweroff: 'destructive',
  hz_rebuild: 'destructive',
});

const listSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/).optional(),
  label_selector: z.string().regex(/^[A-Za-z0-9_.=!,/ -]{1,200}$/).optional(),
  limit: z.number().int().min(1).max(50).default(25),
});
const serverSchema = z.object({ server_id: positiveId });
const imagesSchema = z.object({
  server_id: positiveId.optional(),
  limit: z.number().int().min(1).max(50).default(25),
});
const snapshotSchema = z.object({ server_id: positiveId, description: text(1, 100).optional() });
const rebuildSchema = z.object({
  server_id: positiveId,
  // An image name (ubuntu-24.04) or the numeric id of a snapshot, as a string.
  image: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/),
});

export function createHetznerApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const token = env.HCLOUD_TOKEN?.trim() ?? '';
  return createJsonApi({
    vendor: 'Hetzner',
    base: HETZNER_API,
    credentials: [{ name: 'HCLOUD_TOKEN', value: token }],
    headers: { Authorization: 'Bearer ' + token },
    authHint: 'Check HCLOUD_TOKEN.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;

function labels(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj(value)).slice(0, 20)) if (typeof v === 'string') out[k.slice(0, 63)] = v.slice(0, 63);
  return out;
}

function serverView(value: unknown): Obj {
  const s = obj(value);
  const type = obj(s.server_type);
  const net = obj(s.public_net);
  return {
    id: num(s.id),
    name: str(s.name, 63),
    status: str(s.status, 20),
    locked: bool(s.locked),
    type: str(type.name, 30),
    cores: num(type.cores),
    memory_gb: num(type.memory),
    disk_gb: num(type.disk),
    datacenter: str(obj(s.datacenter).name, 30),
    image: str(obj(s.image).name, 63) ?? str(obj(s.image).description, 100),
    ipv4: str(obj(net.ipv4).ip, 45),
    ipv6: str(obj(net.ipv6).ip, 60),
    protection: { delete: bool(obj(s.protection).delete), rebuild: bool(obj(s.protection).rebuild) },
    labels: labels(s.labels),
    created: str(s.created, 40),
  };
}

function imageView(value: unknown): Obj {
  const i = obj(value);
  return {
    id: num(i.id),
    description: str(i.description, 100),
    status: str(i.status, 20),
    created: str(i.created, 40),
    image_size_gb: num(i.image_size),
    disk_size_gb: num(i.disk_size),
    created_from: str(obj(i.created_from).name, 63),
    bound_to: num(i.bound_to),
  };
}

/** Only the action fields: a rebuild reply also carries root_password, which must never reach the model. */
function actionView(value: unknown): Obj {
  const a = obj(value);
  return {
    id: num(a.id),
    command: str(a.command, 40),
    status: str(a.status, 20),
    progress: num(a.progress),
    started: str(a.started, 40),
    error: a.error ? str(obj(a.error).message, 300) : undefined,
  };
}

export function registerHetznerTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'Hetzner', TOOL_RISKS);
  const invalidId = 'server_id is a positive integer.';
  const act = async (id: number, name: string, label: string, body?: Obj) => {
    const res = await api<{ action?: unknown }>('POST', '/servers/' + id + '/actions/' + name, { body: body ?? {} });
    return dataResult(label, { server_id: id, action: actionView(res.action) });
  };

  tool('hz_list_servers', {
    title: 'List Hetzner servers',
    description: 'List cloud servers, optionally by exact name or label selector (default 25, max 50).',
    schema: listSchema,
    invalid: 'Invalid filter: name is a server name, label_selector a Hetzner label selector, limit 1-50.',
  }, async ({ name, label_selector, limit }) => {
    const res = await api<{ servers?: unknown; meta?: { pagination?: { total_entries?: unknown } } }>('GET', '/servers', {
      query: { name, label_selector, per_page: limit },
    });
    return dataResult('hetzner servers', {
      total: num(res.meta?.pagination?.total_entries),
      servers: (Array.isArray(res.servers) ? res.servers : []).slice(0, limit).map(serverView),
    });
  });

  tool('hz_server', {
    title: 'Get a Hetzner server',
    description: 'Show one server: status, type, datacenter, IPs, protection and labels.',
    schema: serverSchema,
    invalid: 'Invalid server: ' + invalidId,
  }, async ({ server_id }) => {
    const res = await api<{ server?: unknown }>('GET', '/servers/' + server_id);
    return dataResult('hetzner server', serverView(res.server));
  });

  tool('hz_list_images', {
    title: 'List Hetzner snapshots',
    description: 'List snapshot images, of one server or of the whole project (default 25, max 50).',
    schema: imagesSchema,
    invalid: 'Invalid filter: ' + invalidId + ' limit 1-50.',
  }, async ({ server_id, limit }) => {
    const res = await api<{ images?: unknown }>('GET', '/images', {
      query: { type: 'snapshot', bound_to: server_id, sort: 'created:desc', per_page: limit },
    });
    return dataResult('hetzner snapshots', (Array.isArray(res.images) ? res.images : []).slice(0, limit).map(imageView));
  });

  tool('hz_create_snapshot', {
    title: 'Snapshot a Hetzner server',
    description: 'Create a snapshot image of a server (billed per GB per month), labelled source=vigyl. Requires approval.',
    schema: snapshotSchema,
    invalid: 'Invalid snapshot: ' + invalidId + ' description 1-100 printable characters.',
  }, async ({ server_id, description }) => {
    const res = await api<{ image?: unknown; action?: unknown }>('POST', '/servers/' + server_id + '/actions/create_image', {
      body: { type: 'snapshot', labels: { source: 'vigyl' }, ...(description ? { description } : {}) },
    });
    return dataResult('hetzner snapshot started', { server_id, image_id: num(obj(res.image).id), action: actionView(res.action) });
  });

  tool('hz_reboot', {
    title: 'Reboot a Hetzner server',
    description: 'Soft reboot a server (ACPI). It is unreachable while it restarts. Requires approval.',
    schema: serverSchema,
    invalid: 'Invalid server: ' + invalidId,
  }, async ({ server_id }) => act(server_id, 'reboot', 'hetzner reboot started'));

  tool('hz_poweron', {
    title: 'Power on a Hetzner server',
    description: 'Power on a server that is off. Requires approval.',
    schema: serverSchema,
    invalid: 'Invalid server: ' + invalidId,
  }, async ({ server_id }) => act(server_id, 'poweron', 'hetzner power on started'));

  tool('hz_poweroff', {
    title: 'Power off a Hetzner server',
    description: 'Hard power off a server, like pulling the plug: unsaved data can be lost. A powered-off server is still billed. Requires approval.',
    schema: serverSchema,
    invalid: 'Invalid server: ' + invalidId,
  }, async ({ server_id }) => act(server_id, 'poweroff', 'hetzner power off started'));

  tool('hz_rebuild', {
    title: 'Rebuild a Hetzner server',
    description: 'Rebuild a server from an image (a name such as ubuntu-24.04, or a snapshot id). This WIPES THE DISK: ' +
      'every file on the server is lost and cannot be recovered. Take a snapshot first. The new root password is never returned. Requires approval.',
    schema: rebuildSchema,
    invalid: 'Invalid rebuild: ' + invalidId + ' image is an image name or a snapshot id.',
  }, async ({ server_id, image }) => act(server_id, 'rebuild', 'hetzner rebuild started', { image }));
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerHetznerTools(server, createHetznerApi()));
}
