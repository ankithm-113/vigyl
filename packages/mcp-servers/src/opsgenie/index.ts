#!/usr/bin/env node
/** Opsgenie MCP server: open alerts, one alert and who is on call, plus approved acknowledge, note and close. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { multiline } from '../shared/ci-http';
import { ConfigError, VendorError, bool, createJsonApi, num, runMain, str, strings, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-opsgenie';
const VERSION = SERVER_VERSION;

export const OPSGENIE_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  us: 'https://api.opsgenie.com',
  eu: 'https://api.eu.opsgenie.com',
});
export const MAX_ALERTS = 100;
export const MAX_ON_CALL_USERS = 10;
/** Shown in Opsgenie as the source of every change Vigyl makes. */
export const SOURCE = 'Vigyl';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  og_list_alerts: 'read',
  og_alert: 'read',
  og_who_is_on_call: 'read',
  og_ack_alert: 'write',
  og_add_note: 'write',
  // Closing an alert stops its notifications and escalation, as a PagerDuty resolve does.
  og_close_alert: 'destructive',
});

const ID = /^[A-Za-z0-9-]{1,100}$/;
const alertRef = {
  alert_id: z.string().regex(ID),
  identifier_type: z.enum(['id', 'tiny', 'alias']).default('id'),
};
const note = z.string().min(1).max(5000).refine(multiline);

const listSchema = z.object({
  priority: z.enum(['P1', 'P2', 'P3', 'P4', 'P5']).optional(),
  limit: z.number().int().min(1).max(MAX_ALERTS).default(20),
});
const alertSchema = z.object(alertRef);
const onCallSchema = z.object({
  schedule: z.string().regex(/^[A-Za-z0-9 _.()-]{1,100}$/),
  identifier_type: z.enum(['name', 'id']).default('name'),
});
const ackSchema = z.object({ ...alertRef, note: note.optional() });
const noteSchema = z.object({ ...alertRef, note });

const ALERT_HELP = 'alert_id is the alert id (letters, digits, dashes), identifier_type id, tiny or alias';

/** OPSGENIE_REGION picks the API host (us by default, or eu); no other host can be set. */
export function opsgenieBase(region: string | undefined): string {
  const value = (region?.trim() || 'us').toLowerCase();
  const host = Object.prototype.hasOwnProperty.call(OPSGENIE_HOSTS, value) ? OPSGENIE_HOSTS[value] : undefined;
  if (!host) throw new ConfigError('OPSGENIE_REGION must be us or eu.');
  return host;
}

export function createOpsgenieApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const key = env.OPSGENIE_API_KEY?.trim() ?? '';
  return createJsonApi({
    vendor: 'Opsgenie',
    base: opsgenieBase(env.OPSGENIE_REGION),
    credentials: [{ name: 'OPSGENIE_API_KEY', value: key }],
    headers: { Authorization: 'GenieKey ' + key },
    authHint: 'Check OPSGENIE_API_KEY.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;

/** A name, unless it is an email address: Opsgenie user names are emails, and those stay out. */
function notEmail(value: unknown, max = 100): string | undefined {
  const s = str(value, max);
  return s && !s.includes('@') ? s : undefined;
}

function alertView(value: unknown): Obj {
  const a = obj(value);
  return {
    id: str(a.id, 100),
    tiny_id: str(a.tinyId, 20),
    message: str(a.message, 300),
    status: str(a.status, 20),
    acknowledged: bool(a.acknowledged),
    snoozed: bool(a.snoozed),
    priority: str(a.priority, 5),
    count: num(a.count),
    tags: strings(a.tags, 20, 100),
    created_at: str(a.createdAt, 40),
    updated_at: str(a.updatedAt, 40),
  };
}

/** Details are key/value pairs written by integrations; a bounded set of strings. */
function details(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj(value)).slice(0, 30)) if (typeof v === 'string') out[k.slice(0, 100)] = v.slice(0, 500);
  return out;
}

export function registerOpsgenieTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'Opsgenie', TOOL_RISKS);
  const alertPath = (id: string): string => '/v2/alerts/' + encodeURIComponent(id);

  const change = async (id: string, type: string, action: string, payload: Obj, label: string) => {
    const res = obj(await api<unknown>('POST', alertPath(id) + '/' + action, { query: { identifierType: type }, body: { ...payload, source: SOURCE } }));
    // Opsgenie queues the change and answers 202 with a request id; it is applied a moment later.
    return dataResult(label, { alert_id: id, result: str(res.result, 100), request_id: str(res.requestId, 100), queued: true });
  };

  tool('og_list_alerts', {
    title: 'List open Opsgenie alerts',
    description: 'List open alerts, newest first, optionally of one priority (default 20, max ' + MAX_ALERTS + ').',
    schema: listSchema,
    invalid: 'Invalid filter: priority P1-P5, limit 1-' + MAX_ALERTS + '.',
  }, async ({ priority, limit }) => {
    const query = 'status:open' + (priority ? ' AND priority:' + priority : '');
    const res = obj(await api<unknown>('GET', '/v2/alerts', { query: { query, limit, sort: 'createdAt', order: 'desc' } }));
    return dataResult('opsgenie alerts', (Array.isArray(res.data) ? res.data : []).slice(0, limit).map(alertView));
  });

  tool('og_alert', {
    title: 'Get an Opsgenie alert',
    description: 'Show one alert with its description, entity and details.',
    schema: alertSchema,
    invalid: 'Invalid alert: ' + ALERT_HELP + '.',
  }, async ({ alert_id, identifier_type }) => {
    const res = obj(await api<unknown>('GET', alertPath(alert_id), { query: { identifierType: identifier_type } }));
    const a = obj(res.data);
    return dataResult('opsgenie alert', {
      ...alertView(a),
      alias: str(a.alias, 200),
      entity: str(a.entity, 300),
      description: str(a.description, 4000),
      details: details(a.details),
    });
  });

  tool('og_who_is_on_call', {
    title: 'Who is on call in Opsgenie',
    description: 'Show who is on call now in a schedule (by name or id): full names of people, and team or escalation names.',
    schema: onCallSchema,
    invalid: 'Invalid schedule: a name or id of letters, digits, spaces and _ . ( ) -, up to 100 characters.',
  }, async ({ schedule, identifier_type }) => {
    const res = obj(await api<unknown>('GET', '/v2/schedules/' + encodeURIComponent(schedule) + '/on-calls', {
      query: { scheduleIdentifierType: identifier_type, flat: false },
    }));
    const data = obj(res.data);
    const participants = (Array.isArray(data.onCallParticipants) ? data.onCallParticipants : []).map(obj).slice(0, 30);
    let lookups = 0;
    const onCall: Obj[] = [];
    for (const p of participants) {
      const type = str(p.type, 20);
      if (type !== 'user') {
        onCall.push({ type, name: notEmail(p.name) });
        continue;
      }
      // A user's name here is their email; ask for the full name instead and never show the email.
      let name: string | undefined;
      const id = str(p.id, 100);
      if (id && ID.test(id) && lookups < MAX_ON_CALL_USERS) {
        lookups += 1;
        try {
          name = notEmail(obj(obj(await api<unknown>('GET', '/v2/users/' + encodeURIComponent(id))).data).fullName);
        } catch (error) {
          if (!(error instanceof VendorError)) throw error;
        }
      }
      onCall.push(name ? { type, name } : { type, name_hidden: true });
    }
    return dataResult('opsgenie on call', { schedule: notEmail(obj(data._parent).name), on_call: onCall });
  });

  tool('og_ack_alert', {
    title: 'Acknowledge an Opsgenie alert',
    description: 'Acknowledge an alert, with an optional note. Acknowledging stops escalation to the next responder. Requires approval.',
    schema: ackSchema,
    invalid: 'Invalid acknowledge: ' + ALERT_HELP + '; note up to 5000 characters.',
  }, async ({ alert_id, identifier_type, note: text }) =>
    change(alert_id, identifier_type, 'acknowledge', text === undefined ? {} : { note: text }, 'opsgenie alert acknowledged'));

  tool('og_add_note', {
    title: 'Add a note to an Opsgenie alert',
    description: 'Add a note to an alert. Requires approval.',
    schema: noteSchema,
    invalid: 'Invalid note: ' + ALERT_HELP + '; note 1-5000 characters.',
  }, async ({ alert_id, identifier_type, note: text }) =>
    change(alert_id, identifier_type, 'notes', { note: text }, 'opsgenie note added'));

  tool('og_close_alert', {
    title: 'Close an Opsgenie alert',
    description: 'Close an alert, with an optional note. Closing stops all notifications and escalation for it. Destructive; requires approval.',
    schema: ackSchema,
    invalid: 'Invalid close: ' + ALERT_HELP + '; note up to 5000 characters.',
  }, async ({ alert_id, identifier_type, note: text }) =>
    change(alert_id, identifier_type, 'close', text === undefined ? {} : { note: text }, 'opsgenie alert closed'));
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerOpsgenieTools(server, createOpsgenieApi()));
}
