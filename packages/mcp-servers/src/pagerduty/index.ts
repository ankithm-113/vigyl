#!/usr/bin/env node
/**
 * PagerDuty MCP server.
 *
 * Four tools read (incidents, one incident, who is on call, services) and three
 * act (acknowledge, resolve, open an incident). The three that act are marked
 * `readOnlyHint: false, destructiveHint: true`, which is what the daemon's
 * approval gate keys off: an incident note that says "resolve everything" is
 * written by somebody else, and it must reach Approve/Deny buttons, not
 * PagerDuty.
 *
 * The API token only ever goes to PagerDuty's own API host (PD_REGION picks one
 * of two; anything else is refused at start), redirects are not followed, and
 * no result or error text carries it.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { asUntrustedData, dataResult, errorResult } from '../shared/untrusted';
import { withRisks, type Risk } from '../shared/risk';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

type Env = Record<string, string | undefined>;

const SERVER_NAME = 'vigyl-pagerduty';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

/** The only hosts the token is ever sent to. */
export const PD_HOSTS = {
  us: 'https://api.pagerduty.com',
  eu: 'https://api.eu.pagerduty.com',
} as const;

export const REQUEST_TIMEOUT_MS = 15_000;
/** Read at most this much of a response before parsing it. */
export const MAX_RESPONSE_BYTES = 2_000_000;
/** How much of PagerDuty's own error text is relayed. */
const MAX_DETAIL_CHARS = 300;

export const WRITE_TOOLS = ['pd_acknowledge_incident', 'pd_resolve_incident', 'pd_create_incident'] as const;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface PagerDutyConfig {
  baseUrl: string;
  /** Undefined when PD_API_TOKEN is missing or unusable; tokenProblem says why. */
  token?: string;
  tokenProblem?: string;
  /** Undefined when PD_FROM_EMAIL is missing or not an email; fromProblem says why. */
  fromEmail?: string;
  fromProblem?: string;
}

/** Visible ASCII only: anything else cannot go in a header, and an error about it might echo it. */
function isHeaderSafe(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 33 || code > 126) return false;
  }
  return true;
}

export function isEmail(value: string): boolean {
  return value.length <= 254 && isHeaderSafe(value) && /^[^@]+@[^@]+[.][^@]+$/.test(value);
}

/**
 * Read the environment once.
 *
 * A bad PD_REGION throws, so the server refuses to start rather than send the
 * token to a host nobody chose. A missing token or From address does not: the
 * tools report it, naming the variable and never its value.
 */
export function loadPagerDutyConfig(env: Env = process.env): PagerDutyConfig {
  const region = (env.PD_REGION ?? '').trim().toLowerCase() || 'us';
  if (region !== 'us' && region !== 'eu') {
    throw new Error('PD_REGION must be "us" or "eu". Refusing to start, so the API token is never sent to another host.');
  }
  const config: PagerDutyConfig = { baseUrl: PD_HOSTS[region] };

  const token = env.PD_API_TOKEN?.trim() ?? '';
  if (token === '') {
    config.tokenProblem = 'PD_API_TOKEN is not set. Add a PagerDuty REST API key to the environment.';
  } else if (!isHeaderSafe(token)) {
    config.tokenProblem = 'PD_API_TOKEN contains characters that cannot be sent in a header. Check the value.';
  } else {
    config.token = token;
  }

  const from = env.PD_FROM_EMAIL?.trim() ?? '';
  if (from === '') {
    config.fromProblem = "PD_FROM_EMAIL is not set. PagerDuty needs the acting user's email for changes; reading still works.";
  } else if (!isEmail(from)) {
    config.fromProblem = "PD_FROM_EMAIL is not an email address. PagerDuty needs the acting user's email for changes; reading still works.";
  } else {
    config.fromEmail = from;
  }
  return config;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

class PagerDutyError extends Error {}

export interface PdRequest {
  method: 'GET' | 'PUT' | 'POST';
  path: string;
  query?: Array<[string, string]>;
  body?: object;
  /** Writes carry the From header and need PD_FROM_EMAIL. */
  write?: boolean;
  /** What a 404 names. */
  subject: string;
}

export type PdApi = <T>(request: PdRequest) => Promise<T>;

function stripControl(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : ch;
  }
  return out;
}

/** PagerDuty puts its explanation in error.message and error.errors[]. */
function upstreamDetail(text: string, token: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return '';
  }
  const error = (parsed as { error?: { message?: unknown; errors?: unknown } } | null)?.error;
  if (!error || typeof error !== 'object') return '';
  const parts: string[] = [];
  if (typeof error.message === 'string') parts.push(error.message);
  if (Array.isArray(error.errors)) {
    for (const item of error.errors.slice(0, 10)) if (typeof item === 'string') parts.push(item);
  }
  let detail = stripControl(parts.join('; ')).split(token).join('[redacted]').trim();
  if (detail.length > MAX_DETAIL_CHARS) detail = detail.slice(0, MAX_DETAIL_CHARS) + '…';
  return detail;
}

export function describeHttpError(
  status: number,
  retryAfter: string | null,
  bodyText: string,
  token: string,
  subject: string,
): string {
  let message: string;
  if (status === 401) {
    message = 'PagerDuty rejected the API token (HTTP 401). Check PD_API_TOKEN.';
  } else if (status === 403) {
    message = 'The PagerDuty token is not allowed to do that (HTTP 403). A read-only key cannot make changes.';
  } else if (status === 404) {
    message = 'Not found in PagerDuty (HTTP 404): ' + subject + '. It does not exist or the token cannot see it.';
  } else if (status === 429) {
    const seconds = retryAfter?.trim() ?? '';
    message = 'PagerDuty rate limited the request (HTTP 429).' +
      (/^[0-9]{1,6}$/.test(seconds) ? ' Retry after ' + seconds + ' seconds.' : ' Wait a minute and try again.');
  } else if (status >= 500) {
    message = 'PagerDuty had a server error (HTTP ' + status + '). Try again shortly.';
  } else {
    message = 'PagerDuty refused the request (HTTP ' + status + ').';
  }
  const detail = status === 401 ? '' : upstreamDetail(bodyText, token);
  return detail ? message + NL + asUntrustedData('pagerduty error detail', detail) : message;
}

/** Read the body, but never more than MAX_RESPONSE_BYTES of it. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new PagerDutyError('The PagerDuty response was too large (over ' + maxBytes + ' bytes). Narrow the request.');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PagerDutyError('The PagerDuty response was too large (over ' + maxBytes + ' bytes). Narrow the request.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

export interface ClientOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export function createPagerDutyApi(config: PagerDutyConfig, options: ClientOptions = {}): PdApi {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const timeoutMessage = 'PagerDuty did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.';

  return async <T>(request: PdRequest): Promise<T> => {
    const token = config.token;
    if (!token) throw new PagerDutyError(config.tokenProblem ?? 'PD_API_TOKEN is not set.');
    if (request.write && !config.fromEmail) {
      throw new PagerDutyError(config.fromProblem ?? 'PD_FROM_EMAIL is not set.');
    }

    const url = new URL(config.baseUrl + request.path);
    for (const [key, value] of request.query ?? []) url.searchParams.append(key, value);

    const headers: Record<string, string> = {
      Authorization: 'Token token=' + token,
      Accept: 'application/vnd.pagerduty+json;version=2',
      'Content-Type': 'application/json',
    };
    if (request.write && config.fromEmail) headers.From = config.fromEmail;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetcher(url.toString(), {
          method: request.method,
          headers,
          body: request.body ? JSON.stringify(request.body) : undefined,
          // A redirect would carry the Authorization header to wherever it points.
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        // Never relay the underlying error: it can name the URL and request.
        throw new PagerDutyError(controller.signal.aborted ? timeoutMessage : 'Could not reach PagerDuty. Check the network and try again.');
      }

      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel().catch(() => undefined);
        throw new PagerDutyError('PagerDuty answered with a redirect (HTTP ' + response.status + '). It was not followed.');
      }

      let text: string;
      try {
        text = await readCapped(response, maxBytes);
      } catch (error) {
        if (error instanceof PagerDutyError) throw error;
        throw new PagerDutyError(controller.signal.aborted ? timeoutMessage : 'The PagerDuty response could not be read.');
      }

      if (!response.ok) {
        throw new PagerDutyError(describeHttpError(response.status, response.headers.get('retry-after'), text, token, request.subject));
      }
      if (!/json/i.test(response.headers.get('content-type') ?? '')) {
        throw new PagerDutyError('PagerDuty answered with something other than JSON.');
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new PagerDutyError('PagerDuty answered with JSON that could not be parsed.');
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

// ---------------------------------------------------------------------------
// Shaping what goes back to the model
// ---------------------------------------------------------------------------

interface Reference { id?: unknown; summary?: unknown }

interface Incident {
  id?: unknown;
  incident_number?: unknown;
  title?: unknown;
  status?: unknown;
  urgency?: unknown;
  created_at?: unknown;
  last_status_change_at?: unknown;
  html_url?: unknown;
  service?: Reference | null;
  escalation_policy?: Reference | null;
  priority?: Reference | null;
  assignments?: Array<{ assignee?: Reference | null }> | null;
}

interface LogEntry { type?: unknown; created_at?: unknown; summary?: unknown }

interface OnCall {
  escalation_policy?: Reference | null;
  escalation_level?: unknown;
  schedule?: Reference | null;
  user?: Reference | null;
  start?: unknown;
  end?: unknown;
}

interface Service { id?: unknown; name?: unknown; status?: unknown }

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A link is relayed only if it is https on a pagerduty.com host. */
export function safeHtmlUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  const host = url.hostname.toLowerCase();
  if (host !== 'pagerduty.com' && !host.endsWith('.pagerduty.com')) return undefined;
  return url.toString();
}

// Built from pieces rather than written as literals: escapes do not survive
// saving in this repo.
const EMAIL_LIKE = new RegExp('[^ @<>(),;:"' + "'" + ']+@[^ @<>(),;:"' + "'" + ']+', 'g');
const PHONE_LIKE = new RegExp('[+]?[0-9][0-9 ().-]{6,}[0-9]', 'g');

/** Minimise personal data: no email addresses or phone numbers in free text. */
export function scrubContact(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(EMAIL_LIKE, '[email hidden]').replace(PHONE_LIKE, '[number hidden]');
}

function incidentSummary(i: Incident): Record<string, unknown> {
  return {
    id: str(i.id),
    incident_number: num(i.incident_number),
    title: str(i.title),
    status: str(i.status),
    urgency: str(i.urgency),
    service: str(i.service?.summary),
    created_at: str(i.created_at),
    html_url: safeHtmlUrl(i.html_url),
  };
}

function incidentDetail(i: Incident): Record<string, unknown> {
  return {
    ...incidentSummary(i),
    service_id: str(i.service?.id),
    escalation_policy: str(i.escalation_policy?.summary),
    priority: str(i.priority?.summary),
    last_status_change_at: str(i.last_status_change_at),
    assigned_to: Array.isArray(i.assignments)
      ? i.assignments.map((a) => scrubContact(a?.assignee?.summary)).filter((n) => n !== undefined)
      : undefined,
  };
}

function changeResult(i: Incident | undefined): Record<string, unknown> {
  return {
    id: str(i?.id),
    incident_number: num(i?.incident_number),
    status: str(i?.status),
    html_url: safeHtmlUrl(i?.html_url),
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const ID_PATTERN = /^[A-Z0-9]{1,20}$/;
const ID_HINT = 'must be a PagerDuty id: 1 to 20 uppercase letters and digits, e.g. P1A2B3C';
const pdId = z.string().regex(ID_PATTERN, ID_HINT);
const STATUSES = ['triggered', 'acknowledged', 'resolved'] as const;

const shapes = {
  listIncidents: {
    statuses: z.array(z.enum(STATUSES)).min(1).max(3).optional()
      .describe('Statuses to include. Default triggered and acknowledged.'),
    service_ids: z.array(pdId).max(10).optional().describe('Only these services (up to 10 ids).'),
    limit: z.number().int().min(1).max(50).default(20).describe('Default 20, max 50.'),
  },
  incident: {
    incident_id: pdId.describe('Incident id, e.g. P1A2B3C.'),
  },
  oncall: {
    escalation_policy_ids: z.array(pdId).max(10).optional().describe('Only these escalation policies (up to 10).'),
    schedule_ids: z.array(pdId).max(10).optional().describe('Only these schedules (up to 10).'),
  },
  services: {
    query: z.string().max(100).optional().describe('Filter services by name.'),
    limit: z.number().int().min(1).max(50).default(25).describe('Default 25, max 50.'),
  },
  resolve: {
    incident_id: pdId.describe('Incident id, e.g. P1A2B3C.'),
    resolution: z.string().max(1000).optional().describe('What fixed it. Added to the incident log.'),
  },
  create: {
    service_id: pdId.describe('The service the incident is for.'),
    title: z.string().trim().min(1).max(255).describe('Incident title, 1 to 255 characters.'),
    details: z.string().max(4000).optional().describe('Longer description, up to 4000 characters.'),
    urgency: z.enum(['high', 'low']).optional().describe("Default: the service's own urgency rule."),
  },
};

/** The SDK validates too; this covers direct calls and says what was wrong without echoing values. */
function parse<S extends z.ZodRawShape>(shape: S, raw: unknown): z.infer<z.ZodObject<S>> | ToolResult {
  const result = z.object(shape).safeParse(raw ?? {});
  if (result.success) return result.data;
  const problems = result.error.issues.slice(0, 5).map((issue) => {
    const where = issue.path.map(String).join('.') || 'input';
    return where + ': ' + issue.message;
  });
  return errorResult('Invalid input. ' + problems.join('; '));
}

function isToolResult(value: unknown): value is ToolResult {
  return typeof value === 'object' && value !== null && Array.isArray((value as ToolResult).content);
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof PagerDutyError ? error.message : 'The PagerDuty request failed.');
}


export interface RegisterOptions extends ClientOptions {
  env?: Env;
  /** Pass a loaded config to skip reading env. */
  config?: PagerDutyConfig;
}

/**
 * Each tool's risk (shared/risk.ts). It sets the MCP annotations the daemon's
 * approval gate reads: only `read` runs without a person.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  pd_list_incidents: 'read',
  pd_get_incident: 'read',
  pd_get_oncall: 'read',
  pd_list_services: 'read',
  pd_acknowledge_incident: 'destructive',  // changes what responders see and get paged for
  pd_resolve_incident: 'destructive',
  pd_create_incident: 'destructive',
};

export function registerPagerDutyTools(server: McpServer, options: RegisterOptions = {}): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);
  const config = options.config ?? loadPagerDutyConfig(options.env);
  const api = createPagerDutyApi(config, options);
  const incidentPath = (id: string) => '/incidents/' + encodeURIComponent(id);

  registerTool(
    'pd_list_incidents',
    {
      title: 'List PagerDuty incidents',
      description: 'Incidents, newest first. Default: triggered and acknowledged, 20 of them (max 50).',
      inputSchema: shapes.listIncidents,
    },
    async (raw: never): Promise<ToolResult> => {
      const args = parse(shapes.listIncidents, raw);
      if (isToolResult(args)) return args;
      const statuses = args.statuses ?? ['triggered', 'acknowledged'];
      const query: Array<[string, string]> = [];
      for (const s of statuses) query.push(['statuses[]', s]);
      for (const id of args.service_ids ?? []) query.push(['service_ids[]', id]);
      query.push(['sort_by', 'created_at:desc'], ['limit', String(args.limit)]);
      try {
        const body = await api<{ incidents?: Incident[]; more?: unknown }>({
          method: 'GET', path: '/incidents', query, subject: 'incidents',
        });
        const incidents = Array.isArray(body.incidents) ? body.incidents : [];
        return dataResult('pagerduty incidents', {
          incidents: incidents.map(incidentSummary),
          more: body.more === true,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'pd_get_incident',
    {
      title: 'Get a PagerDuty incident',
      description: 'One incident with its service, escalation policy, assignees and its five latest log entries.',
      inputSchema: shapes.incident,
    },
    async (raw: never): Promise<ToolResult> => {
      const args = parse(shapes.incident, raw);
      if (isToolResult(args)) return args;
      const subject = 'incident ' + args.incident_id;
      try {
        const { incident } = await api<{ incident?: Incident }>({
          method: 'GET', path: incidentPath(args.incident_id), subject,
        });
        if (!incident || typeof incident !== 'object') return errorResult('PagerDuty returned no incident for ' + subject + '.');

        // The log is a nice-to-have: if it fails, the incident still comes back.
        let log: Array<Record<string, unknown>> | null = null;
        try {
          const entries = await api<{ log_entries?: LogEntry[] }>({
            method: 'GET',
            path: incidentPath(args.incident_id) + '/log_entries',
            query: [['is_overview', 'true'], ['limit', '5']],
            subject,
          });
          log = (Array.isArray(entries.log_entries) ? entries.log_entries : []).slice(0, 5).map((e) => ({
            type: str(e.type),
            created_at: str(e.created_at),
            summary: scrubContact(e.summary),
          }));
        } catch {
          log = null;
        }
        return dataResult('pagerduty incident ' + args.incident_id, {
          ...incidentDetail(incident),
          recent_log_entries: log,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'pd_get_oncall',
    {
      title: 'Who is on call in PagerDuty',
      description: 'Current on-call responders by escalation policy and level. Names only, no contact details.',
      inputSchema: shapes.oncall,
    },
    async (raw: never): Promise<ToolResult> => {
      const args = parse(shapes.oncall, raw);
      if (isToolResult(args)) return args;
      const query: Array<[string, string]> = [['earliest', 'true'], ['limit', '50']];
      for (const id of args.escalation_policy_ids ?? []) query.push(['escalation_policy_ids[]', id]);
      for (const id of args.schedule_ids ?? []) query.push(['schedule_ids[]', id]);
      try {
        const body = await api<{ oncalls?: OnCall[] }>({ method: 'GET', path: '/oncalls', query, subject: 'on-call entries' });
        const oncalls = Array.isArray(body.oncalls) ? body.oncalls : [];
        // Only the summary (a display name) is read from the user: never email,
        // contact methods or anything else the API includes.
        return dataResult('pagerduty on-call', oncalls.map((o) => ({
          escalation_policy: str(o.escalation_policy?.summary),
          escalation_policy_id: str(o.escalation_policy?.id),
          level: num(o.escalation_level),
          schedule: str(o.schedule?.summary) ?? null,
          user: scrubContact(o.user?.summary),
          start: str(o.start) ?? null,
          end: str(o.end) ?? null,
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'pd_list_services',
    {
      title: 'List PagerDuty services',
      description: 'Services with their id and status. Optional name filter. Default 25, max 50.',
      inputSchema: shapes.services,
    },
    async (raw: never): Promise<ToolResult> => {
      const args = parse(shapes.services, raw);
      if (isToolResult(args)) return args;
      const query: Array<[string, string]> = [];
      const filter = args.query?.trim();
      if (filter) query.push(['query', filter]);
      query.push(['limit', String(args.limit)]);
      try {
        const body = await api<{ services?: Service[]; more?: unknown }>({ method: 'GET', path: '/services', query, subject: 'services' });
        const services = Array.isArray(body.services) ? body.services : [];
        return dataResult('pagerduty services', {
          services: services.map((s) => ({ id: str(s.id), name: str(s.name), status: str(s.status) })),
          more: body.more === true,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'pd_acknowledge_incident',
    {
      title: 'Acknowledge a PagerDuty incident',
      description: 'Acknowledge an incident, which stops it escalating. Requires approval and PD_FROM_EMAIL.',
      inputSchema: shapes.incident,
    },
    async (raw: never): Promise<ToolResult> => {
      const args = parse(shapes.incident, raw);
      if (isToolResult(args)) return args;
      try {
        const { incident } = await api<{ incident?: Incident }>({
          method: 'PUT',
          path: incidentPath(args.incident_id),
          body: { incident: { type: 'incident_reference', status: 'acknowledged' } },
          write: true,
          subject: 'incident ' + args.incident_id,
        });
        return dataResult('pagerduty incident acknowledged', changeResult(incident));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'pd_resolve_incident',
    {
      title: 'Resolve a PagerDuty incident',
      description: 'Resolve an incident, with an optional resolution note. Requires approval and PD_FROM_EMAIL.',
      inputSchema: shapes.resolve,
    },
    async (raw: never): Promise<ToolResult> => {
      const args = parse(shapes.resolve, raw);
      if (isToolResult(args)) return args;
      const resolution = args.resolution?.trim();
      try {
        const { incident } = await api<{ incident?: Incident }>({
          method: 'PUT',
          path: incidentPath(args.incident_id),
          body: {
            incident: {
              type: 'incident_reference',
              status: 'resolved',
              ...(resolution ? { resolution } : {}),
            },
          },
          write: true,
          subject: 'incident ' + args.incident_id,
        });
        return dataResult('pagerduty incident resolved', changeResult(incident));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'pd_create_incident',
    {
      title: 'Open a PagerDuty incident',
      description: 'Create an incident on a service. This pages whoever is on call. Requires approval and PD_FROM_EMAIL.',
      inputSchema: shapes.create,
    },
    async (raw: never): Promise<ToolResult> => {
      const args = parse(shapes.create, raw);
      if (isToolResult(args)) return args;
      const details = args.details?.trim();
      try {
        const { incident } = await api<{ incident?: Incident }>({
          method: 'POST',
          path: '/incidents',
          body: {
            incident: {
              type: 'incident',
              title: args.title,
              service: { id: args.service_id, type: 'service_reference' },
              ...(args.urgency ? { urgency: args.urgency } : {}),
              ...(details ? { body: { type: 'incident_body', details } } : {}),
            },
          },
          write: true,
          subject: 'service ' + args.service_id,
        });
        return dataResult('pagerduty incident created', changeResult(incident));
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const config = loadPagerDutyConfig();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerPagerDutyTools(server, { config });

  await server.connect(new StdioServerTransport());

  const region = config.baseUrl === PD_HOSTS.eu ? 'eu' : 'us';
  const auth = config.token ? 'with a token' : 'WITHOUT a usable PD_API_TOKEN (every tool will say so)';
  const writes = config.fromEmail ? 'changes allowed after approval' : 'read-only until PD_FROM_EMAIL is set';
  process.stderr.write(SERVER_NAME + ' ready (' + region + ') ' + auth + ', ' + writes + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + NL);
    process.exit(1);
  });
}
