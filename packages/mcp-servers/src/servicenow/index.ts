#!/usr/bin/env node
/** ServiceNow MCP server: incidents by encoded query and one incident with its last notes, plus approved create, work note and resolve. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { multiline } from '../shared/ci-http';
import { ConfigError, VendorError, createJsonApi, runMain, str, text, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import { basicAuth } from '../shared/http-json';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-servicenow';
const VERSION = SERVER_VERSION;

export const MAX_INCIDENTS = 50;
export const MAX_QUERY = 500;
export const MAX_NOTES = 5;
/** ServiceNow's incident state for Resolved. */
export const RESOLVED_STATE = '6';
export const DEFAULT_QUERY = 'active=true';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  sn_list_incidents: 'read',
  sn_incident: 'read',
  sn_create_incident: 'write',
  sn_add_work_note: 'write',
  // Resolving closes the incident for the caller and stops the SLA clock.
  sn_resolve_incident: 'destructive',
});

/** Only these columns are asked for: no caller, no opened_by, no email addresses. */
export const LIST_FIELDS = ['sys_id', 'number', 'short_description', 'state', 'priority', 'impact', 'urgency', 'category',
  'assigned_to', 'assignment_group', 'opened_at', 'sys_updated_on'];
const DETAIL_FIELDS = [...LIST_FIELDS, 'description', 'close_code', 'close_notes', 'resolved_at'];

const SYS_ID = /^[0-9a-f]{32}$/;
const NUMBER = /^INC[0-9]{7,12}$/;
const incidentRef = z.string().max(32).refine((v) => NUMBER.test(v) || SYS_ID.test(v));
const longText = z.string().min(1).max(4000).refine(multiline);
const level = z.enum(['1', '2', '3']);

/**
 * An encoded query is a filter, but a value starting with javascript: runs as
 * a server-side script on many instances. That prefix is refused outright, in
 * any case; the rest is printable text of bounded length, sent as a parameter.
 */
export function isSafeQuery(value: string): boolean {
  return !value.toLowerCase().includes('javascript');
}

const listSchema = z.object({
  query: text(1, MAX_QUERY).refine(isSafeQuery).default(DEFAULT_QUERY),
  limit: z.number().int().min(1).max(MAX_INCIDENTS).default(20),
});
const incidentSchema = z.object({ incident: incidentRef });
const createSchema = z.object({
  short_description: text(1, 160),
  description: longText.optional(),
  urgency: level.optional(),
  impact: level.optional(),
  category: text(1, 40).optional(),
});
const noteSchema = z.object({ incident: incidentRef, note: longText });
const resolveSchema = z.object({
  incident: incidentRef,
  close_notes: longText,
  close_code: text(1, 80).default('Solution provided'),
});

const INCIDENT_HELP = 'incident is a number such as INC0010001 or a 32-character sys_id';

/** SERVICENOW_INSTANCE is <name>.service-now.com; it is always reached over https and nothing else is accepted. */
export function servicenowBase(raw: string | undefined): string {
  let value = raw?.trim().toLowerCase() ?? '';
  if (!value) throw new ConfigError('SERVICENOW_INSTANCE is not set. Use <name>.service-now.com.');
  if (value.startsWith('https://')) value = value.slice('https://'.length);
  while (value.endsWith('/')) value = value.slice(0, -1);
  const suffix = '.service-now.com';
  const name = value.endsWith(suffix) ? value.slice(0, -suffix.length) : '';
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    throw new ConfigError('SERVICENOW_INSTANCE must be <name>.service-now.com (https only, no path).');
  }
  return 'https://' + name + suffix + '/api/now';
}

/** SERVICENOW_TOKEN (OAuth bearer) wins; otherwise SERVICENOW_USER + SERVICENOW_PASSWORD (basic). */
export function createServicenowApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const base = servicenowBase(env.SERVICENOW_INSTANCE);
  const token = env.SERVICENOW_TOKEN?.trim() ?? '';
  const user = env.SERVICENOW_USER?.trim() ?? '';
  const password = env.SERVICENOW_PASSWORD ?? '';
  const bearer = token.length > 0;
  return createJsonApi({
    vendor: 'ServiceNow',
    base,
    credentials: bearer
      ? [{ name: 'SERVICENOW_TOKEN', value: token }]
      : [{ name: 'SERVICENOW_USER', value: user }, { name: 'SERVICENOW_PASSWORD', value: password }],
    headers: { Authorization: bearer ? 'Bearer ' + token : basicAuth(user, password) },
    authHint: bearer ? 'Check SERVICENOW_TOKEN.' : 'Check SERVICENOW_USER and SERVICENOW_PASSWORD.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const rows = (value: unknown): Obj[] => (Array.isArray(obj(value).result) ? (obj(value).result as unknown[]).map(obj) : []);

/** With display values on, references (assigned_to, assignment_group) arrive as display names. */
function incidentView(r: Obj): Obj {
  return {
    number: str(r.number, 20),
    sys_id: str(r.sys_id, 32),
    short_description: str(r.short_description, 300),
    state: str(r.state, 40),
    priority: str(r.priority, 40),
    impact: str(r.impact, 40),
    urgency: str(r.urgency, 40),
    category: str(r.category, 60),
    assigned_to: str(r.assigned_to, 100),
    assignment_group: str(r.assignment_group, 100),
    opened_at: str(r.opened_at, 40),
    updated_at: str(r.sys_updated_on, 40),
  };
}

const display = { sysparm_display_value: 'true', sysparm_exclude_reference_link: 'true' };

export function registerServicenowTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'ServiceNow', TOOL_RISKS);

  const find = async (incident: string, fields: string[]): Promise<Obj> => {
    const res = await api<unknown>('GET', '/table/incident', {
      query: { sysparm_query: (NUMBER.test(incident) ? 'number=' : 'sys_id=') + incident, sysparm_limit: 1, sysparm_fields: fields.join(','), ...display },
    });
    const row = rows(res)[0];
    const sysId = str(row?.sys_id, 32);
    if (!row || !sysId || !SYS_ID.test(sysId)) throw new VendorError('ServiceNow has no incident ' + incident + ' (or the account cannot read it).');
    return row;
  };
  const update = async (incident: string, change: Obj, label: string) => {
    const row = await find(incident, ['sys_id', 'number']);
    const res = await api<unknown>('PATCH', '/table/incident/' + String(row.sys_id), {
      query: { sysparm_fields: 'sys_id,number,state', ...display }, body: change,
    });
    const after = obj(obj(res).result);
    return dataResult(label, { number: str(after.number, 20) ?? str(row.number, 20), sys_id: str(row.sys_id, 32), state: str(after.state, 40) });
  };

  tool('sn_list_incidents', {
    title: 'List ServiceNow incidents',
    description: 'List incidents matching an encoded query (default ' + DEFAULT_QUERY + ', newest change first; up to ' + MAX_QUERY + ' characters, default 20, max ' + MAX_INCIDENTS + ').',
    schema: listSchema,
    invalid: 'Invalid query: 1-' + MAX_QUERY + ' printable characters, no javascript; limit 1-' + MAX_INCIDENTS + '.',
  }, async ({ query, limit }) => {
    const ordered = query.includes('ORDERBY') ? query : query + '^ORDERBYDESCsys_updated_on';
    const res = await api<unknown>('GET', '/table/incident', {
      query: { sysparm_query: ordered, sysparm_limit: limit, sysparm_fields: LIST_FIELDS.join(','), ...display },
    });
    return dataResult('servicenow incidents', rows(res).slice(0, limit).map(incidentView));
  });

  tool('sn_incident', {
    title: 'Get a ServiceNow incident',
    description: 'Show one incident with its description, resolution and the last ' + MAX_NOTES + ' work notes and comments (text only, no authors).',
    schema: incidentSchema,
    invalid: 'Invalid incident: ' + INCIDENT_HELP + '.',
  }, async ({ incident }) => {
    const row = await find(incident, DETAIL_FIELDS);
    let notes: Obj[] | undefined;
    try {
      const journal = await api<unknown>('GET', '/table/sys_journal_field', {
        query: {
          sysparm_query: 'element_id=' + String(row.sys_id) + '^elementINwork_notes,comments^ORDERBYDESCsys_created_on',
          sysparm_limit: MAX_NOTES, sysparm_fields: 'element,value,sys_created_on',
        },
      });
      notes = rows(journal).slice(0, MAX_NOTES).map((n) => ({ kind: str(n.element, 20), created: str(n.sys_created_on, 40), text: str(n.value, 2000) }));
    } catch (error) {
      // Many roles cannot read the journal table; the incident itself is still useful.
      if (!(error instanceof VendorError)) throw error;
    }
    return dataResult('servicenow incident', {
      ...incidentView(row),
      description: str(row.description, 4000),
      close_code: str(row.close_code, 80),
      close_notes: str(row.close_notes, 4000),
      resolved_at: str(row.resolved_at, 40),
      notes: notes ?? 'not readable with this account',
    });
  });

  tool('sn_create_incident', {
    title: 'Create a ServiceNow incident',
    description: 'Open an incident with a short description, optional description, urgency and impact (1 high to 3 low) and category. Requires approval.',
    schema: createSchema,
    invalid: 'Invalid incident: short_description 1-160 characters on one line, description up to 4000, urgency and impact 1, 2 or 3, category up to 40.',
  }, async (input) => {
    const fields: Obj = {};
    for (const [key, value] of Object.entries(input)) if (value !== undefined) fields[key] = value;
    const res = await api<unknown>('POST', '/table/incident', { query: { sysparm_fields: 'sys_id,number,state', ...display }, body: fields });
    const created = obj(obj(res).result);
    if (!str(created.number)) throw new VendorError('ServiceNow did not return the new incident number.');
    return dataResult('servicenow incident created', { number: str(created.number, 20), sys_id: str(created.sys_id, 32), state: str(created.state, 40) });
  });

  tool('sn_add_work_note', {
    title: 'Add a ServiceNow work note',
    description: 'Add an internal work note to an incident. Requires approval.',
    schema: noteSchema,
    invalid: 'Invalid work note: ' + INCIDENT_HELP + '; note 1-4000 characters.',
  }, async ({ incident, note }) => update(incident, { work_notes: note }, 'servicenow work note added'));

  tool('sn_resolve_incident', {
    title: 'Resolve a ServiceNow incident',
    description: 'Resolve an incident with close notes and a resolution code (default "Solution provided"). Destructive; requires approval.',
    schema: resolveSchema,
    invalid: 'Invalid resolve: ' + INCIDENT_HELP + '; close_notes 1-4000 characters; close_code up to 80 characters.',
  }, async ({ incident, close_notes, close_code }) =>
    update(incident, { state: RESOLVED_STATE, close_code, close_notes }, 'servicenow incident resolved'));
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerServicenowTools(server, createServicenowApi()));
}
