#!/usr/bin/env node
/** incident.io MCP server: open incidents, one incident, severities and statuses, plus approved declare and status change. */
import { SERVER_VERSION } from '../shared/version';
import { randomUUID } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { multiline } from '../shared/ci-http';
import { VendorError, createJsonApi, num, runMain, str, text, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-incidentio';
const VERSION = SERVER_VERSION;

export const INCIDENTIO_BASE = 'https://api.incident.io';
export const MAX_INCIDENTS = 50;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  iio_list_incidents: 'read',
  iio_incident: 'read',
  iio_list_severities: 'read',
  iio_list_statuses: 'read',
  iio_create_incident: 'write',
  iio_update_status: 'write',
});

/** incident.io ids are ULIDs; an incident may also be named by its numeric reference. */
const id = z.string().regex(/^[0-9A-Za-z]{1,40}$/);

const listSchema = z.object({
  status_category: z.enum(['live', 'triage', 'paused', 'learning']).default('live'),
  limit: z.number().int().min(1).max(MAX_INCIDENTS).default(20),
});
const incidentSchema = z.object({ incident_id: id });
const emptySchema = z.object({});
const createSchema = z.object({
  name: text(1, 200),
  severity_id: id,
  summary: z.string().min(1).max(5000).refine(multiline).optional(),
  visibility: z.enum(['public', 'private']).default('public'),
});
const statusSchema = z.object({ incident_id: id, status_id: id });

export function createIncidentioApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const key = env.INCIDENTIO_API_KEY?.trim() ?? '';
  return createJsonApi({
    vendor: 'incident.io',
    base: INCIDENTIO_BASE,
    credentials: [{ name: 'INCIDENTIO_API_KEY', value: key }],
    headers: { Authorization: 'Bearer ' + key },
    authHint: 'Check INCIDENTIO_API_KEY.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const list = (value: unknown): Obj[] => (Array.isArray(value) ? value.map(obj) : []);

/** Role holders by name only; their emails and Slack ids are left out. */
function roles(value: unknown): Obj[] {
  return list(value).slice(0, 20).map((r) => ({
    role: str(obj(r.role).name, 60),
    assignee: str(obj(r.assignee).name, 100),
  })).filter((r) => r.assignee !== undefined);
}

function incidentView(value: unknown, summaryMax: number): Obj {
  const i = obj(value);
  return {
    id: str(i.id, 40),
    reference: str(i.reference, 30),
    name: str(i.name, 300),
    status: str(obj(i.incident_status).name, 60),
    status_category: str(obj(i.incident_status).category, 30),
    severity: str(obj(i.severity).name, 60),
    type: str(obj(i.incident_type).name, 60),
    summary: str(i.summary, summaryMax),
    created_at: str(i.created_at, 40),
    updated_at: str(i.updated_at, 40),
    link: str(i.permalink, 300),
    roles: roles(i.incident_role_assignments),
  };
}

export function registerIncidentioTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'incident.io', TOOL_RISKS);

  const severities = async (): Promise<Obj[]> =>
    list(obj(await api<unknown>('GET', '/v1/severities')).severities).slice(0, 50).map((s) => ({
      id: str(s.id, 40), name: str(s.name, 60), rank: num(s.rank), description: str(s.description, 300),
    }));
  const statuses = async (): Promise<Obj[]> =>
    list(obj(await api<unknown>('GET', '/v1/incident_statuses')).incident_statuses).slice(0, 50).map((s) => ({
      id: str(s.id, 40), name: str(s.name, 60), category: str(s.category, 30), rank: num(s.rank),
    }));

  tool('iio_list_incidents', {
    title: 'List incident.io incidents',
    description: 'List incidents in a status category: live (open, the default), triage, paused or learning (default 20, max ' + MAX_INCIDENTS + ').',
    schema: listSchema,
    invalid: 'Invalid filter: status_category live, triage, paused or learning; limit 1-' + MAX_INCIDENTS + '.',
  }, async ({ status_category, limit }) => {
    const res = obj(await api<unknown>('GET', '/v2/incidents', { query: { page_size: limit, 'status_category[one_of]': status_category } }));
    return dataResult('incidentio incidents', list(res.incidents).slice(0, limit).map((i) => incidentView(i, 300)));
  });

  tool('iio_incident', {
    title: 'Get an incident.io incident',
    description: 'Show one incident: status, severity, summary, roles (names only) and link.',
    schema: incidentSchema,
    invalid: 'Invalid incident: incident_id is the incident id (letters and digits).',
  }, async ({ incident_id }) => {
    const res = obj(await api<unknown>('GET', '/v2/incidents/' + incident_id));
    return dataResult('incidentio incident', incidentView(res.incident, 4000));
  });

  tool('iio_list_severities', {
    title: 'List incident.io severities',
    description: 'List the severities (ids for iio_create_incident).',
    schema: emptySchema,
    invalid: 'This tool takes no arguments.',
  }, async () => dataResult('incidentio severities', await severities()));

  tool('iio_list_statuses', {
    title: 'List incident.io statuses',
    description: 'List the incident statuses (ids for iio_update_status).',
    schema: emptySchema,
    invalid: 'This tool takes no arguments.',
  }, async () => dataResult('incidentio statuses', await statuses()));

  tool('iio_create_incident', {
    title: 'Declare an incident.io incident',
    description: 'Declare an incident with a name, a severity id from iio_list_severities and an optional summary. This opens an incident channel and may page people. Requires approval.',
    schema: createSchema,
    invalid: 'Invalid incident: name 1-200 characters on one line, severity_id from iio_list_severities, summary up to 5000 characters, visibility public or private.',
  }, async ({ name, severity_id, summary, visibility }) => {
    const severity = (await severities()).find((s) => s.id === severity_id);
    if (!severity) throw new VendorError('Severity ' + severity_id + ' is not one of the severities. See iio_list_severities.');
    const payload: Obj = { idempotency_key: randomUUID(), name, severity_id, visibility, mode: 'standard' };
    if (summary !== undefined) payload.summary = summary;
    const res = obj(await api<unknown>('POST', '/v2/incidents', { body: payload }));
    const created = obj(res.incident);
    if (!str(created.id)) throw new VendorError('incident.io did not return the new incident.');
    return dataResult('incidentio incident declared', {
      id: str(created.id, 40), reference: str(created.reference, 30), severity: severity.name, link: str(created.permalink, 300),
    });
  });

  tool('iio_update_status', {
    title: 'Change an incident.io incident status',
    description: 'Move an incident to a status id from iio_list_statuses; the incident channel is told. Requires approval.',
    schema: statusSchema,
    invalid: 'Invalid status change: incident_id is the incident id, status_id from iio_list_statuses.',
  }, async ({ incident_id, status_id }) => {
    const status = (await statuses()).find((s) => s.id === status_id);
    if (!status) throw new VendorError('Status ' + status_id + ' is not one of the incident statuses. See iio_list_statuses.');
    const res = obj(await api<unknown>('POST', '/v2/incidents/' + incident_id + '/actions/edit', {
      body: { incident: { incident_status_id: status_id }, notify_incident_channel: true },
    }));
    const updated = obj(res.incident);
    return dataResult('incidentio incident updated', {
      incident_id, status: str(obj(updated.incident_status).name, 60) ?? status.name,
    });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerIncidentioTools(server, createIncidentioApi()));
}
