#!/usr/bin/env node
/** New Relic MCP server (read only): NRQL queries and open alert issues through NerdGraph. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { ConfigError, VendorError, createJsonApi, graphql, num, runMain, str, strings, text, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-newrelic';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

/** NerdGraph hosts by region. The key goes only to one of these. */
export const NERDGRAPH_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  us: 'https://api.newrelic.com',
  eu: 'https://api.eu.newrelic.com',
});
export const MAX_NRQL_LENGTH = 1000;
export const MAX_ROWS = 100;
const NRQL_TIMEOUT_SECONDS = 10;
const ISSUE_WINDOW_MS = 7 * 24 * 3600_000;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  nr_nrql: 'read',
  nr_alert_incidents: 'read',
});

/** NRQL is a query language with no writes; still, only a query that starts as one is sent. */
export function isNrql(value: string): boolean {
  const head = value.trim().slice(0, 8).toUpperCase();
  return head.startsWith('SELECT ') || head.startsWith('FROM ') || head.startsWith('SHOW ');
}

const nrqlSchema = z.object({
  query: text(1, MAX_NRQL_LENGTH).refine(isNrql),
});
const incidentsSchema = z.object({
  limit: z.number().int().min(1).max(50).default(20),
});

function readRegion(raw: string | undefined): string {
  const region = (raw?.trim() || 'us').toLowerCase();
  const host = NERDGRAPH_HOSTS[region];
  if (!host) throw new ConfigError('NEW_RELIC_REGION must be us or eu.');
  return host;
}

export function createNewRelicApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const host = readRegion(env.NEW_RELIC_REGION);
  const key = env.NEW_RELIC_API_KEY?.trim() ?? '';
  return createJsonApi({
    vendor: 'New Relic',
    base: host,
    credentials: [{ name: 'NEW_RELIC_API_KEY', value: key }],
    headers: { 'API-Key': key },
    authHint: 'Check NEW_RELIC_API_KEY (a user key).',
    hooks,
  });
}

const NRQL_QUERY = [
  'query ($accountId: Int!, $nrql: Nrql!) {',
  '  actor { account(id: $accountId) { nrql(query: $nrql, timeout: ' + NRQL_TIMEOUT_SECONDS + ') { results } } }',
  '}',
].join(NL);

const ISSUES_QUERY = [
  'query ($accountId: Int!, $timeWindow: TimeWindowInput) {',
  '  actor { account(id: $accountId) { aiIssues {',
  '    issues(filter: { states: [ACTIVATED, CREATED] }, timeWindow: $timeWindow) {',
  '      issues { issueId title priority state activatedAt createdAt conditionName policyName entityNames totalIncidents }',
  '    }',
  '  } } }',
  '}',
].join(NL);

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;

function iso(ms: unknown): string | undefined {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function registerNewRelicTools(
  server: McpServer,
  api: JsonApi,
  env: Record<string, string | undefined> = process.env,
  now: () => number = () => Date.now(),
): void {
  const tool = toolRegistrar(server, 'New Relic', TOOL_RISKS);
  const accountId = (): number => {
    const value = env.NEW_RELIC_ACCOUNT_ID?.trim() ?? '';
    if (!value) throw new VendorError('NEW_RELIC_ACCOUNT_ID is not set.');
    if (!/^[0-9]{1,12}$/.test(value)) throw new VendorError('NEW_RELIC_ACCOUNT_ID is not a number.');
    return Number(value);
  };

  tool('nr_nrql', {
    title: 'Run a New Relic NRQL query',
    description: 'Run one NRQL query (SELECT, FROM or SHOW, at most ' + MAX_NRQL_LENGTH + ' characters) against the account. ' +
      'Returns at most ' + MAX_ROWS + ' rows; add LIMIT or a narrower WHERE for more focus.',
    schema: nrqlSchema,
    invalid: 'Invalid NRQL: 1-' + MAX_NRQL_LENGTH + ' printable characters on one line, starting with SELECT, FROM or SHOW.',
  }, async ({ query }) => {
    const data = await graphql<{ actor?: { account?: { nrql?: { results?: unknown } } } }>(api, '/graphql', NRQL_QUERY, {
      accountId: accountId(),
      nrql: query,
    });
    const results = data.actor?.account?.nrql?.results;
    const rows = Array.isArray(results) ? results : [];
    return dataResult('new relic nrql results', {
      rowCount: rows.length,
      ...(rows.length > MAX_ROWS ? { rowsShown: MAX_ROWS } : {}),
      rows: rows.slice(0, MAX_ROWS),
    });
  });

  tool('nr_alert_incidents', {
    title: 'Open New Relic alert issues',
    description: 'List open alert issues (activated or created in the last 7 days), with their conditions, policies and entities (default 20, max 50).',
    schema: incidentsSchema,
    invalid: 'Invalid filter: limit 1-50.',
  }, async ({ limit }) => {
    const end = now();
    const data = await graphql<{ actor?: { account?: { aiIssues?: { issues?: { issues?: unknown } } } } }>(api, '/graphql', ISSUES_QUERY, {
      accountId: accountId(),
      timeWindow: { startTime: end - ISSUE_WINDOW_MS, endTime: end },
    });
    const issues = data.actor?.account?.aiIssues?.issues?.issues;
    return dataResult('new relic open issues', (Array.isArray(issues) ? issues : []).slice(0, limit).map((i) => {
      const o = obj(i);
      return {
        id: str(o.issueId, 60),
        title: strings(o.title, 3, 300),
        priority: str(o.priority, 20),
        state: str(o.state, 20),
        activated: iso(o.activatedAt),
        created: iso(o.createdAt),
        conditions: strings(o.conditionName, 5, 200),
        policies: strings(o.policyName, 5, 200),
        entities: strings(o.entityNames, 10, 200),
        incidents: num(o.totalIncidents),
      };
    }));
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerNewRelicTools(server, createNewRelicApi()));
}
