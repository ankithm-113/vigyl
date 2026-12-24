#!/usr/bin/env node
/** CircleCI MCP server: pipelines, workflows, jobs and job logs, plus an approved rerun from failed. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  CiError, createHttpClient, isUuid, lines, logResult, num, parseBaseUrl, positiveId,
  printable, readCapped, REQUEST_TIMEOUT_MS, safeSegment, startupMessage, str, tailLog, toolDefiner,
  type HttpClient,
} from '../shared/ci-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-circleci';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  circleci_pipelines: 'read',
  circleci_workflows: 'read',
  circleci_job_details: 'read',
  circleci_job_log: 'read',
  circleci_rerun_failed: 'write',
});

/** Step outputs read for one log, newest first, so a huge job cannot fan out into hundreds of requests. */
export const MAX_STEP_OUTPUTS = 25;
const STEP_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface CircleApi extends HttpClient {
  /** Fetch a step output URL from a job reply: no token, no redirects, capped. */
  stepOutput(url: string): Promise<string>;
}

/** CIRCLECI_URL defaults to https://circleci.com (a CircleCI server install may set its own); CIRCLECI_TOKEN goes in Circle-Token. */
export function createCircleciApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): CircleApi {
  const base = parseBaseUrl(env.CIRCLECI_URL, 'CIRCLECI_URL', 'https://circleci.com');
  const token = env.CIRCLECI_TOKEN?.trim() ?? '';
  const client = createHttpClient({
    service: 'CircleCI',
    base,
    credentials: [['CIRCLECI_TOKEN', token]],
    authHeaders: () => ({ 'Circle-Token': token }),
    authHint: 'Check CIRCLECI_TOKEN.',
    fetcher,
    timeoutMs,
  });
  const baseOrigin = new URL(base).origin;

  const stepOutput = async (raw: string): Promise<string> => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new CiError('CircleCI gave a step output address that is not a URL.');
    }
    // Output URLs are pre-signed storage links on another host. They get no
    // token, and only https to a named host (or the configured base itself),
    // so a reply cannot point the server at a loopback or private address.
    const host = url.hostname;
    const ipLiteral = host.startsWith('[') || [...host].every((c) => c === '.' || (c >= '0' && c <= '9'));
    const named = url.protocol === 'https:' && !ipLiteral && host !== 'localhost' && !host.endsWith('.localhost');
    if (url.origin !== baseOrigin && !named) throw new CiError('Refused a CircleCI step output address that is not https to a named host.');
    if (url.username || url.password) throw new CiError('Refused a CircleCI step output address with credentials in it.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetcher(url.toString(), { method: 'GET', headers: { Accept: 'application/json' }, redirect: 'manual', signal: controller.signal });
      } catch {
        throw new CiError(controller.signal.aborted ? 'CircleCI step output did not arrive within ' + Math.round(timeoutMs / 1000) + ' seconds.' : 'Could not read a CircleCI step output.');
      }
      if (response.status < 200 || response.status >= 300) {
        throw new CiError('CircleCI step output answered HTTP ' + response.status + '; not followed.');
      }
      try {
        return await readCapped(response, STEP_OUTPUT_BYTES, 'CircleCI step output');
      } catch (error) {
        if (error instanceof CiError) throw error;
        throw new CiError('Could not read a CircleCI step output.');
      }
    } finally {
      clearTimeout(timer);
    }
  };

  return { ...client, stepOutput };
}

const VCS = ['gh', 'github', 'bb', 'bitbucket', 'circleci'];

/** gh/org/repo, bb/org/repo or circleci/<org id>/<project id>. */
export function isProjectSlug(value: string): boolean {
  const parts = value.split('/');
  return parts.length === 3 && VCS.includes(parts[0]!) && safeSegment(parts[1]!) && safeSegment(parts[2]!);
}

const projectSlug = z.string().min(1).max(250).refine(isProjectSlug);
const uuid = z.string().length(36).refine(isUuid);

function slugPath(slug: string): string {
  return slug.split('/').map(encodeURIComponent).join('/');
}

function isBranch(value: string): boolean {
  return printable(value) && !value.includes(' ') && !value.includes('..');
}

const pipelinesSchema = z.object({
  project_slug: projectSlug,
  branch: z.string().min(1).max(255).refine(isBranch).optional(),
  limit: z.number().int().min(1).max(20).default(10),
});
const workflowsSchema = z.object({ pipeline_id: uuid.optional(), workflow_id: uuid.optional() })
  .refine((v) => (v.pipeline_id === undefined) !== (v.workflow_id === undefined));
const jobSchema = z.object({ project_slug: projectSlug, job_number: positiveId });
const jobLogSchema = z.object({ project_slug: projectSlug, job_number: positiveId, lines });
const rerunSchema = z.object({ workflow_id: uuid });

const SLUG_HELP = 'project_slug is like gh/org/repo, bb/org/repo or circleci/<org id>/<project id>';

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value as Obj : {});
const items = (value: unknown): Obj[] => (Array.isArray(obj(value).items) ? (obj(value).items as unknown[]).map(obj) : []);

function workflowSummary(w: Obj) {
  return {
    id: str(w.id, 40),
    name: str(w.name, 200),
    status: str(w.status, 40),
    pipeline_number: num(w.pipeline_number),
    created_at: str(w.created_at, 40),
    stopped_at: str(w.stopped_at, 40),
  };
}

export function registerCircleciTools(server: McpServer, api: CircleApi): void {
  const tool = toolDefiner(server, 'CircleCI', TOOL_RISKS);

  tool('circleci_pipelines', {
    title: 'List CircleCI pipelines',
    description: 'Recent pipelines of a project, newest first, optionally for one branch (default 10, max 20).',
    schema: pipelinesSchema,
    invalid: 'Invalid filter: ' + SLUG_HELP + '; branch has no spaces; limit 1-20.',
  }, async ({ project_slug, branch, limit }) => {
    const res = await api.json<unknown>({ method: 'GET', path: '/api/v2/project/' + slugPath(project_slug) + '/pipeline', query: { branch } });
    return dataResult('circleci pipelines', items(res).slice(0, limit).map((p) => {
      const vcs = obj(p.vcs);
      return {
        id: str(p.id, 40),
        number: num(p.number),
        state: str(p.state, 40),
        created_at: str(p.created_at, 40),
        trigger: str(obj(p.trigger).type, 40),
        branch: str(vcs.branch, 255),
        tag: str(vcs.tag, 255),
        revision: str(vcs.revision, 12),
        commit: str(obj(vcs.commit).subject, 300),
        errors: Array.isArray(p.errors) ? p.errors.map((e) => str(obj(e).message, 300)).filter(Boolean).slice(0, 5) : [],
      };
    }));
  });

  tool('circleci_workflows', {
    title: 'CircleCI workflows',
    description: 'With pipeline_id, the workflows of a pipeline; with workflow_id, that workflow and its jobs ' +
      '(job numbers feed circleci_job_details and circleci_job_log). Give exactly one.',
    schema: workflowsSchema,
    invalid: 'Invalid request: give exactly one of pipeline_id or workflow_id, each a UUID.',
  }, async ({ pipeline_id, workflow_id }) => {
    if (pipeline_id) {
      const res = await api.json<unknown>({ method: 'GET', path: '/api/v2/pipeline/' + pipeline_id + '/workflow' });
      return dataResult('circleci workflows', items(res).slice(0, 50).map(workflowSummary));
    }
    const workflow = obj(await api.json<unknown>({ method: 'GET', path: '/api/v2/workflow/' + workflow_id }));
    const jobs = await api.json<unknown>({ method: 'GET', path: '/api/v2/workflow/' + workflow_id + '/job' });
    return dataResult('circleci workflow', {
      workflow: { ...workflowSummary(workflow), project_slug: str(workflow.project_slug, 250) },
      jobs: items(jobs).slice(0, 100).map((j) => ({
        job_number: num(j.job_number),
        name: str(j.name, 200),
        status: str(j.status, 40),
        type: str(j.type, 40),
        started_at: str(j.started_at, 40),
        stopped_at: str(j.stopped_at, 40),
      })),
    });
  });

  tool('circleci_job_details', {
    title: 'CircleCI job details',
    description: 'One job: status, timing, executor, parallelism, messages and its workflow.',
    schema: jobSchema,
    invalid: 'Invalid request: ' + SLUG_HELP + '; job_number is a positive integer.',
  }, async ({ project_slug, job_number }) => {
    const j = obj(await api.json<unknown>({ method: 'GET', path: '/api/v2/project/' + slugPath(project_slug) + '/job/' + job_number }));
    const executor = obj(j.executor);
    const workflow = obj(j.latest_workflow);
    return dataResult('circleci job', {
      number: num(j.number),
      name: str(j.name, 200),
      status: str(j.status, 40),
      started_at: str(j.started_at, 40),
      stopped_at: str(j.stopped_at, 40),
      queued_at: str(j.queued_at, 40),
      duration_ms: num(j.duration),
      parallelism: num(j.parallelism),
      executor: { type: str(executor.type, 40), resource_class: str(executor.resource_class, 60) },
      messages: Array.isArray(j.messages) ? j.messages.map(obj).slice(0, 10).map((m) => ({
        type: str(m.type, 40), message: str(m.message, 500), reason: str(m.reason, 200),
      })) : [],
      contexts: Array.isArray(j.contexts) ? j.contexts.map((c) => str(obj(c).name, 100)).filter(Boolean).slice(0, 20) : [],
      workflow: { id: str(workflow.id, 40), name: str(workflow.name, 200) },
      web_url: str(j.web_url, 500),
    });
  });

  tool('circleci_job_log', {
    title: 'Get a CircleCI job log',
    description: "The end of a job's output, read from its steps: the last lines (default 300, max 2000), capped at 20 kB. " +
      'Uses the v1.1 job API, so it works for gh/ and bb/ projects.',
    schema: jobLogSchema,
    invalid: 'Invalid request: ' + SLUG_HELP + '; job_number is a positive integer; lines 1-2000.',
  }, async ({ project_slug, job_number, lines: wanted }) => {
    const [vcs, org, repo] = project_slug.split('/') as [string, string, string];
    if (vcs === 'circleci') {
      return { content: [{ type: 'text', text: 'Step output is only served by the CircleCI v1.1 API, which has no circleci/ projects. Use circleci_job_details and the job page.' }], isError: true };
    }
    const v1 = vcs === 'gh' ? 'github' : vcs === 'bb' ? 'bitbucket' : vcs;
    const job = obj(await api.json<unknown>({ method: 'GET', path: '/api/v1.1/project/' + [v1, org, repo].map(encodeURIComponent).join('/') + '/' + job_number }));
    const steps = Array.isArray(job.steps) ? job.steps.map(obj) : [];

    interface Action { step: string; index: number; status: string; url: string }
    const actions: Action[] = [];
    for (const step of steps) {
      for (const raw of Array.isArray(step.actions) ? step.actions : []) {
        const a = obj(raw);
        if (typeof a.output_url !== 'string' || a.has_output === false) continue;
        actions.push({ step: str(step.name, 200) ?? 'step', index: num(a.index) ?? 0, status: str(a.status, 40) ?? '', url: a.output_url });
      }
    }
    const parallel = new Set(actions.map((a) => a.index)).size > 1;

    // Newest steps first, until there are enough lines or the fetch budget is spent.
    const parts: string[] = [];
    let collected = 0;
    let used = 0;
    let i = actions.length - 1;
    for (; i >= 0 && used < MAX_STEP_OUTPUTS && collected < wanted; i--, used++) {
      const action = actions[i]!;
      const body = await api.stepOutput(action.url);
      let output = '';
      try {
        const messages = JSON.parse(body) as unknown;
        output = Array.isArray(messages)
          ? messages.map((m) => (typeof obj(m).message === 'string' ? obj(m).message as string : '')).join('')
          : '';
      } catch {
        output = body;
      }
      if (output.endsWith(NL)) output = output.slice(0, -1);
      const header = '== ' + action.step + (action.status ? ' (' + action.status + ')' : '') + (parallel ? ' [container ' + action.index + ']' : '') + ' ==';
      const part = header + NL + output;
      parts.unshift(part);
      collected += part.split(NL).length;
    }
    return logResult('circleci job log', {
      project: project_slug,
      job: job_number,
      status: str(job.status, 40),
      steps_read: used + ' of ' + actions.length,
    }, tailLog(parts.join(NL), wanted, { complete: i < 0 }));
  });

  tool('circleci_rerun_failed', {
    title: 'Rerun a CircleCI workflow from failed',
    description: 'Rerun a workflow from its failed jobs (the same as "Rerun from failed" in the app).',
    schema: rerunSchema,
    invalid: 'Invalid request: workflow_id is a UUID.',
  }, async ({ workflow_id }) => {
    const res = obj(await api.json<unknown>({ method: 'POST', path: '/api/v2/workflow/' + workflow_id + '/rerun', json: { from_failed: true } }));
    return dataResult('circleci workflow rerun', { rerun_of: workflow_id, new_workflow_id: str(res.workflow_id, 40) });
  });
}

async function main(): Promise<void> {
  const api = createCircleciApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerCircleciTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + startupMessage(error, 'CircleCI') + NL);
    process.exit(1);
  });
}
