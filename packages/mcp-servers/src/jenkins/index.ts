#!/usr/bin/env node
/** Jenkins MCP server: jobs, build status, build logs and nodes, plus an approved build trigger. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  bool, CiError, createHttpClient, lines, logResult, num, parseBaseUrl, positiveId, printable,
  REQUEST_TIMEOUT_MS, startupMessage, str, tailLog, toolDefiner, type HttpClient,
} from '../shared/ci-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-jenkins';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  jenkins_list_jobs: 'read',
  jenkins_job_status: 'read',
  jenkins_build_log: 'read',
  jenkins_nodes: 'read',
  jenkins_trigger_build: 'write',
});

/** JENKINS_URL (required; may include a path such as /jenkins), JENKINS_USER + JENKINS_API_TOKEN as basic auth. */
export function createJenkinsApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): HttpClient {
  const base = parseBaseUrl(env.JENKINS_URL, 'JENKINS_URL');
  const user = env.JENKINS_USER?.trim() ?? '';
  const token = env.JENKINS_API_TOKEN?.trim() ?? '';
  return createHttpClient({
    service: 'Jenkins',
    base,
    credentials: [['JENKINS_USER', user], ['JENKINS_API_TOKEN', token]],
    authHeaders: () => ({ Authorization: 'Basic ' + Buffer.from(user + ':' + token, 'utf8').toString('base64') }),
    authHint: 'Check JENKINS_USER and JENKINS_API_TOKEN.',
    fetcher,
    timeoutMs,
  });
}

const JOB_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _.-+@(),';

/**
 * "folder/job" becomes /job/folder/job/job. Each segment is letters, digits and
 * a few punctuation marks, never "." or "..", never padded with spaces, so a
 * name cannot climb out of /job/ or reach another endpoint (%, ?, #, ; and
 * backslash are all refused before encoding).
 */
export function jobPath(name: string): string | undefined {
  if (name.length < 1 || name.length > 400) return undefined;
  const parts = name.split('/');
  if (parts.length > 10) return undefined;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.trim() !== part) return undefined;
    for (const char of part) if (!JOB_CHARS.includes(char)) return undefined;
  }
  return parts.map((part) => '/job/' + encodeURIComponent(part)).join('');
}

const job = z.string().min(1).max(400).refine((value) => jobPath(value) !== undefined);
const BUILD_ALIASES = ['lastBuild', 'lastFailedBuild', 'lastSuccessfulBuild', 'lastCompletedBuild'] as const;
const build = z.union([positiveId, z.enum(BUILD_ALIASES)]);

function isParamName(value: string): boolean {
  if (value.length < 1 || value.length > 100) return false;
  for (const char of value) if (!JOB_CHARS.includes(char) || char === ' ' || char === '(' || char === ')' || char === ',') return false;
  return true;
}

const listJobs = z.object({ folder: job.optional(), limit: z.number().int().min(1).max(200).default(50) });
const jobStatus = z.object({ job, build: build.optional() });
const buildLog = z.object({ job, build: build.default('lastBuild'), lines });
const triggerBuild = z.object({
  job,
  parameters: z.record(z.string().refine(isParamName), z.string().max(2000).refine(printable))
    .refine((p) => Object.keys(p).length <= 50).optional(),
});

const JOB_HELP = 'job is a name like folder/my-job (letters, digits, space and _ . - + @ ( ) , only)';

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value as Obj : {});

/** Jenkins reports state as a ball colour; _anime means a build is running. */
function colourStatus(colour: unknown): { status?: string; running?: boolean } {
  const value = str(colour, 40);
  if (!value) return {};
  const running = value.endsWith('_anime');
  const base = running ? value.slice(0, -'_anime'.length) : value;
  const names: Record<string, string> = {
    blue: 'success', red: 'failed', yellow: 'unstable', grey: 'not built', disabled: 'disabled',
    aborted: 'aborted', notbuilt: 'not built',
  };
  return { status: names[base] ?? base, running };
}

function kind(value: unknown): string | undefined {
  const name = str(value, 200);
  return name ? name.slice(name.lastIndexOf('.') + 1) : undefined;
}

function buildSummary(b: Obj) {
  if (Object.keys(b).length === 0) return undefined;
  return {
    number: num(b.number),
    result: str(b.result, 40),
    building: bool(b.building),
    started: typeof b.timestamp === 'number' ? new Date(b.timestamp).toISOString() : undefined,
    duration_ms: num(b.duration),
  };
}

/** The CSRF crumb, if this Jenkins issues one, plus the session cookie it is tied to. */
async function crumbHeaders(api: HttpClient): Promise<Record<string, string>> {
  let reply;
  try {
    reply = await api.request({ method: 'GET', path: '/crumbIssuer/api/json' });
  } catch (error) {
    // No crumb issuer: CSRF protection is off (or the plugin is absent).
    if (error instanceof CiError && error.status === 404) return {};
    throw error;
  }
  let parsed: Obj;
  try {
    parsed = obj(JSON.parse(reply.text));
  } catch {
    throw new CiError('Jenkins returned a crumb that is not JSON.');
  }
  const field = typeof parsed.crumbRequestField === 'string' ? parsed.crumbRequestField : '';
  const crumb = typeof parsed.crumb === 'string' ? parsed.crumb : '';
  const fieldOk = field.length >= 1 && field.length <= 100 && [...field].every((c) => JOB_CHARS.includes(c) && c !== ' ' && c !== '.');
  if (!fieldOk || !crumb || crumb.length > 200 || !printable(crumb)) throw new CiError('Jenkins returned a crumb Vigyl cannot use.');
  const headers: Record<string, string> = { [field]: crumb };
  // Newer Jenkins ties a crumb to the web session that asked for it.
  const cookies = (reply.headers.getSetCookie?.() ?? [])
    .map((cookie) => cookie.split(';')[0]!.trim())
    .filter((pair) => pair.startsWith('JSESSIONID') && pair.length < 300 && printable(pair));
  if (cookies.length > 0) headers.Cookie = cookies.join('; ');
  return headers;
}

export function registerJenkinsTools(server: McpServer, api: HttpClient): void {
  const tool = toolDefiner(server, 'Jenkins', TOOL_RISKS);

  tool('jenkins_list_jobs', {
    title: 'List Jenkins jobs',
    description: 'List the jobs at the top level or in a folder, with their state and last build (default 50, max 200).',
    schema: listJobs,
    invalid: 'Invalid filter: folder is a job path (' + JOB_HELP + '); limit 1-200.',
  }, async ({ folder, limit }) => {
    const res = obj(await api.json<unknown>({ method: 'GET', path: (folder ? jobPath(folder)! : '') + '/api/json', query: {
      tree: 'jobs[name,color,_class,lastBuild[number,result,building,timestamp,duration]]',
    } }));
    const jobs = Array.isArray(res.jobs) ? res.jobs : [];
    return dataResult('jenkins jobs', {
      count: jobs.length,
      jobs: jobs.slice(0, limit).map((raw) => {
        const j = obj(raw);
        const name = str(j.name, 200);
        return {
          name,
          path: folder && name ? folder + '/' + name : name,
          kind: kind(j._class),
          ...colourStatus(j.color),
          last_build: buildSummary(obj(j.lastBuild)),
        };
      }),
    });
  });

  tool('jenkins_job_status', {
    title: 'Jenkins job status',
    description: 'The state, health and last builds of a job; with build (a number or lastBuild, lastFailedBuild, ' +
      'lastSuccessfulBuild, lastCompletedBuild), also the result, causes and parameters of that build.',
    schema: jobStatus,
    invalid: 'Invalid request: ' + JOB_HELP + '; build is a positive number or a build alias.',
  }, async ({ job: name, build: which }) => {
    const path = jobPath(name)!;
    const j = obj(await api.json<unknown>({ method: 'GET', path: path + '/api/json', query: {
      tree: 'name,fullName,color,buildable,inQueue,healthReport[score,description],' +
        'lastBuild[number,result,building,timestamp,duration],lastSuccessfulBuild[number],lastFailedBuild[number]',
    } }));
    let detail: Obj | undefined;
    if (which !== undefined) {
      const b = obj(await api.json<unknown>({ method: 'GET', path: path + '/' + String(which) + '/api/json', query: {
        tree: 'number,result,building,timestamp,duration,estimatedDuration,displayName,' +
          'actions[causes[shortDescription],parameters[_class,name,value]]',
      } }));
      const actions = Array.isArray(b.actions) ? b.actions.map(obj) : [];
      const causes = actions.flatMap((a) => Array.isArray(a.causes) ? a.causes.map((c) => str(obj(c).shortDescription, 200)) : []);
      const parameters = actions.flatMap((a) => Array.isArray(a.parameters) ? a.parameters.map(obj) : [])
        // Password parameters never leave Jenkins through Vigyl, even masked.
        .filter((p) => !String(p._class ?? '').includes('Password'))
        .slice(0, 50)
        .map((p) => ({ name: str(p.name, 100), value: typeof p.value === 'string' ? str(p.value, 200) : p.value === undefined ? undefined : String(p.value).slice(0, 200) }));
      detail = {
        ...buildSummary(b),
        display_name: str(b.displayName, 200),
        estimated_duration_ms: num(b.estimatedDuration),
        causes: causes.filter(Boolean).slice(0, 10),
        parameters,
      };
    }
    const health = Array.isArray(j.healthReport) ? obj(j.healthReport[0]) : {};
    return dataResult('jenkins job status', {
      name: str(j.fullName, 400) ?? str(j.name, 200),
      ...colourStatus(j.color),
      buildable: bool(j.buildable),
      in_queue: bool(j.inQueue),
      health: str(health.description, 300),
      health_score: num(health.score),
      last_build: buildSummary(obj(j.lastBuild)),
      last_successful_build: num(obj(j.lastSuccessfulBuild).number),
      last_failed_build: num(obj(j.lastFailedBuild).number),
      ...(detail ? { build: detail } : {}),
    });
  });

  tool('jenkins_build_log', {
    title: 'Get a Jenkins build log',
    description: 'The end of the console log of a build: the last lines (default 300, max 2000), capped at 20 kB. ' +
      'build is a number or lastBuild (default), lastFailedBuild, lastSuccessfulBuild, lastCompletedBuild.',
    schema: buildLog,
    invalid: 'Invalid request: ' + JOB_HELP + '; build is a positive number or a build alias; lines 1-2000.',
  }, async ({ job: name, build: which, lines: wanted }) => {
    const reply = await api.request({
      method: 'GET',
      path: jobPath(name)! + '/' + String(which) + '/logText/progressiveText',
      query: { start: 0 },
      accept: 'text/plain',
      tail: true,
    });
    const running = reply.headers.get('x-more-data') === 'true';
    return logResult('jenkins build log', { job: name, build: String(which), running }, tailLog(reply.text, wanted, { cutFront: reply.cut }));
  });

  tool('jenkins_nodes', {
    title: 'Jenkins nodes',
    description: 'The controller and agents: online or offline (with the reason), executors and whether they are idle.',
    schema: z.object({}),
    invalid: 'jenkins_nodes takes no input.',
  }, async () => {
    const res = obj(await api.json<unknown>({ method: 'GET', path: '/computer/api/json', query: {
      tree: 'busyExecutors,totalExecutors,computer[displayName,offline,temporarilyOffline,offlineCauseReason,numExecutors,idle]',
    } }));
    const nodes = Array.isArray(res.computer) ? res.computer : [];
    return dataResult('jenkins nodes', {
      busy_executors: num(res.busyExecutors),
      total_executors: num(res.totalExecutors),
      nodes: nodes.slice(0, 200).map((raw) => {
        const n = obj(raw);
        return {
          name: str(n.displayName, 200),
          offline: bool(n.offline),
          temporarily_offline: bool(n.temporarilyOffline),
          offline_reason: str(n.offlineCauseReason, 300) || undefined,
          executors: num(n.numExecutors),
          idle: bool(n.idle),
        };
      }),
    });
  });

  tool('jenkins_trigger_build', {
    title: 'Trigger a Jenkins build',
    description: 'Queue a build of a job, with string parameters for a parameterized job (at most 50).',
    schema: triggerBuild,
    invalid: 'Invalid build: ' + JOB_HELP + '; parameter names are letters, digits and _ . - + @, values up to 2000 printable characters, at most 50.',
  }, async ({ job: name, parameters }) => {
    const path = jobPath(name)!;
    const withParameters = parameters !== undefined && Object.keys(parameters).length > 0;
    const headers = await crumbHeaders(api);
    const reply = await api.request({
      method: 'POST',
      path: path + (withParameters ? '/buildWithParameters' : '/build'),
      form: withParameters ? parameters : {},
      headers,
    });
    // 201 with Location: <base>/queue/item/<id>/ (read, never followed).
    const location = reply.headers.get('location');
    const queuePath = location ? api.inside(location) : undefined;
    let queueId: number | undefined;
    if (queuePath?.startsWith('/queue/item/')) {
      const id = queuePath.slice('/queue/item/'.length).split('/')[0]!;
      if (id && [...id].every((c) => c >= '0' && c <= '9')) queueId = Number(id);
    }
    return dataResult('jenkins build queued', {
      job: name,
      queued: true,
      queue_id: queueId,
      parameters: withParameters ? Object.keys(parameters!) : [],
    });
  });
}

async function main(): Promise<void> {
  const api = createJenkinsApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerJenkinsTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + startupMessage(error, 'Jenkins') + NL);
    process.exit(1);
  });
}
