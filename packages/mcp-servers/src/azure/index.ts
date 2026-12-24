#!/usr/bin/env node
/** Azure MCP server: VMs, AKS, App Service, Azure Monitor metrics and the activity log, plus approved VM and web app actions. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { ServiceError, labelSet, parseServiceUrl, printable, str } from '../shared/http-json';
import { TokenCache, createBearerApi, requestToken, type HostApi } from '../shared/oauth-token';
import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';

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

const SERVER_NAME = 'vigyl-azure';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

/**
 * Start and restart bring a machine (back) up, so they are writes. Stop and
 * deallocate take it down, and deallocate also gives up its dynamic IP and
 * temporary disk, so both are destructive. All wait for a person.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  az_list_vms: 'read',
  az_aks_clusters: 'read',
  az_webapps: 'read',
  az_monitor_metrics: 'read',
  az_activity_log: 'read',
  az_vm_start: 'write',
  az_vm_restart: 'write',
  az_webapp_restart: 'write',
  az_vm_deallocate: 'destructive',
  az_vm_stop: 'destructive',
});

export const SCOPE = 'https://management.azure.com/.default';
export const MAX_METRIC_MINUTES = 24 * 60;
export const MAX_POINTS = 200;
export const MAX_SERIES = 10;
export const MAX_ACTIVITY_EVENTS = 200;

const API_COMPUTE = '2024-07-01';
const API_AKS = '2024-09-01';
const API_WEB = '2023-12-01';
const API_METRICS = '2018-01-01';
const API_ACTIVITY = '2015-04-01';

export type AzureHost = 'login' | 'management';

const DEFAULT_ENDPOINTS: Readonly<Record<AzureHost, string>> = Object.freeze({
  login: 'https://login.microsoftonline.com',
  management: 'https://management.azure.com',
});

export interface AzureApi {
  subscription: string;
  /** Reported by every tool before its own input checks, which need the subscription. */
  configError: string;
  call: HostApi<'management'>;
}

export interface AzureOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /**
   * Test only: point the fixed Microsoft hosts at fakes. Never read from the
   * environment, so a user setting cannot send the secret or token elsewhere.
   */
  endpoints?: Partial<Record<AzureHost, string>>;
}

function isHex(value: string): boolean {
  for (const char of value) {
    if (!((char >= '0' && char <= '9') || (char >= 'a' && char <= 'f'))) return false;
  }
  return true;
}

/** A GUID such as 00000000-0000-0000-0000-000000000000 (any case). */
export function isGuid(value: string): boolean {
  const parts = value.toLowerCase().split('-');
  const lengths = [8, 4, 4, 4, 12];
  return parts.length === 5 && parts.every((p, i) => p.length === lengths[i] && isHex(p));
}

/** A resource group or resource name: letters, digits, - _ . ( ), not "." or "..". */
function isNameSegment(value: string): boolean {
  if (value.length < 1 || value.length > 90 || value === '.' || value === '..') return false;
  for (const char of value) {
    const ok = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') ||
      char === '-' || char === '_' || char === '.' || char === '(' || char === ')';
    if (!ok) return false;
  }
  return true;
}

/**
 * A resource id inside the configured subscription, normalised, or undefined.
 * Only /subscriptions/<the configured id>/... is accepted, so no tool can reach
 * another subscription, and every segment is a plain name (no "..", no
 * encoding, no query).
 */
export function scopedResourceId(raw: string, subscription: string): string | undefined {
  const value = raw.trim();
  if (value.length > 1000 || !value.startsWith('/')) return undefined;
  const segments = value.split('/');
  if (segments.length < 5 || segments[0] !== '') return undefined;
  if (segments[1]!.toLowerCase() !== 'subscriptions' || segments[2]!.toLowerCase() !== subscription) return undefined;
  const rest = segments.slice(3);
  if (rest[0]!.toLowerCase() !== 'resourcegroups' && rest[0]!.toLowerCase() !== 'providers') return undefined;
  if (!rest.every(isNameSegment)) return undefined;
  return '/subscriptions/' + subscription + '/' + rest.join('/');
}

/** A resource id of one exact type, e.g. Microsoft.Compute/virtualMachines, with its group and name. */
export function typedResourceId(
  raw: string,
  subscription: string,
  namespace: string,
  type: string,
): { id: string; resourceGroup: string; name: string } | undefined {
  const id = scopedResourceId(raw, subscription);
  if (!id) return undefined;
  const rest = id.split('/').slice(3);
  if (rest.length !== 6) return undefined;
  const [groups, group, providers, ns, kind, name] = rest as [string, string, string, string, string, string];
  if (groups.toLowerCase() !== 'resourcegroups' || providers.toLowerCase() !== 'providers') return undefined;
  if (ns.toLowerCase() !== namespace.toLowerCase() || kind.toLowerCase() !== type.toLowerCase()) return undefined;
  return { id, resourceGroup: group, name };
}

export function createAzureApi(env: Record<string, string | undefined> = process.env, options: AzureOptions = {}): AzureApi {
  const endpoints: Record<AzureHost, string> = { ...DEFAULT_ENDPOINTS };
  for (const [host, url] of Object.entries(options.endpoints ?? {}) as Array<[AzureHost, string]>) {
    endpoints[host] = parseServiceUrl('endpoint ' + host, url);
  }
  const now = options.now ?? Date.now;
  const tenant = env.AZURE_TENANT_ID?.trim().toLowerCase() ?? '';
  const clientId = env.AZURE_CLIENT_ID?.trim().toLowerCase() ?? '';
  const secret = env.AZURE_CLIENT_SECRET?.trim() ?? '';
  const subscription = env.AZURE_SUBSCRIPTION_ID?.trim().toLowerCase() ?? '';

  let configError = '';
  for (const [variable, value, guid] of [
    ['AZURE_TENANT_ID', tenant, true],
    ['AZURE_CLIENT_ID', clientId, true],
    ['AZURE_CLIENT_SECRET', secret, false],
    ['AZURE_SUBSCRIPTION_ID', subscription, true],
  ] as const) {
    if (!value) configError = variable + ' is not set.';
    else if (guid && !isGuid(value)) configError = variable + ' must be a GUID.';
    if (configError) break;
  }

  const cache = new TokenCache(() => requestToken({
    service: 'Microsoft',
    // The tenant is a checked GUID, so it cannot change the path.
    url: endpoints.login + '/' + tenant + '/oauth2/v2.0/token',
    form: { grant_type: 'client_credentials', client_id: clientId, client_secret: secret, scope: SCOPE },
    authHint: 'AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET (an expired secret is the usual cause)',
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
    now,
  }), now);

  const call = createBearerApi<'management'>({
    service: 'Azure',
    bases: { management: endpoints.management },
    configError,
    cache,
    secrets: [secret],
    authHint: 'the service principal',
    forbiddenHint: 'The service principal lacks a role for this call (Reader can read; VM start, restart, stop and deallocate need Virtual Machine Contributor; web app restart needs Website Contributor).',
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
  });
  return { subscription, configError, call };
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof ServiceError ? error.message : 'The Azure request failed.');
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

/** The resource group in an Azure id, or undefined. */
function groupOf(id: unknown): string | undefined {
  if (typeof id !== 'string') return undefined;
  const parts = id.split('/');
  const at = parts.findIndex((p) => p.toLowerCase() === 'resourcegroups');
  return at >= 0 ? parts[at + 1]?.slice(0, 90) : undefined;
}

function statusCode(statuses: unknown, prefix: string): string | undefined {
  for (const s of (Array.isArray(statuses) ? statuses : []) as Json[]) {
    const code = s && typeof s.code === 'string' ? s.code : '';
    if (code.startsWith(prefix)) return code.slice(prefix.length, prefix.length + 40);
  }
  return undefined;
}

function inGroup(item: Json, group: string | undefined): boolean {
  return !group || (groupOf(item.id) ?? '').toLowerCase() === group.toLowerCase();
}

/** The metric interval: the smallest that keeps a window at or under MAX_POINTS points. */
const INTERVALS: ReadonlyArray<[number, string]> = [
  [1, 'PT1M'], [5, 'PT5M'], [15, 'PT15M'], [30, 'PT30M'], [60, 'PT1H'], [360, 'PT6H'], [720, 'PT12H'], [1440, 'P1D'],
];
export function metricInterval(minutes: number): string {
  for (const [size, iso] of INTERVALS) if (minutes / size <= MAX_POINTS) return iso;
  return 'P1D';
}

const group = z.string().refine(isNameSegment);
const listSchema = z.object({ resource_group: group.optional(), limit: z.number().int().min(1).max(200).default(100) });
const metricName = z.string().min(1).max(100).refine((v) => printable(v) && !v.includes(','));
const metricsSchema = z.object({
  resource_id: z.string().min(1).max(1000),
  metrics: z.array(metricName).min(1).max(20),
  minutes: z.number().int().min(1).max(MAX_METRIC_MINUTES).default(60),
  aggregation: z.enum(['Average', 'Total', 'Maximum', 'Minimum', 'Count']).default('Average'),
});
const activitySchema = z.object({
  minutes: z.number().int().min(1).max(MAX_METRIC_MINUTES).default(MAX_METRIC_MINUTES),
  resource_group: group.optional(),
  limit: z.number().int().min(1).max(MAX_ACTIVITY_EVENTS).default(50),
});
const resourceSchema = z.object({ resource_id: z.string().min(1).max(1000) });

const VM_ID_HELP = 'resource_id must be a VM in the configured subscription: /subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.Compute/virtualMachines/<name> (as az_list_vms returns it).';

export function registerAzureTools(server: McpServer, azure: AzureApi, now: () => number = Date.now): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const register = (
    name: string,
    title: string,
    description: string,
    inputSchema: Record<string, unknown>,
    handler: (raw: never) => Promise<ToolResult>,
  ): void => {
    const risk = TOOL_RISKS[name]!;
    const checked = async (raw: never): Promise<ToolResult> => (azure.configError ? errorResult(azure.configError) : handler(raw));
    registerTool(name, { title, description: riskLabel(risk) + description, inputSchema, annotations: { ...riskAnnotations(risk) } }, checked);
  };
  const sub =(): string => '/subscriptions/' + azure.subscription;

  register(
    'az_list_vms',
    'List Azure VMs',
    'List the virtual machines in the subscription (optionally one resource group) with size, location and power state. Default 100, max 200.',
    listSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = listSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid filter: resource_group is a resource group name, limit 1-200.');
      const { resource_group, limit } = parsed.data;
      try {
        const path = sub() + '/providers/Microsoft.Compute/virtualMachines';
        const [list, status] = await Promise.all([
          azure.call<{ value?: unknown; nextLink?: unknown }>('management', 'GET', path, { 'api-version': API_COMPUTE }),
          azure.call<{ value?: unknown }>('management', 'GET', path, { 'api-version': API_COMPUTE, statusOnly: 'true' }),
        ]);
        const views = new Map<string, Json>();
        for (const v of (Array.isArray(status.value) ? status.value : []) as Json[]) {
          if (v && typeof v.id === 'string') views.set(v.id.toLowerCase(), obj(obj(v.properties).instanceView));
        }
        const vms = ((Array.isArray(list.value) ? list.value : []) as Json[]).filter((v) => v && inGroup(v, resource_group));
        return dataResult('azure virtual machines', {
          count: vms.length,
          ...(list.nextLink ? { more: true } : {}),
          vms: vms.slice(0, limit).map((v) => {
            const props = obj(v.properties);
            const view = views.get(String(v.id).toLowerCase()) ?? obj(props.instanceView);
            return {
              id: str(v.id, 400),
              name: str(v.name, 90),
              resourceGroup: groupOf(v.id),
              location: str(v.location, 40),
              size: str(obj(props.hardwareProfile).vmSize, 60),
              os: str(obj(obj(props.storageProfile).osDisk).osType, 20),
              powerState: statusCode(view.statuses, 'PowerState/') ?? 'unknown',
              provisioningState: str(props.provisioningState, 30),
            };
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'az_aks_clusters',
    'List AKS clusters',
    'List the AKS clusters in the subscription (optionally one resource group): Kubernetes version, power and provisioning state and node pools. Never credentials or kubeconfig.',
    listSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = listSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid filter: resource_group is a resource group name, limit 1-200.');
      const { resource_group, limit } = parsed.data;
      try {
        const res = await azure.call<{ value?: unknown; nextLink?: unknown }>(
          'management', 'GET', sub() + '/providers/Microsoft.ContainerService/managedClusters', { 'api-version': API_AKS },
        );
        const list = ((Array.isArray(res.value) ? res.value : []) as Json[]).filter((c) => c && inGroup(c, resource_group));
        return dataResult('azure aks clusters', {
          count: list.length,
          ...(res.nextLink ? { more: true } : {}),
          clusters: list.slice(0, limit).map((c) => {
            const props = obj(c.properties);
            const pools = (Array.isArray(props.agentPoolProfiles) ? props.agentPoolProfiles : []) as Json[];
            return {
              id: str(c.id, 400),
              name: str(c.name, 90),
              resourceGroup: groupOf(c.id),
              location: str(c.location, 40),
              kubernetesVersion: str(props.kubernetesVersion, 20),
              powerState: str(obj(props.powerState).code, 20),
              provisioningState: str(props.provisioningState, 30),
              tier: str(obj(c.sku).tier, 20),
              nodePools: pools.slice(0, 30).map((p) => ({
                name: str(p.name, 50),
                mode: str(p.mode, 10),
                count: typeof p.count === 'number' ? p.count : undefined,
                vmSize: str(p.vmSize, 60),
                version: str(p.orchestratorVersion ?? p.currentOrchestratorVersion, 20),
                powerState: str(obj(p.powerState).code, 20),
                provisioningState: str(p.provisioningState, 30),
              })),
            };
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'az_webapps',
    'List App Service web apps',
    'List the App Service apps (web apps and function apps) in the subscription (optionally one resource group): state, host name, kind and availability.',
    listSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = listSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid filter: resource_group is a resource group name, limit 1-200.');
      const { resource_group, limit } = parsed.data;
      try {
        const res = await azure.call<{ value?: unknown; nextLink?: unknown }>(
          'management', 'GET', sub() + '/providers/Microsoft.Web/sites', { 'api-version': API_WEB },
        );
        const list = ((Array.isArray(res.value) ? res.value : []) as Json[]).filter((s) => s && inGroup(s, resource_group));
        return dataResult('azure web apps', {
          count: list.length,
          ...(res.nextLink ? { more: true } : {}),
          apps: list.slice(0, limit).map((s) => {
            const props = obj(s.properties);
            return {
              id: str(s.id, 400),
              name: str(s.name, 90),
              resourceGroup: groupOf(s.id),
              location: str(s.location, 40),
              kind: str(s.kind, 60),
              state: str(props.state, 20),
              enabled: props.enabled === true,
              availability: str(props.availabilityState, 20),
              hostName: str(props.defaultHostName, 200),
              httpsOnly: props.httpsOnly === true,
              tags: labelSet(s.tags, 20),
            };
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'az_monitor_metrics',
    'Read Azure Monitor metrics',
    'Read Azure Monitor metrics for one resource id in the subscription (for example "Percentage CPU" on a VM) over the last 1 to ' +
      MAX_METRIC_MINUTES + ' minutes. The interval is chosen so a series has at most ' + MAX_POINTS + ' points; at most ' + MAX_SERIES + ' series per metric. ' +
      'Each series is a start time and its values, one per interval, comma-separated (empty where Azure has none).',
    metricsSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = metricsSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResult('Invalid metrics request: resource_id, 1-20 metric names (no commas), minutes 1-' + MAX_METRIC_MINUTES +
          ', aggregation Average, Total, Maximum, Minimum or Count.');
      }
      const { metrics, minutes, aggregation } = parsed.data;
      const id = scopedResourceId(parsed.data.resource_id, azure.subscription);
      if (!id) return errorResult('Invalid resource_id: it must be a resource in the configured subscription (/subscriptions/<id>/resourceGroups/...).');
      const end = now();
      const start = end - minutes * 60_000;
      const interval = metricInterval(minutes);
      const field = aggregation.toLowerCase();
      try {
        const res = await azure.call<{ value?: unknown }>('management', 'GET', id + '/providers/Microsoft.Insights/metrics', {
          'api-version': API_METRICS,
          metricnames: metrics.join(','),
          timespan: new Date(start).toISOString() + '/' + new Date(end).toISOString(),
          interval,
          aggregation,
        });
        const values = (Array.isArray(res.value) ? res.value : []) as Json[];
        return dataResult('azure monitor metrics', {
          resource_id: id,
          interval,
          aggregation,
          metrics: values.slice(0, 20).map((m) => {
            const series = (Array.isArray(m.timeseries) ? m.timeseries : []) as Json[];
            return {
              name: str(obj(m.name).value, 100),
              unit: str(m.unit, 30),
              ...(series.length > MAX_SERIES ? { seriesShown: MAX_SERIES, seriesCount: series.length } : {}),
              series: series.slice(0, MAX_SERIES).map((s) => {
                const dims: Record<string, string> = {};
                for (const d of (Array.isArray(s.metadatavalues) ? s.metadatavalues : []).slice(0, 10) as Json[]) {
                  const key = str(obj(d.name).value, 100);
                  if (key) dims[key] = str(d.value, 200) ?? '';
                }
                // Azure returns one point per interval, so a start time and one comma-separated
                // line of values say the same as [time, value] pairs in a fraction of the reply
                // (an indented JSON array puts every number on its own line).
                const data = ((Array.isArray(s.data) ? s.data : []) as Json[]).slice(-MAX_POINTS);
                return {
                  ...(Object.keys(dims).length ? { dimensions: dims } : {}),
                  start: str(data[0]?.timeStamp, 30),
                  points: data.length,
                  values: data.map((p) => (p && typeof p[field] === 'number' && Number.isFinite(p[field]) ? String(p[field]) : '')).join(','),
                };
              }),
            };
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'az_activity_log',
    'Read the Azure activity log',
    'Read control-plane events (operations on resources, without the caller identity) from the last 1 to ' + MAX_METRIC_MINUTES +
      ' minutes, optionally for one resource group, newest first. Default 50, max ' + MAX_ACTIVITY_EVENTS + '.',
    activitySchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = activitySchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid activity log request: minutes 1-' + MAX_METRIC_MINUTES + ', resource_group a group name, limit 1-' + MAX_ACTIVITY_EVENTS + '.');
      const { minutes, resource_group, limit } = parsed.data;
      const end = now();
      const start = end - minutes * 60_000;
      // The group name is a checked plain name, so it cannot break out of the quotes.
      const filter = "eventTimestamp ge '" + new Date(start).toISOString() + "' and eventTimestamp le '" + new Date(end).toISOString() + "'" +
        (resource_group ? " and resourceGroupName eq '" + resource_group + "'" : '');
      try {
        const res = await azure.call<{ value?: unknown; nextLink?: unknown }>(
          'management', 'GET', sub() + '/providers/Microsoft.Insights/eventtypes/management/values',
          {
            'api-version': API_ACTIVITY,
            $filter: filter,
            $select: 'eventTimestamp,operationName,status,subStatus,level,resourceGroupName,resourceId,resourceType,category',
          },
        );
        const events = (Array.isArray(res.value) ? res.value : []) as Json[];
        events.sort((a, b) => String(b.eventTimestamp ?? '').localeCompare(String(a.eventTimestamp ?? '')));
        return dataResult('azure activity log', {
          window: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
          count: Math.min(events.length, limit),
          ...(res.nextLink || events.length > limit ? { more: true } : {}),
          events: events.slice(0, limit).filter((e) => e && typeof e === 'object').map((e) => ({
            time: str(e.eventTimestamp, 40),
            operation: str(obj(e.operationName).localizedValue ?? obj(e.operationName).value, 200),
            status: str(obj(e.status).value, 40),
            ...(obj(e.subStatus).localizedValue ? { subStatus: str(obj(e.subStatus).localizedValue, 100) } : {}),
            level: str(e.level, 20),
            category: str(obj(e.category).value, 40),
            resourceGroup: str(e.resourceGroupName, 90),
            resource: str(e.resourceId, 400),
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  const vmAction = (name: string, title: string, verb: string, action: string, description: string): void => {
    register(name, title, description, resourceSchema.shape, async (raw: never): Promise<ToolResult> => {
      const parsed = resourceSchema.safeParse(raw);
      const vm = parsed.success ? typedResourceId(parsed.data.resource_id, azure.subscription, 'Microsoft.Compute', 'virtualMachines') : undefined;
      if (!vm) return errorResult('Invalid VM: ' + VM_ID_HELP);
      try {
        await azure.call('management', 'POST', vm.id + '/' + action, { 'api-version': API_COMPUTE });
        return dataResult('azure vm ' + verb + ' accepted', {
          vm: vm.name,
          resourceGroup: vm.resourceGroup,
          action: verb,
          accepted: true,
          note: 'Azure runs this in the background; check az_list_vms for the power state.',
        });
      } catch (error) {
        return failure(error);
      }
    });
  };

  vmAction('az_vm_start', 'Start an Azure VM', 'start', 'start',
    'Start a stopped or deallocated VM, by the resource id az_list_vms returns. Requires approval.');
  vmAction('az_vm_restart', 'Restart an Azure VM', 'restart', 'restart',
    'Restart a running VM (a reboot: the machine is briefly down), by resource id. Requires approval.');
  vmAction('az_vm_stop', 'Stop (power off) an Azure VM', 'stop', 'powerOff',
    'Power off a VM, by resource id. It goes down and is still billed for compute. Destructive. Requires approval.');
  vmAction('az_vm_deallocate', 'Deallocate an Azure VM', 'deallocate', 'deallocate',
    'Stop and deallocate a VM, by resource id: it goes down, releases its compute (billing stops), loses a dynamic public IP and its temporary disk. Destructive. Requires approval.');

  register(
    'az_webapp_restart',
    'Restart an App Service app',
    'Restart one App Service web app, by the resource id az_webapps returns (Microsoft.Web/sites). Requires approval.',
    resourceSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = resourceSchema.safeParse(raw);
      const site = parsed.success ? typedResourceId(parsed.data.resource_id, azure.subscription, 'Microsoft.Web', 'sites') : undefined;
      if (!site) {
        return errorResult('Invalid web app: resource_id must be /subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.Web/sites/<name> in the configured subscription.');
      }
      try {
        await azure.call('management', 'POST', site.id + '/restart', { 'api-version': API_WEB });
        return dataResult('azure web app restart accepted', { app: site.name, resourceGroup: site.resourceGroup, action: 'restart', accepted: true });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const azure = createAzureApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerAzureTools(server, azure);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch(() => {
    // Configuration problems are reported by each tool; nothing here prints a value.
    process.stderr.write(SERVER_NAME + ' failed to start.' + NL);
    process.exit(1);
  });
}
