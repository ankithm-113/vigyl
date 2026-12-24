#!/usr/bin/env node
/**
 * GitLab MCP server: projects, merge requests, pipelines and job logs, plus approved retries and MR notes.
 * Month 12 CI self-heal adds gitlab_get_job and gitlab_get_file (read) and gitlab_create_mr (write):
 * the fix goes on a NEW vigyl/ branch made from the failing commit, never onto an existing branch, and is never merged.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  bool, CiError, createHttpClient, lines, logResult, multiline, num, parseBaseUrl, positiveId, printable,
  REQUEST_TIMEOUT_MS, safeSegment, shortText, startupMessage, str, tailLog, toolDefiner,
  type HttpClient,
} from '../shared/ci-http';
import type { Risk } from '../shared/risk';
import { FIX_BRANCH_PREFIX, MAX_PR_FILE_BYTES, MAX_PR_FILES, MAX_READ_FILE_BYTES, isFullSha, isSafeRepoPath } from '../github/ci';
import { dataResult } from '../shared/untrusted';
import { isPreviewName, previewPrNumber } from '../shared/preview-names';

const SERVER_NAME = 'vigyl-gitlab';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  gitlab_list_projects: 'read',
  gitlab_list_mrs: 'read',
  gitlab_get_mr: 'read',
  gitlab_list_pipelines: 'read',
  gitlab_get_job_log: 'read',
  gitlab_retry_pipeline: 'write',
  gitlab_retry_job: 'write',
  gitlab_create_mr_note: 'write',
  gitlab_get_job: 'read',
  gitlab_get_file: 'read',
  gitlab_create_mr: 'write',
  // Part 2, feature 85: review apps (pr-*/preview-* environments).
  gitlab_list_environments: 'read',
  gitlab_stop_environment: 'destructive',
});

/**
 * GITLAB_URL defaults to https://gitlab.com; a self-hosted instance may live
 * under a path (https://example.com/gitlab). The token goes in PRIVATE-TOKEN.
 */
export function createGitlabApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): HttpClient {
  const base = parseBaseUrl(env.GITLAB_URL, 'GITLAB_URL', 'https://gitlab.com') + '/api/v4';
  const token = env.GITLAB_TOKEN?.trim() ?? '';
  return createHttpClient({
    service: 'GitLab',
    base,
    credentials: [['GITLAB_TOKEN', token]],
    authHeaders: () => ({ 'PRIVATE-TOKEN': token }),
    authHint: 'Check GITLAB_TOKEN.',
    fetcher,
    timeoutMs,
  });
}

/** "group/sub/project": 1-20 safe segments. Sent as one encoded segment, as the API wants. */
export function isProjectPath(value: string): boolean {
  if (value.length > 255) return false;
  const parts = value.split('/');
  return parts.length >= 1 && parts.length <= 20 && parts.every((part) => safeSegment(part));
}

const project = z.union([positiveId, z.string().min(1).max(255).refine(isProjectPath)]);

function projectPath(value: number | string): string {
  return '/projects/' + encodeURIComponent(String(value));
}

/** A branch or tag name: printable, no spaces and none of git's forbidden forms. */
function isRefName(value: string): boolean {
  if (!printable(value) || value.includes(' ') || value.includes('..') || value.startsWith('-')) return false;
  for (const char of value) if ('~^:?*['.includes(char) || char.charCodeAt(0) === 92) return false;
  return true;
}

const PIPELINE_STATUSES = ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'success',
  'failed', 'canceled', 'skipped', 'manual', 'scheduled'] as const;

const listProjects = z.object({
  search: shortText(100).optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
const listMrs = z.object({
  project,
  state: z.enum(['opened', 'closed', 'merged', 'all']).default('opened'),
  limit: z.number().int().min(1).max(100).default(20),
});
const getMr = z.object({ project, mr_iid: positiveId });
const listPipelines = z.object({
  project,
  ref: z.string().min(1).max(255).refine(isRefName).optional(),
  status: z.enum(PIPELINE_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  pipeline_id: positiveId.optional(),
});
const jobLog = z.object({ project, job_id: positiveId, lines });
const retryPipeline = z.object({ project, pipeline_id: positiveId });
const retryJob = z.object({ project, job_id: positiveId });
const mrNote = z.object({ project, mr_iid: positiveId, body: z.string().min(1).max(10_000).refine(multiline) });
const getJob = z.object({ project, job_id: positiveId });
const refName = z.string().min(1).max(255).refine(isRefName);
const getFile = z.object({ project, path: z.string().refine(isSafeRepoPath), ref: refName });
const createMr = z.object({
  project,
  source_branch: refName.refine((value) => value.startsWith(FIX_BRANCH_PREFIX) && value.length > FIX_BRANCH_PREFIX.length),
  target_branch: refName,
  start_sha: z.string().refine(isFullSha),
  title: shortText(255),
  description: z.string().max(60_000).refine(multiline).optional(),
  commit_message: z.string().min(1).max(10_000).refine(multiline).optional(),
  files: z.array(z.object({
    path: z.string().refine(isSafeRepoPath),
    content: z.string().refine((value) => Buffer.byteLength(value, 'utf8') <= MAX_PR_FILE_BYTES),
  })).min(1).max(MAX_PR_FILES),
}).refine((value) => value.source_branch !== value.target_branch);

const PROJECT_HELP = 'project is a numeric id or a path like group/project';
const listEnvironments = z.object({ project, limit: z.number().int().min(1).max(100).default(50) });
const stopEnvironment = z.object({ project, environment_id: positiveId });

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value as Obj : {});
const user = (value: unknown): string | undefined => str(obj(value).username, 100);

function pipelineSummary(p: Obj) {
  return {
    id: num(p.id),
    iid: num(p.iid),
    status: str(p.status, 40),
    ref: str(p.ref, 255),
    sha: str(p.sha, 12),
    source: str(p.source, 40),
    created_at: str(p.created_at, 40),
    updated_at: str(p.updated_at, 40),
    web_url: str(p.web_url, 500),
  };
}

export function registerGitlabTools(server: McpServer, api: HttpClient): void {
  const tool = toolDefiner(server, 'GitLab', TOOL_RISKS);

  tool('gitlab_list_projects', {
    title: 'List GitLab projects',
    description: 'List projects the token is a member of, most recently active first, optionally by search text (default 20, max 100).',
    schema: listProjects,
    invalid: 'Invalid filter: search is 1-100 printable characters, limit 1-100.',
  }, async ({ search, limit }) => {
    const list = await api.json<unknown>({ method: 'GET', path: '/projects', query: {
      membership: true, simple: true, order_by: 'last_activity_at', sort: 'desc', per_page: limit, search,
    } });
    return dataResult('gitlab projects', (Array.isArray(list) ? list : []).slice(0, limit).map((raw) => {
      const p = obj(raw);
      return {
        id: num(p.id),
        path: str(p.path_with_namespace, 255),
        default_branch: str(p.default_branch, 255),
        visibility: str(p.visibility, 20),
        last_activity_at: str(p.last_activity_at, 40),
        web_url: str(p.web_url, 500),
      };
    }));
  });

  tool('gitlab_list_mrs', {
    title: 'List GitLab merge requests',
    description: 'List merge requests of a project by state (opened by default), most recently updated first (default 20, max 100).',
    schema: listMrs,
    invalid: 'Invalid filter: ' + PROJECT_HELP + '; state opened, closed, merged or all; limit 1-100.',
  }, async ({ project: p, state, limit }) => {
    const list = await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/merge_requests', query: {
      state, order_by: 'updated_at', sort: 'desc', per_page: limit,
    } });
    return dataResult('gitlab merge requests', (Array.isArray(list) ? list : []).slice(0, limit).map((raw) => {
      const m = obj(raw);
      return {
        iid: num(m.iid),
        title: str(m.title, 300),
        state: str(m.state, 20),
        draft: bool(m.draft),
        author: user(m.author),
        source_branch: str(m.source_branch, 255),
        target_branch: str(m.target_branch, 255),
        merge_status: str(m.detailed_merge_status, 40) ?? str(m.merge_status, 40),
        updated_at: str(m.updated_at, 40),
        web_url: str(m.web_url, 500),
      };
    }));
  });

  tool('gitlab_get_mr', {
    title: 'Get a GitLab merge request',
    description: 'One merge request: description (first 4000 characters), branches, merge status and its latest pipeline.',
    schema: getMr,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; mr_iid is a positive integer.',
  }, async ({ project: p, mr_iid }) => {
    const m = obj(await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/merge_requests/' + mr_iid }));
    const pipeline = obj(m.head_pipeline ?? m.pipeline);
    return dataResult('gitlab merge request', {
      iid: num(m.iid),
      title: str(m.title, 300),
      description: str(m.description, 4000),
      state: str(m.state, 20),
      draft: bool(m.draft),
      author: user(m.author),
      source_branch: str(m.source_branch, 255),
      target_branch: str(m.target_branch, 255),
      sha: str(m.sha, 40),
      merge_status: str(m.detailed_merge_status, 40) ?? str(m.merge_status, 40),
      has_conflicts: bool(m.has_conflicts),
      labels: Array.isArray(m.labels) ? m.labels.map((l) => str(l, 100)).filter(Boolean).slice(0, 20) : [],
      changes_count: str(m.changes_count, 20),
      created_at: str(m.created_at, 40),
      updated_at: str(m.updated_at, 40),
      web_url: str(m.web_url, 500),
      pipeline: Object.keys(pipeline).length > 0 ? pipelineSummary(pipeline) : undefined,
    });
  });

  tool('gitlab_list_pipelines', {
    title: 'List GitLab pipelines',
    description: 'List pipelines of a project, newest first, optionally by ref or status (default 20, max 100). ' +
      'With pipeline_id, returns that pipeline and its jobs instead (job ids feed gitlab_get_job_log).',
    schema: listPipelines,
    invalid: 'Invalid filter: ' + PROJECT_HELP + '; ref is a branch or tag; status a GitLab pipeline status; limit 1-100.',
  }, async ({ project: p, ref, status, limit, pipeline_id }) => {
    if (pipeline_id !== undefined) {
      const pipeline = obj(await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/pipelines/' + pipeline_id }));
      const jobs = await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/pipelines/' + pipeline_id + '/jobs', query: { per_page: 100 } });
      return dataResult('gitlab pipeline', {
        pipeline: pipelineSummary(pipeline),
        jobs: (Array.isArray(jobs) ? jobs : []).slice(0, 100).map((raw) => {
          const j = obj(raw);
          return {
            id: num(j.id),
            name: str(j.name, 255),
            stage: str(j.stage, 100),
            status: str(j.status, 40),
            failure_reason: str(j.failure_reason, 100),
            allow_failure: bool(j.allow_failure),
            duration: num(j.duration),
            web_url: str(j.web_url, 500),
          };
        }),
      });
    }
    const list = await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/pipelines', query: {
      ref, status, order_by: 'id', sort: 'desc', per_page: limit,
    } });
    return dataResult('gitlab pipelines', (Array.isArray(list) ? list : []).slice(0, limit).map((raw) => pipelineSummary(obj(raw))));
  });

  tool('gitlab_get_job_log', {
    title: 'Get a GitLab job log',
    description: 'The end of a job log: the last lines (default 300, max 2000), cleaned of terminal codes and capped at 20 kB.',
    schema: jobLog,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; job_id is a positive integer; lines 1-2000.',
  }, async ({ project: p, job_id, lines: wanted }) => {
    const reply = await api.request({ method: 'GET', path: projectPath(p) + '/jobs/' + job_id + '/trace', accept: 'text/plain', tail: true });
    return logResult('gitlab job log', { project: String(p), job: job_id }, tailLog(reply.text, wanted, { cutFront: reply.cut }));
  });

  tool('gitlab_retry_pipeline', {
    title: 'Retry a GitLab pipeline',
    description: 'Retry the failed and canceled jobs of a pipeline.',
    schema: retryPipeline,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; pipeline_id is a positive integer.',
  }, async ({ project: p, pipeline_id }) => {
    const res = obj(await api.json<unknown>({ method: 'POST', path: projectPath(p) + '/pipelines/' + pipeline_id + '/retry' }));
    return dataResult('gitlab pipeline retried', pipelineSummary(res));
  });

  tool('gitlab_retry_job', {
    title: 'Retry a GitLab job',
    description: 'Retry one job; GitLab creates a new job and returns its id.',
    schema: retryJob,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; job_id is a positive integer.',
  }, async ({ project: p, job_id }) => {
    const j = obj(await api.json<unknown>({ method: 'POST', path: projectPath(p) + '/jobs/' + job_id + '/retry' }));
    return dataResult('gitlab job retried', {
      retried_job: job_id,
      new_job: num(j.id),
      name: str(j.name, 255),
      status: str(j.status, 40),
      web_url: str(j.web_url, 500),
    });
  });

  tool('gitlab_create_mr_note', {
    title: 'Comment on a GitLab merge request',
    description: 'Add a comment (1-10000 characters, Markdown) to a merge request.',
    schema: mrNote,
    invalid: 'Invalid comment: ' + PROJECT_HELP + '; mr_iid is a positive integer; body 1-10000 characters without control codes.',
  }, async ({ project: p, mr_iid, body }) => {
    const n = obj(await api.json<unknown>({ method: 'POST', path: projectPath(p) + '/merge_requests/' + mr_iid + '/notes', json: { body } }));
    return dataResult('gitlab note created', { id: num(n.id), mr_iid, created_at: str(n.created_at, 40) });
  });

  tool('gitlab_get_job', {
    title: 'Get a GitLab job',
    description: 'One job: its name, status, failure reason, branch, commit and pipeline.',
    schema: getJob,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; job_id is a positive integer.',
  }, async ({ project: p, job_id }) => {
    const j = obj(await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/jobs/' + job_id }));
    const commit = obj(j.commit);
    const pipeline = obj(j.pipeline);
    const sha = str(commit.id, 40);
    return dataResult('gitlab job', {
      id: num(j.id),
      name: str(j.name, 255),
      stage: str(j.stage, 100),
      status: str(j.status, 40),
      failure_reason: str(j.failure_reason, 100),
      allow_failure: bool(j.allow_failure),
      ref: str(j.ref, 255),
      sha: sha !== undefined && isFullSha(sha) ? sha : undefined,
      pipeline_id: num(pipeline.id),
      web_url: str(j.web_url, 500),
    });
  });

  tool('gitlab_get_file', {
    title: 'Read a GitLab file at a commit',
    description: 'One file of a project at a branch, tag or commit, up to ' + MAX_READ_FILE_BYTES / 1024 + ' kB.',
    schema: getFile,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; path is inside the repository (not .git or .github); ref is a branch, tag or SHA.',
  }, async ({ project: p, path, ref }) => {
    const f = obj(await api.json<unknown>({
      method: 'GET', path: projectPath(p) + '/repository/files/' + encodeURIComponent(path), query: { ref },
    }));
    const size = num(f.size);
    if (size !== undefined && size > MAX_READ_FILE_BYTES) {
      throw new CiError(path + ' is ' + size + ' bytes; the limit is ' + MAX_READ_FILE_BYTES + '.');
    }
    if (f.encoding !== 'base64' || typeof f.content !== 'string') throw new CiError('GitLab did not return the file content.');
    const content = Buffer.from(f.content, 'base64').toString('utf8');
    return dataResult('gitlab file', { project: String(p), path, ref, size: Buffer.byteLength(content, 'utf8'), content });
  });

  tool('gitlab_create_mr', {
    title: 'Open a fix merge request',
    description: 'Commit whole-file replacements on a NEW branch under vigyl/, made from start_sha, and open a merge request ' +
      'into target_branch. Refuses a branch that already exists; never merges.',
    schema: createMr,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; source_branch is a new branch under vigyl/ other than target_branch; ' +
      'start_sha is a full SHA; 1-' + MAX_PR_FILES + ' files with paths inside the repository.',
  }, async ({ project: p, source_branch, target_branch, start_sha, title, description, commit_message, files }) => {
    // An existing branch is never written to: GitLab would commit on top of it.
    let exists = true;
    try {
      await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/repository/branches/' + encodeURIComponent(source_branch) });
    } catch (error) {
      if (error instanceof CiError && error.status === 404) exists = false;
      else throw error;
    }
    if (exists) throw new CiError('The branch ' + source_branch + ' already exists; Vigyl only creates new branches.');
    const commit = obj(await api.json<unknown>({ method: 'POST', path: projectPath(p) + '/repository/commits', json: {
      branch: source_branch,
      start_sha,
      commit_message: commit_message ?? title,
      actions: files.map((file) => ({ action: 'update', file_path: file.path, content: file.content })),
    } }));
    const mr = obj(await api.json<unknown>({ method: 'POST', path: projectPath(p) + '/merge_requests', json: {
      source_branch,
      target_branch,
      title,
      ...(description === undefined ? {} : { description }),
      remove_source_branch: true,
    } }));
    return dataResult('gitlab merge request opened', {
      iid: num(mr.iid),
      url: str(mr.web_url, 500),
      source_branch,
      target_branch,
      commit: str(commit.id, 40),
      files: files.map((file) => file.path),
    });
  });

  tool('gitlab_list_environments', {
    title: 'List GitLab environments',
    description: 'List the environments of a project (default 50, max 100); pr-* and preview-* ones are marked as previews.',
    schema: listEnvironments,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; limit 1-100.',
  }, async ({ project: p, limit }) => {
    const rows = await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/environments', query: { per_page: limit } });
    return dataResult('gitlab environments', (Array.isArray(rows) ? rows : []).slice(0, limit).map((row) => {
      const e = obj(row);
      const name = str(e.name, 200) ?? '?';
      const pr = previewPrNumber(name);
      return {
        id: num(e.id), name, state: str(e.state, 40), preview: isPreviewName(name),
        ...(pr === undefined ? {} : { pr }),
        url: str(e.external_url, 500), created_at: str(e.created_at, 40), updated_at: str(e.updated_at, 40),
      };
    }));
  });

  tool('gitlab_stop_environment', {
    title: 'Stop a GitLab preview environment',
    description: 'Stop one preview environment (named pr-* or preview-*): GitLab runs its on_stop job, which tears the review app down. Refuses any other name. Destructive.',
    schema: stopEnvironment,
    invalid: 'Invalid request: ' + PROJECT_HELP + '; environment_id is the numeric environment id.',
  }, async ({ project: p, environment_id }) => {
    const e = obj(await api.json<unknown>({ method: 'GET', path: projectPath(p) + '/environments/' + environment_id }));
    const name = str(e.name, 200);
    if (!isPreviewName(name)) throw new CiError('Only a preview environment (pr-* or preview-*) can be stopped with this tool.');
    await api.json<unknown>({ method: 'POST', path: projectPath(p) + '/environments/' + environment_id + '/stop' });
    return dataResult('gitlab environment stopped', { id: environment_id, name, stopped: true });
  });
}

async function main(): Promise<void> {
  const api = createGitlabApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerGitlabTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + startupMessage(error, 'GitLab') + NL);
    process.exit(1);
  });
}
