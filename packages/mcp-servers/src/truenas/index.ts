#!/usr/bin/env node
/** TrueNAS SCALE MCP server (home-lab mode): pools, datasets, alerts and disks, plus approved scrubs and snapshots. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, bool, num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { createSelfHostedApi, privateHttpAllowed, selfHostedUrl } from '../shared/self-hosted';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-truenas';

/** A scrub loads the disks for hours and a snapshot holds space, so both wait for a person. Nothing here deletes. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  truenas_pools: 'read',
  truenas_datasets: 'read',
  truenas_alerts: 'read',
  truenas_disks: 'read',
  truenas_scrub_start: 'write',
  truenas_snapshot_create: 'write',
});

const POOL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,49}$/;
const DATASET = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/;
const SNAPSHOT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;

const pool = z.string().regex(POOL);
const dataset = z.string().regex(DATASET).refine((value) => !value.includes('..') && !value.includes('//') && !value.endsWith('/'));

export function createTrueNasApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const key = env.TRUENAS_API_KEY?.trim() ?? '';
  return createSelfHostedApi({
    vendor: 'TrueNAS',
    url: selfHostedUrl('TRUENAS_URL', env.TRUENAS_URL, privateHttpAllowed(env, 'TRUENAS_ALLOW_PRIVATE_HTTP'), 'TRUENAS_ALLOW_PRIVATE_HTTP'),
    apiPath: '/api/v2.0',
    credentials: [{ name: 'TRUENAS_API_KEY', value: key }],
    headers: { Authorization: 'Bearer ' + key },
    authHint: 'Check TRUENAS_API_KEY.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** TrueNAS wraps sizes as {parsed, rawvalue, value}. */
const parsed = (value: unknown): number | undefined => num(obj(value).parsed) ?? num(value);

function poolView(value: unknown): Obj {
  const p = obj(value);
  const scan = obj(p.scan);
  return {
    id: num(p.id),
    name: str(p.name, 50),
    status: str(p.status, 20),
    healthy: bool(p.healthy),
    size_bytes: num(p.size),
    allocated_bytes: num(p.allocated),
    free_bytes: num(p.free),
    last_scan: { function: str(scan.function, 20), state: str(scan.state, 20), errors: num(scan.errors), end: str(obj(scan.end_time).$date, 40) ?? num(obj(scan.end_time).$date) },
  };
}

function datasetView(value: unknown): Obj {
  const d = obj(value);
  return {
    name: str(d.name, 200),
    type: str(d.type, 20),
    used_bytes: parsed(d.used),
    available_bytes: parsed(d.available),
    compression: str(obj(d.compression).value, 20),
    encrypted: bool(d.encrypted),
  };
}

function alertView(value: unknown): Obj {
  const a = obj(value);
  return {
    level: str(a.level, 20),
    text: str(a.formatted, 500) ?? str(a.text, 500),
    klass: str(a.klass, 60),
    dismissed: bool(a.dismissed),
    when: num(obj(a.datetime).$date) ?? str(a.datetime, 40),
  };
}

function diskView(value: unknown): Obj {
  const d = obj(value);
  return {
    name: str(d.name, 30),
    model: str(d.model, 60),
    serial: str(d.serial, 60),
    size_bytes: num(d.size),
    type: str(d.type, 10),
    pool: str(d.pool, 50),
    temperature_c: num(d.temperature),
  };
}

export function registerTrueNasTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'TrueNAS', TOOL_RISKS);

  tool('truenas_pools', {
    title: 'List TrueNAS pools',
    description: 'List storage pools: status, health, size, free space and the last scrub.',
    schema: z.object({}),
    invalid: 'truenas_pools takes no arguments.',
  }, async () => {
    const res = await api<unknown>('GET', '/pool');
    return dataResult('truenas pools', list(res).slice(0, 50).map(poolView));
  });

  tool('truenas_datasets', {
    title: 'List TrueNAS datasets',
    description: 'List datasets and zvols with used and available space, optionally of one pool (default 50, max 200).',
    schema: z.object({ pool: pool.optional(), limit: z.number().int().min(1).max(200).default(50) }),
    invalid: 'Invalid filter: pool is a pool name, limit 1-200.',
  }, async ({ pool: name, limit }) => {
    const res = await api<unknown>('GET', '/pool/dataset', { query: { pool: name, limit } });
    return dataResult('truenas datasets', list(res).slice(0, limit).map(datasetView));
  });

  tool('truenas_alerts', {
    title: 'List TrueNAS alerts',
    description: 'List current alerts (dismissed ones are left out unless asked for).',
    schema: z.object({ include_dismissed: z.boolean().default(false) }),
    invalid: 'include_dismissed is true or false.',
  }, async ({ include_dismissed }) => {
    const res = await api<unknown>('GET', '/alert/list');
    const alerts = list(res).map(alertView).filter((a) => include_dismissed || a.dismissed !== true);
    return dataResult('truenas alerts', { count: alerts.length, alerts: alerts.slice(0, 100) });
  });

  tool('truenas_disks', {
    title: 'List TrueNAS disks with SMART results',
    description: 'List disks (model, serial, size, pool) and their most recent SMART test results where this TrueNAS version reports them.',
    schema: z.object({}),
    invalid: 'truenas_disks takes no arguments.',
  }, async () => {
    const disks = await api<unknown>('GET', '/disk');
    let smart: Record<string, Obj[]> | string = 'not available from this TrueNAS version';
    try {
      const results = await api<unknown>('GET', '/smart/test/results');
      const byDisk: Record<string, Obj[]> = {};
      for (const entry of list(results).slice(0, 200)) {
        const e = obj(entry);
        const disk = str(e.disk, 30);
        if (!disk) continue;
        byDisk[disk] = list(e.tests).slice(0, 3).map((t) => {
          const test = obj(t);
          return { description: str(test.description, 40), status: str(test.status, 20), lifetime_hours: num(test.lifetime), remaining: num(test.remaining) };
        });
      }
      smart = byDisk;
    } catch (error) {
      if (!(error instanceof VendorError)) throw error;
    }
    return dataResult('truenas disks', { disks: list(disks).slice(0, 100).map(diskView), smart });
  });

  tool('truenas_scrub_start', {
    title: 'Start a TrueNAS scrub',
    description: 'Start a scrub of one pool now. It reads every block and slows the pool for hours. Requires approval.',
    schema: z.object({ pool }),
    invalid: 'Invalid pool: a pool name.',
  }, async ({ pool: name }) => {
    const res = await api<unknown>('POST', '/pool/scrub/run', { body: { name, threshold: 0 } });
    return dataResult('truenas scrub started', { pool: name, job_id: num(res) });
  });

  tool('truenas_snapshot_create', {
    title: 'Create a TrueNAS snapshot',
    description: 'Take a ZFS snapshot of one dataset (not recursive). It holds space as the data changes. Requires approval.',
    schema: z.object({ dataset, name: z.string().regex(SNAPSHOT).optional() }),
    invalid: 'Invalid snapshot: dataset is pool/dataset, name 1-100 letters, digits, _ . : or -.',
  }, async ({ dataset: path, name }) => {
    const iso = new Date().toISOString();
    const snapshot = name ?? 'vigyl-' + iso.slice(0, 10) + '-' + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19);
    const res = await api<unknown>('POST', '/zfs/snapshot', { body: { dataset: path, name: snapshot, recursive: false } });
    return dataResult('truenas snapshot created', { dataset: path, name: snapshot, id: str(obj(res).id, 300) ?? str(obj(res).name, 300) });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, SERVER_VERSION, (server) => registerTrueNasTools(server, createTrueNasApi()));
}
