#!/usr/bin/env node
/** Azure DevOps MCP server: pipelines, runs and their logs, repos and work items, plus approved runs and new work items. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  bool, CiError, createHttpClient, lines, logResult, multiline, num, parseBaseUrl, positiveId, printable,
  REQUEST_TIMEOUT_MS, safeSegment, shortText, startupMessage, str, tailLog, toolDefiner, type HttpClient,
} from '../shared/ci-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-azure-devops';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);
const API_VERSION = '7.1';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  azdo_list_pipelines: 'read',
  azdo_list_runs: 'read',
  azdo_run_log: 'read',
  azdo_list_repos: 'read',
  azdo_list_work_items: 'read',
  azdo_run_pipeline: 'write',
  azdo_create_work_item: 'write',
});

export const MAX_WIQL_CHARS = 2000;

/**
 * AZDO_ORG_URL is https://dev.azure.com/<org> (or an Azure DevOps Server
 * collection URL). The PAT is basic auth with an empty user name.
 */
export function createAzdoApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): HttpClient {
  const base = parseBaseUrl(env.AZDO_ORG_URL, 'AZDO_ORG_URL');
  if (new URL(base).pathname.length <= 1) throw new CiError('AZDO_ORG_URL must name the organisation, like https://dev.azure.com/<org>.');
  const pat = env.AZDO_PAT?.trim() ?? '';
  return createHttpClient({
    service: 'Azure DevOps',
    base,
    credentials: [['AZDO_PAT', pat]],
    authHeaders: () => ({ Authorization: 'Basic ' + Buffer.from(':' + pat, 'utf8').toString('base64') }),
    authHint: 'Check AZDO_PAT and that it has not expired.',
    fetcher,
    timeoutMs,
  });
}

/** Project names: letters, digits, space and _ . - only, trimmed, at most 64. */
export function isProjectName(value: string): boolean {
  return value.trim() === value && safeSegment(value, ' ', 64);
}

const project = z.string().min(1).max(64).refine(isProjectName);

function projectPath(name: string): string {
  return '/' + encodeURIComponent(name) + '/_apis';
}

/** refs/heads/x, refs/tags/x or a bare branch name (becomes refs/heads/x). */
function refName(value: string): string | undefined {
  if (!printable(value) || value.includes(' ') || value.includes('..') || value.startsWith('-') || value.endsWith('/')) return undefined;
  for (const char of value) if ('~^:?*['.includes(char) || char.charCodeAt(0) === 92) return undefined;
  if (value.startsWith('refs/heads/') || value.startsWith('refs/tags/')) return value;
  if (value.startsWith('refs/')) return undefined;
  return 'refs/heads/' + value;
}

const WORK_ITEM_TYPE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ ';

function isWorkItemType(value: string): boolean {
  return value.trim() === value && [...value].every((c) => WORK_ITEM_TYPE_CHARS.includes(c));
}

/** WIQL: a SELECT, printable, at most 2000 characters. It is a query language with no writes. */
function isWiql(value: string): boolean {
  return multiline(value) && value.trim().toLowerCase().startsWith('select ');
}

const listPipelines = z.object({ project, limit: z.number().int().min(1).max(200).default(50) });
const listRuns = z.object({ project, pipeline_id: positiveId, limit: z.number().int().min(1).max(100).default(20) });
const runLog = z.object({ project, run_id: positiveId, log_id: positiveId.optional(), lines });
const listRepos = z.object({ project });
const listWorkItems = z.object({
  project,
  wiql: z.string().min(1).max(MAX_WIQL_CHARS).refine(isWiql),
  limit: z.number().int().min(1).max(50).default(20),
});
const runPipeline = z.object({
  project,
  pipeline_id: positiveId,
  branch: z.string().min(1).max(250).refine((v) => refName(v) !== undefined).optional(),
  parameters: z.record(z.string().min(1).max(100).refine((k) => safeSegment(k)), z.string().max(1000).refine(printable))
    .refine((p) => Object.keys(p).length <= 20).optional(),
});
const createWorkItem = z.object({
  project,
  type: z.string().min(1).max(50).refine(isWorkItemType),
  title: shortText(255),
  description: z.string().min(1).max(8000).refine(multiline).optional(),
  tags: z.array(z.string().min(1).max(50).refine((t) => printable(t) && !t.includes(';'))).max(10).optional(),
});

const PROJECT_HELP = 'project is a project name (letters, digits, space, _ . -; at most 64)';

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value as Obj : {});
const values = (value: unknown): Obj[] => (Array.isArray(obj(value).value) ? (obj(value).value as unknown[]).map(obj) : []);
const webLink = (o: Obj): string | undefined => str(obj(obj(o._links).web).href, 500) ?? str(obj(obj(o._links).html).href, 500);

/** System.Description is HTML: escape the text and keep its line breaks. */
function htmlText(value: string): string {
  const CR = String.fromCharCode(13);
  return value
    .split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;')
    .split(CR).join('').split(NL).join('<br>');
}

export function registerAzdoTools(server: McpServer, api: HttpClient): void {
  const tool = toolDefiner(server, 'Azure DevOps', TOOL_RISKS);
  const v = { 'api-version': API_VERSION };

  tool('azdo_list_pipelines', {
    title: 'List Azure DevOps pipelines',
    description: 'List the pipelines of a project (default 50, max 200).',
    schema: listPipelines,
    invalid: 'Invalid filter: ' + PROJECT_HELP + '; limit 1-200.',
  }, async ({ project: p, limit }) => {
    const res = await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/pipelines', query: { ...v, '$top': limit, orderBy: 'name asc' } });
    return dataResult('azure devops pipelines', values(res).slice(0, limit).map((pl) => ({
      id: num(pl.id), name: str(pl.name, 200), folder: str(pl.folder, 300), revision: num(pl.revision),
    })));
  });

  tool('azdo_list_runs', {
    title: 'List Azure DevOps pipeline runs',
    description: 'Recent runs of a pipeline, newest first (default 20, max 100). A run id feeds azdo_run_log.',
    schema: listRuns,
    invalid: 'Invalid filter: ' + PROJECT_HELP + '; pipeline_id is a positive integer; limit 1-100.',
  }, async ({ project: p, pipeline_id, limit }) => {
    // The Build API: a pipeline run is a build, and it can filter and limit, which the runs list cannot.
    const res = await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/build/builds', query: {
      ...v, definitions: pipeline_id, '$top': limit, queryOrder: 'queueTimeDescending',
    } });
    return dataResult('azure devops runs', values(res).slice(0, limit).map((b) => ({
      id: num(b.id),
      number: str(b.buildNumber, 100),
      status: str(b.status, 40),
      result: str(b.result, 40),
      branch: str(b.sourceBranch, 250),
      commit: str(b.sourceVersion, 12),
      reason: str(b.reason, 40),
      requested_for: str(obj(b.requestedFor).displayName, 200),
      queued: str(b.queueTime, 40),
      finished: str(b.finishTime, 40),
      web_url: webLink(b),
    })));
  });

  tool('azdo_run_log', {
    title: 'Get an Azure DevOps run log',
    description: 'The end of the log of a run: the last lines (default 300, max 2000), capped at 20 kB. ' +
      'Without log_id, picks the log of the last failed task (or the last job) and lists the failed tasks.',
    schema: runLog,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; run_id and log_id are positive integers; lines 1-2000.',
  }, async ({ project: p, run_id, log_id, lines: wanted }) => {
    let chosen = log_id;
    let chosenName: string | undefined;
    let failed: string[] = [];
    if (chosen === undefined) {
      const timeline = obj(await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/build/builds/' + run_id + '/timeline', query: v }));
      const records = (Array.isArray(timeline.records) ? timeline.records.map(obj) : [])
        .filter((r) => num(obj(r.log).id) !== undefined)
        .sort((a, b) => String(a.finishTime ?? '').localeCompare(String(b.finishTime ?? '')));
      const failedTasks = records.filter((r) => r.type === 'Task' && r.result === 'failed');
      failed = failedTasks.map((r) => str(r.name, 200) ?? '').filter(Boolean).slice(0, 20);
      const pick = failedTasks.at(-1) ?? records.filter((r) => r.type === 'Job').at(-1) ?? records.at(-1);
      if (!pick) throw new CiError('Azure DevOps has no logs for that run yet.');
      chosen = num(obj(pick.log).id);
      chosenName = str(pick.name, 200);
    }
    const reply = await api.request({
      method: 'GET', path: projectPath(p) + '/build/builds/' + run_id + '/logs/' + chosen, query: v, accept: 'text/plain', tail: true,
    });
    return logResult('azure devops run log', {
      project: p,
      run: run_id,
      log: chosen,
      step: chosenName,
      failed_tasks: failed.length > 0 ? failed.join(', ') : undefined,
    }, tailLog(reply.text, wanted, { cutFront: reply.cut }));
  });

  tool('azdo_list_repos', {
    title: 'List Azure DevOps repositories',
    description: 'The Git repositories of a project (at most 200).',
    schema: listRepos,
    invalid: 'Invalid request: ' + PROJECT_HELP + '.',
  }, async ({ project: p }) => {
    const res = await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/git/repositories', query: v });
    return dataResult('azure devops repositories', values(res).slice(0, 200).map((r) => ({
      id: str(r.id, 40),
      name: str(r.name, 200),
      default_branch: str(r.defaultBranch, 250),
      disabled: bool(r.isDisabled),
      size: num(r.size),
      web_url: str(r.webUrl, 500),
    })));
  });

  tool('azdo_list_work_items', {
    title: 'Query Azure DevOps work items',
    description: 'Run a WIQL query (a SELECT, at most ' + MAX_WIQL_CHARS + ' characters) and return the matching work items ' +
      '(default 20, max 50): id, type, title, state, assignee name, tags, last change.',
    schema: listWorkItems,
    invalid: 'Invalid query: ' + PROJECT_HELP + '; wiql is a SELECT of at most ' + MAX_WIQL_CHARS + ' characters; limit 1-50.',
  }, async ({ project: p, wiql, limit }) => {
    const res = obj(await api.json<unknown>({ method: 'POST', path: projectPath(p) + '/wit/wiql', query: { ...v, '$top': limit }, json: { query: wiql } }));
    const direct = Array.isArray(res.workItems) ? res.workItems.map((w) => num(obj(w).id)) : [];
    const linked = Array.isArray(res.workItemRelations) ? res.workItemRelations.map((r) => num(obj(obj(r).target).id)) : [];
    const ids = [...new Set([...direct, ...linked].filter((id): id is number => id !== undefined))].slice(0, limit);
    if (ids.length === 0) return dataResult('azure devops work items', []);
    const items = await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/wit/workitems', query: {
      ...v,
      ids: ids.join(','),
      fields: 'System.Id,System.WorkItemType,System.Title,System.State,System.AssignedTo,System.Tags,System.ChangedDate',
      errorPolicy: 'omit',
    } });
    return dataResult('azure devops work items', values(items).map((w) => {
      const f = obj(w.fields);
      return {
        id: num(w.id),
        type: str(f['System.WorkItemType'], 50),
        title: str(f['System.Title'], 300),
        state: str(f['System.State'], 50),
        // The display name only; the identity also carries an email address.
        assigned_to: str(obj(f['System.AssignedTo']).displayName, 200),
        tags: str(f['System.Tags'], 300),
        changed: str(f['System.ChangedDate'], 40),
      };
    }));
  });

  tool('azdo_run_pipeline', {
    title: 'Run an Azure DevOps pipeline',
    description: 'Queue a run of a pipeline, optionally on a branch or tag (refs/heads/x, refs/tags/x or a branch name) ' +
      'and with template parameters (at most 20).',
    schema: runPipeline,
    invalid: 'Invalid run: ' + PROJECT_HELP + '; pipeline_id is a positive integer; branch a ref without spaces; ' +
      'parameter names letters, digits and _ . -, values up to 1000 printable characters, at most 20.',
  }, async ({ project: p, pipeline_id, branch, parameters }) => {
    const body: Obj = {};
    if (branch) body.resources = { repositories: { self: { refName: refName(branch)! } } };
    if (parameters && Object.keys(parameters).length > 0) body.templateParameters = parameters;
    const run = obj(await api.json<unknown>({ method: 'POST', path: projectPath(p) + '/pipelines/' + pipeline_id + '/runs', query: v, json: body }));
    return dataResult('azure devops run queued', {
      id: num(run.id), name: str(run.name, 200), state: str(run.state, 40), web_url: webLink(run),
    });
  });

  tool('azdo_create_work_item', {
    title: 'Create an Azure DevOps work item',
    description: 'Create a work item (Bug, Task, Issue, User Story, ...) with a title, an optional plain-text description and tags; ' +
      'it is always tagged vigyl.',
    schema: createWorkItem,
    invalid: 'Invalid work item: ' + PROJECT_HELP + '; type is letters and spaces; title 1-255 printable characters; ' +
      'description up to 8000; at most 10 tags without ";".',
  }, async ({ project: p, type, title, description, tags }) => {
    const allTags = [...new Set([...(tags ?? []), 'vigyl'])];
    const patch: Array<{ op: 'add'; path: string; value: string }> = [
      { op: 'add', path: '/fields/System.Title', value: title },
      { op: 'add', path: '/fields/System.Tags', value: allTags.join('; ') },
    ];
    if (description) patch.push({ op: 'add', path: '/fields/System.Description', value: htmlText(description) });
    const item = obj(await api.json<unknown>({
      method: 'POST',
      path: projectPath(p) + '/wit/workitems/$' + encodeURIComponent(type),
      query: v,
      body: JSON.stringify(patch),
      contentType: 'application/json-patch+json',
    }));
    const f = obj(item.fields);
    return dataResult('azure devops work item created', {
      id: num(item.id),
      type: str(f['System.WorkItemType'], 50) ?? type,
      title: str(f['System.Title'], 300) ?? title,
      state: str(f['System.State'], 50),
      tags: allTags,
      web_url: webLink(item),
    });
  });
}

async function main(): Promise<void> {
  const api = createAzdoApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerAzdoTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + startupMessage(error, 'Azure DevOps') + NL);
    process.exit(1);
  });
}
