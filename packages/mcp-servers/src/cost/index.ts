#!/usr/bin/env node
/**
 * Cloud cost MCP server (Month 15, feature 43): read-only spend by service
 * from AWS Cost Explorer, a GCP BigQuery billing export and Azure Cost
 * Management, plus "why did cost spike?": the last 7 days against the 7
 * before, per service, ranked by increase. Numbers only: the explanation is
 * left to the model, which receives the data fenced as untrusted.
 *
 * Cost Explorer charges about $0.01 per request; each AWS tool says so.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { AwsError, awsCredentialSource, awsJson, type AwsClientOptions, type AwsEndpoint, type CredentialSource } from '../shared/aws-http';
import { ServiceError, parseServiceUrl } from '../shared/http-json';
import { TokenCache, createBearerApi, requestToken, type HostApi } from '../shared/oauth-token';
import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import { TOKEN_AUDIENCE, isProjectId, loadServiceAccount, signServiceAccountJwt } from '../gcp/index';
import { SCOPE as AZURE_SCOPE, isGuid } from '../azure/index';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-cost';
const NL = String.fromCharCode(10);
const DAY_MS = 86_400_000;

export const MAX_DAYS = 90;
export const SPIKE_WINDOW_DAYS = 7;
export const MAX_SERVICES = 25;
export const MAX_PAGES = 5;
/** Default and ceiling for the bytes one BigQuery billing query may bill. */
export const DEFAULT_GCP_MAX_BYTES = 1_000_000_000;
export const CEILING_GCP_MAX_BYTES = 1_000_000_000_000;
const AZURE_API = '2023-03-01';
const CE_CHARGE = ' Cost Explorer charges about $0.01 per request (this tool makes one to ' + MAX_PAGES + ').';

/** Every tool only reads. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  cost_aws_by_service: 'read',
  cost_aws_daily: 'read',
  cost_gcp: 'read',
  cost_azure: 'read',
  cost_why_spike: 'read',
});

export type Provider = 'aws' | 'gcp' | 'azure';
export const PROVIDERS: readonly Provider[] = ['aws', 'gcp', 'azure'];

export interface ServiceCost {
  service: string;
  cost: number;
}

export interface ProviderCosts {
  currency: string;
  services: ServiceCost[];
  estimated?: boolean;
}

/** What the tools need; createCostDeps builds the real one, tests build fakes. */
export interface CostDeps {
  configured: Record<Provider, boolean>;
  /** Per-service totals for [start, end) in whole UTC days (YYYY-MM-DD). */
  aws(start: string, end: string): Promise<ProviderCosts>;
  awsDaily(start: string, end: string): Promise<Array<{ day: string; currency: string; services: ServiceCost[]; estimated: boolean }>>;
  gcp(startOffsetDays: number, endOffsetDays: number): Promise<ProviderCosts>;
  azure(start: string, end: string): Promise<ProviderCosts>;
  now(): number;
}

export interface CostOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Test only: replaces the AWS credential chain. */
  awsCredentials?: CredentialSource;
  /** Test only: point the fixed hosts at fakes. Never read from the environment. */
  endpoints?: Partial<Record<'ce' | 'bigquery' | 'gcpToken' | 'azureLogin' | 'azureManagement', string>>;
  readFile?: (path: string) => string;
}

/** YYYY-MM-DD for the UTC day `offset` days from the day of `ms`. */
export function utcDay(ms: number, offset = 0): string {
  const start = Math.floor(ms / DAY_MS) * DAY_MS;
  return new Date(start + offset * DAY_MS).toISOString().slice(0, 10);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function amount(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function label(value: unknown, max = 120): string {
  if (typeof value !== 'string' || value.trim() === '') return '(no service)';
  let out = '';
  for (const char of value.slice(0, max)) {
    const code = char.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : char;
  }
  return out.trim();
}

function currencyCode(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 5) return '';
  for (const char of value) if (!(char >= 'A' && char <= 'Z')) return '';
  return value;
}

/** Sum rows into per-service totals, largest first. */
export function totalsByService(rows: Iterable<ServiceCost>): ServiceCost[] {
  const sums = new Map<string, number>();
  for (const row of rows) sums.set(row.service, (sums.get(row.service) ?? 0) + row.cost);
  return [...sums.entries()].map(([service, cost]) => ({ service, cost })).sort((a, b) => b.cost - a.cost);
}

function identifier(value: string, max: number): boolean {
  if (value.length < 1 || value.length > max) return false;
  for (const char of value) {
    const ok = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '_';
    if (!ok) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// AWS Cost Explorer
// ---------------------------------------------------------------------------

interface CeGroup { Keys?: unknown[]; Metrics?: { UnblendedCost?: { Amount?: unknown; Unit?: unknown } } }
interface CeResult { TimePeriod?: { Start?: unknown }; Groups?: CeGroup[]; Estimated?: unknown }
interface CeReply { ResultsByTime?: CeResult[]; NextPageToken?: unknown }

async function ceResults(endpoint: AwsEndpoint, options: AwsClientOptions, start: string, end: string, granularity: 'DAILY' | 'MONTHLY'): Promise<{ results: CeResult[]; more: boolean }> {
  const results: CeResult[] = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const reply = await awsJson<CeReply>(endpoint, options, 'AWSInsightsIndexService.GetCostAndUsage', {
      TimePeriod: { Start: start, End: end },
      Granularity: granularity,
      Metrics: ['UnblendedCost'],
      GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }],
      ...(token ? { NextPageToken: token } : {}),
    });
    results.push(...(Array.isArray(reply.ResultsByTime) ? reply.ResultsByTime : []));
    token = typeof reply.NextPageToken === 'string' && reply.NextPageToken ? reply.NextPageToken : undefined;
    if (!token) return { results, more: false };
  }
  return { results, more: true };
}

function ceRows(result: CeResult): { rows: ServiceCost[]; currency: string } {
  let currency = '';
  const rows: ServiceCost[] = [];
  for (const group of Array.isArray(result.Groups) ? result.Groups : []) {
    const metric = group?.Metrics?.UnblendedCost;
    currency ||= currencyCode(metric?.Unit);
    rows.push({ service: label(Array.isArray(group?.Keys) ? group.Keys[0] : undefined), cost: amount(metric?.Amount) });
  }
  return { rows, currency };
}

// ---------------------------------------------------------------------------
// Building the real dependencies
// ---------------------------------------------------------------------------

export function createCostDeps(env: Record<string, string | undefined> = process.env, options: CostOptions = {}): CostDeps {
  const now = options.now ?? Date.now;
  const endpoint = (key: keyof NonNullable<CostOptions['endpoints']>, fixed: string): string => {
    const override = options.endpoints?.[key];
    return override ? parseServiceUrl('endpoint ' + key, override) : fixed;
  };

  // AWS: Cost Explorer has one endpoint, in us-east-1, whatever AWS_REGION says.
  const ce: AwsEndpoint = { service: 'ce', region: 'us-east-1', url: endpoint('ce', 'https://ce.us-east-1.amazonaws.com') };
  const awsOptions: AwsClientOptions = {
    credentials: options.awsCredentials ?? awsCredentialSource(env, 'us-east-1'),
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
    now,
  };
  const awsConfigured = ['AWS_ACCESS_KEY_ID', 'AWS_PROFILE', 'AWS_REGION', 'AWS_ROLE_ARN', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI']
    .some((name) => (env[name] ?? '').trim() !== '') || options.awsCredentials !== undefined;

  // GCP: only through a BigQuery billing export. The table name cannot be a
  // query parameter, so every part is checked to be a plain identifier.
  const billingProject = (env.GCP_BILLING_PROJECT ?? env.GCP_PROJECT ?? '').trim();
  const dataset = (env.GCP_BILLING_DATASET ?? '').trim();
  const table = (env.GCP_BILLING_TABLE ?? '').trim();
  const location = (env.GCP_BILLING_LOCATION ?? '').trim();
  const gcpConfigured = dataset !== '' || table !== '';
  let gcpError = '';
  if (!dataset || !table) {
    gcpError = 'GCP cost needs a BigQuery billing export. Turn on "Detailed usage cost" or "Standard usage cost" export in Billing > Billing export, then set GCP_BILLING_DATASET and GCP_BILLING_TABLE (and GCP_BILLING_PROJECT if the dataset is not in GCP_PROJECT). See docs/COST.md.';
  } else if (!billingProject) gcpError = 'GCP_BILLING_PROJECT (or GCP_PROJECT) is not set.';
  else if (!isProjectId(billingProject)) gcpError = 'GCP_BILLING_PROJECT is not a project id.';
  else if (!identifier(dataset, 1024)) gcpError = 'GCP_BILLING_DATASET must be letters, digits and underscores.';
  else if (!identifier(table, 1024)) gcpError = 'GCP_BILLING_TABLE must be letters, digits and underscores.';
  else if (location && !(location.length <= 40 && [...location].every((c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '-'))) {
    gcpError = 'GCP_BILLING_LOCATION must be a location such as US, EU or us-central1.';
  }
  let maxBytes = DEFAULT_GCP_MAX_BYTES;
  const rawMax = (env.GCP_BILLING_MAX_BYTES ?? '').trim();
  if (rawMax) {
    const parsed = Number(rawMax);
    if (!Number.isInteger(parsed) || parsed < 10_000_000 || parsed > CEILING_GCP_MAX_BYTES) {
      gcpError ||= 'GCP_BILLING_MAX_BYTES must be a whole number of bytes from 10000000 to ' + CEILING_GCP_MAX_BYTES + '.';
    } else maxBytes = parsed;
  }
  let gcpApi: HostApi<'bigquery'> | undefined;
  const gcpCall = (): HostApi<'bigquery'> => {
    if (gcpApi) return gcpApi;
    const loaded = loadServiceAccount(env, options.readFile);
    if (loaded.error) throw new ServiceError(loaded.error);
    const tokenUrl = endpoint('gcpToken', TOKEN_AUDIENCE);
    const cache = new TokenCache(() => requestToken({
      service: 'Google',
      url: tokenUrl,
      form: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signServiceAccountJwt(loaded.account!, now()) },
      authHint: 'that the service account and its key exist and are enabled',
      fetcher: options.fetcher,
      timeoutMs: options.timeoutMs,
      now,
    }), now);
    gcpApi = createBearerApi<'bigquery'>({
      service: 'BigQuery',
      bases: { bigquery: endpoint('bigquery', 'https://bigquery.googleapis.com') },
      configError: '',
      cache,
      secrets: [],
      authHint: 'the service account key',
      forbiddenHint: 'The service account needs BigQuery Data Viewer on the billing dataset and BigQuery Job User on the project (docs/COST.md).',
      fetcher: options.fetcher,
      timeoutMs: options.timeoutMs,
    });
    return gcpApi;
  };

  // Azure: the Cost Management query API at subscription scope.
  const tenant = env.AZURE_TENANT_ID?.trim().toLowerCase() ?? '';
  const clientId = env.AZURE_CLIENT_ID?.trim().toLowerCase() ?? '';
  const secret = env.AZURE_CLIENT_SECRET?.trim() ?? '';
  const subscription = env.AZURE_SUBSCRIPTION_ID?.trim().toLowerCase() ?? '';
  const azureConfigured = subscription !== '';
  let azureError = '';
  for (const [variable, value, guid] of [
    ['AZURE_TENANT_ID', tenant, true], ['AZURE_CLIENT_ID', clientId, true],
    ['AZURE_CLIENT_SECRET', secret, false], ['AZURE_SUBSCRIPTION_ID', subscription, true],
  ] as const) {
    if (!value) azureError = variable + ' is not set.';
    else if (guid && !isGuid(value)) azureError = variable + ' must be a GUID.';
    if (azureError) break;
  }
  const azureLogin = endpoint('azureLogin', 'https://login.microsoftonline.com');
  const azureCall = createBearerApi<'management'>({
    service: 'Azure',
    bases: { management: endpoint('azureManagement', 'https://management.azure.com') },
    configError: azureError,
    cache: new TokenCache(() => requestToken({
      service: 'Microsoft',
      url: azureLogin + '/' + tenant + '/oauth2/v2.0/token',
      form: { grant_type: 'client_credentials', client_id: clientId, client_secret: secret, scope: AZURE_SCOPE },
      authHint: 'AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET',
      fetcher: options.fetcher,
      timeoutMs: options.timeoutMs,
      now,
    }), now),
    secrets: [secret],
    authHint: 'the service principal',
    forbiddenHint: 'The service principal needs the Cost Management Reader role on the subscription (docs/COST.md).',
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
  });

  const bigquery = async (sql: string, params: Array<{ name: string; value: number }>): Promise<unknown[][]> => {
    if (gcpError) throw new ServiceError(gcpError);
    const res = await gcpCall()<{ jobComplete?: unknown; rows?: Array<{ f?: Array<{ v?: unknown }> }>; pageToken?: unknown }>(
      'bigquery', 'POST', '/bigquery/v2/projects/' + billingProject + '/queries', {}, {
        query: sql,
        useLegacySql: false,
        parameterMode: 'NAMED',
        queryParameters: params.map((p) => ({ name: p.name, parameterType: { type: 'INT64' }, parameterValue: { value: String(p.value) } })),
        maximumBytesBilled: String(maxBytes),
        maxResults: 200,
        timeoutMs: 20_000,
        ...(location ? { location } : {}),
      });
    if (res.jobComplete !== true) throw new ServiceError('The BigQuery billing query did not finish within 20 seconds. Try a shorter window.');
    return (Array.isArray(res.rows) ? res.rows : []).map((row) => (Array.isArray(row?.f) ? row.f.map((cell) => cell?.v) : []));
  };
  const tableRef = '`' + billingProject + '.' + dataset + '.' + table + '`';

  return {
    configured: { aws: awsConfigured, gcp: gcpConfigured, azure: azureConfigured },
    now,
    async aws(start, end) {
      const { results, more } = await ceResults(ce, awsOptions, start, end, 'MONTHLY');
      let currency = '';
      const rows: ServiceCost[] = [];
      for (const result of results) {
        const part = ceRows(result);
        currency ||= part.currency;
        rows.push(...part.rows);
      }
      return { currency: currency || 'USD', services: totalsByService(rows), estimated: results.some((r) => r.Estimated === true) || undefined, ...(more ? { more: true } : {}) };
    },
    async awsDaily(start, end) {
      const { results } = await ceResults(ce, awsOptions, start, end, 'DAILY');
      return results.map((result) => {
        const part = ceRows(result);
        const day = typeof result.TimePeriod?.Start === 'string' ? result.TimePeriod.Start.slice(0, 10) : '';
        return { day, currency: part.currency || 'USD', services: totalsByService(part.rows), estimated: result.Estimated === true };
      });
    },
    async gcp(startOffset, endOffset) {
      // Whole UTC days [today - startOffset, today - endOffset), credits included (they are negative).
      const sql = [
        'SELECT service.description AS service,',
        '  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS net_cost,',
        '  ANY_VALUE(currency) AS currency',
        'FROM ' + tableRef,
        'WHERE DATE(usage_start_time) >= DATE_SUB(CURRENT_DATE(), INTERVAL @start_days DAY)',
        '  AND DATE(usage_start_time) < DATE_SUB(CURRENT_DATE(), INTERVAL @end_days DAY)',
        'GROUP BY service ORDER BY net_cost DESC LIMIT 200',
      ].join(NL);
      const rows = await bigquery(sql, [{ name: 'start_days', value: startOffset }, { name: 'end_days', value: endOffset }]);
      return {
        currency: currencyCode(rows[0]?.[2]) || 'USD',
        services: totalsByService(rows.map((r) => ({ service: label(r[0]), cost: amount(r[1]) }))),
      };
    },
    async azure(start, end) {
      const lastDay = utcDay(Date.parse(end + 'T00:00:00Z'), -1);
      const res = await azureCall<{ properties?: { columns?: Array<{ name?: unknown }>; rows?: unknown[][]; nextLink?: unknown } }>(
        'management', 'POST', '/subscriptions/' + subscription + '/providers/Microsoft.CostManagement/query',
        { 'api-version': AZURE_API },
        {
          type: 'ActualCost',
          timeframe: 'Custom',
          timePeriod: { from: start + 'T00:00:00Z', to: lastDay + 'T23:59:59Z' },
          dataset: {
            granularity: 'None',
            aggregation: { totalCost: { name: 'Cost', function: 'Sum' } },
            grouping: [{ type: 'Dimension', name: 'ServiceName' }],
          },
        });
      const columns = (res.properties?.columns ?? []).map((c) => String(c?.name ?? '').toLowerCase());
      const costAt = columns.findIndex((c) => c === 'cost' || c === 'pretaxcost' || c === 'costusd');
      const serviceAt = columns.indexOf('servicename');
      const currencyAt = columns.indexOf('currency');
      if (costAt < 0 || serviceAt < 0) throw new ServiceError('Azure Cost Management returned an unexpected result shape.');
      const rows = Array.isArray(res.properties?.rows) ? res.properties!.rows! : [];
      return {
        currency: currencyCode(rows[0]?.[currencyAt]) || 'USD',
        services: totalsByService(rows.map((r) => ({ service: label(r?.[serviceAt]), cost: amount(r?.[costAt]) }))),
        ...(res.properties?.nextLink ? { more: true } : {}),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function failure(error: unknown, provider: string): ToolResult {
  if (error instanceof AwsError || error instanceof ServiceError) return errorResult(error.message);
  return errorResult('The ' + provider + ' cost request failed.');
}

function summary(costs: ProviderCosts, limit = MAX_SERVICES): Record<string, unknown> {
  const total = costs.services.reduce((sum, s) => sum + s.cost, 0);
  return {
    currency: costs.currency,
    total: round(total),
    services: costs.services.slice(0, limit).map((s) => ({ service: s.service, cost: round(s.cost) })),
    ...(costs.services.length > limit ? { otherServices: costs.services.length - limit } : {}),
    ...(costs.estimated ? { estimated: true } : {}),
    ...((costs as { more?: boolean }).more ? { more: true } : {}),
  };
}

export interface SpikeRow {
  provider: Provider;
  service: string;
  previous: number;
  recent: number;
  change: number;
  changePercent: number | null;
}

/** Per-service increases, largest first. Services that fell or stayed flat are left out. */
export function rankIncreases(provider: Provider, previous: ServiceCost[], recent: ServiceCost[]): SpikeRow[] {
  const before = new Map(previous.map((s) => [s.service, s.cost]));
  const after = new Map(recent.map((s) => [s.service, s.cost]));
  const rows: SpikeRow[] = [];
  for (const service of new Set([...before.keys(), ...after.keys()])) {
    const p = before.get(service) ?? 0;
    const r = after.get(service) ?? 0;
    const change = r - p;
    if (round(change) <= 0) continue;
    rows.push({
      provider, service, previous: round(p), recent: round(r), change: round(change),
      changePercent: p > 0 ? Math.round((change / p) * 1000) / 10 : null,
    });
  }
  return rows.sort((a, b) => b.change - a.change);
}

const daysSchema = (fallback: number) => z.object({ days: z.number().int().min(1).max(MAX_DAYS).default(fallback) });
const spikeSchema = z.object({ providers: z.array(z.enum(['aws', 'gcp', 'azure'])).min(1).max(3).optional() });

export function registerCostTools(server: McpServer, deps: CostDeps): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);
  const window = (days: number): { start: string; end: string; days: number } => {
    const now = deps.now();
    return { start: utcDay(now, -days), end: utcDay(now, 0), days };
  };

  const byService = daysSchema(30);
  registerTool('cost_aws_by_service', {
    title: 'AWS cost by service',
    description: 'AWS spend per service over the last N whole days (default 30, max 90), from Cost Explorer, unblended.' + CE_CHARGE,
    inputSchema: byService.shape,
  }, async (raw: never) => {
    const parsed = byService.safeParse(raw ?? {});
    if (!parsed.success) return errorResult('days must be a whole number from 1 to ' + MAX_DAYS + '.');
    const w = window(parsed.data.days);
    try {
      return dataResult('aws cost by service', { provider: 'aws', window: w, ...summary(await deps.aws(w.start, w.end)) });
    } catch (error) {
      return failure(error, 'AWS');
    }
  });

  const daily = daysSchema(14);
  registerTool('cost_aws_daily', {
    title: 'AWS daily cost',
    description: 'AWS spend per day over the last N whole days (default 14, max 90), each with its top 5 services.' + CE_CHARGE,
    inputSchema: daily.shape,
  }, async (raw: never) => {
    const parsed = daily.safeParse(raw ?? {});
    if (!parsed.success) return errorResult('days must be a whole number from 1 to ' + MAX_DAYS + '.');
    const w = window(parsed.data.days);
    try {
      const days = await deps.awsDaily(w.start, w.end);
      return dataResult('aws daily cost', {
        provider: 'aws',
        window: w,
        currency: days[0]?.currency ?? 'USD',
        days: days.map((d) => ({
          day: d.day,
          total: round(d.services.reduce((sum, s) => sum + s.cost, 0)),
          top: d.services.slice(0, 5).map((s) => ({ service: s.service, cost: round(s.cost) })),
          ...(d.estimated ? { estimated: true } : {}),
        })),
      });
    } catch (error) {
      return failure(error, 'AWS');
    }
  });

  const gcpSchema = daysSchema(30);
  registerTool('cost_gcp', {
    title: 'GCP cost by service',
    description: 'GCP spend per service over the last N whole days (default 30, max 90), net of credits, from the BigQuery billing export (a parameterised query with a bytes-billed cap). Without the export configured it says how to set it up.',
    inputSchema: gcpSchema.shape,
  }, async (raw: never) => {
    const parsed = gcpSchema.safeParse(raw ?? {});
    if (!parsed.success) return errorResult('days must be a whole number from 1 to ' + MAX_DAYS + '.');
    const w = window(parsed.data.days);
    try {
      return dataResult('gcp cost by service', { provider: 'gcp', window: w, ...summary(await deps.gcp(parsed.data.days, 0)) });
    } catch (error) {
      return failure(error, 'GCP');
    }
  });

  const azureSchema = daysSchema(30);
  registerTool('cost_azure', {
    title: 'Azure cost by service',
    description: 'Azure actual cost per service over the last N whole days (default 30, max 90), for the configured subscription, from Cost Management.',
    inputSchema: azureSchema.shape,
  }, async (raw: never) => {
    const parsed = azureSchema.safeParse(raw ?? {});
    if (!parsed.success) return errorResult('days must be a whole number from 1 to ' + MAX_DAYS + '.');
    const w = window(parsed.data.days);
    try {
      return dataResult('azure cost by service', { provider: 'azure', window: w, ...summary(await deps.azure(w.start, w.end)) });
    } catch (error) {
      return failure(error, 'Azure');
    }
  });

  registerTool('cost_why_spike', {
    title: 'Why did cost spike?',
    description: 'Compare the last 7 whole days with the 7 before, per service, across the configured providers (or the ones named), and rank the increases. Numbers only; explain them from the data. AWS makes one Cost Explorer request per window (about $0.01 each).',
    inputSchema: spikeSchema.shape,
  }, async (raw: never) => {
    const parsed = spikeSchema.safeParse(raw ?? {});
    if (!parsed.success) return errorResult('providers must be a list of aws, gcp and azure.');
    const chosen = parsed.data.providers ?? PROVIDERS.filter((p) => deps.configured[p]);
    if (chosen.length === 0) return errorResult('No cost provider is configured. See docs/COST.md.');
    const now = deps.now();
    const recentW = { start: utcDay(now, -SPIKE_WINDOW_DAYS), end: utcDay(now, 0) };
    const previousW = { start: utcDay(now, -2 * SPIKE_WINDOW_DAYS), end: utcDay(now, -SPIKE_WINDOW_DAYS) };
    const fetchBoth = async (provider: Provider): Promise<[ProviderCosts, ProviderCosts]> => {
      if (provider === 'aws') return Promise.all([deps.aws(previousW.start, previousW.end), deps.aws(recentW.start, recentW.end)]);
      if (provider === 'gcp') return Promise.all([deps.gcp(2 * SPIKE_WINDOW_DAYS, SPIKE_WINDOW_DAYS), deps.gcp(SPIKE_WINDOW_DAYS, 0)]);
      return Promise.all([deps.azure(previousW.start, previousW.end), deps.azure(recentW.start, recentW.end)]);
    };
    const settled = await Promise.allSettled(chosen.map(fetchBoth));
    const providers: Array<Record<string, unknown>> = [];
    const increases: SpikeRow[] = [];
    settled.forEach((outcome, index) => {
      const provider = chosen[index]!;
      if (outcome.status === 'rejected') {
        const reason = outcome.reason;
        providers.push({ provider, error: reason instanceof AwsError || reason instanceof ServiceError ? reason.message : 'request failed' });
        return;
      }
      const [previous, recent] = outcome.value;
      const prevTotal = previous.services.reduce((s, x) => s + x.cost, 0);
      const recentTotal = recent.services.reduce((s, x) => s + x.cost, 0);
      providers.push({
        provider, currency: recent.currency, previousTotal: round(prevTotal), recentTotal: round(recentTotal),
        change: round(recentTotal - prevTotal),
      });
      increases.push(...rankIncreases(provider, previous.services, recent.services));
    });
    if (providers.every((p) => 'error' in p)) {
      return errorResult('No provider answered: ' + providers.map((p) => p.provider + ': ' + String(p.error)).join(' '));
    }
    increases.sort((a, b) => b.change - a.change);
    return dataResult('cost spike comparison', {
      windows: { previous: previousW, recent: recentW, note: 'whole UTC days; end is exclusive' },
      providers,
      increases: increases.slice(0, 15),
      note: "Increases per service, largest first, in each provider's own currency. These are numbers only; any explanation must come from them.",
    });
  });
}

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerCostTools(server, createCostDeps());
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
