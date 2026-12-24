/**
 * The GitHub tools CI self-heal needs (Month 12): read a failing job's log and
 * a file at a commit, re-run failed jobs, and open a fix pull request.
 *
 * The two that act are tagged `write`, so the daemon asks a person first; the
 * daemon also lists them in ALWAYS_APPROVE. Both still need
 * GITHUB_ALLOW_WRITES, like the other writers in this server.
 *
 * create_pull_request never touches an existing branch: it makes a new commit
 * on top of the given commit and creates a NEW branch for it. GitHub refuses
 * to create a ref that already exists, so nothing is ever overwritten or
 * force-pushed; the head branch must start with "vigyl/", must not be the
 * base, and must not be the repository's default branch. Nothing here merges.
 */
import { z } from 'zod';

import { DEFAULT_LOG_LINES, MAX_LOG_LINES, logResult, tailLog } from '../shared/ci-http';
import { dataResult, errorResult } from '../shared/untrusted';
import { isValidRef, type RepoTarget } from './repo';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

/** The Octokit calls used here. Optional, so a test fake may leave out what it does not use. */
export interface GitHubCiApi {
  actions: {
    getWorkflowRun?(params: Record<string, unknown>): Promise<{ data: WorkflowRun }>;
    listWorkflowRunsForRepo?(params: Record<string, unknown>): Promise<{ data: { workflow_runs: WorkflowRun[] } }>;
    listJobsForWorkflowRun?(params: Record<string, unknown>): Promise<{ data: { jobs: WorkflowJob[] } }>;
    getJobForWorkflowRun?(params: Record<string, unknown>): Promise<{ data: WorkflowJob }>;
    downloadJobLogsForWorkflowRun?(params: Record<string, unknown>): Promise<{ data: unknown }>;
    reRunWorkflowFailedJobs?(params: Record<string, unknown>): Promise<unknown>;
  };
  repos: {
    get?(params: Record<string, unknown>): Promise<{ data: { default_branch?: string } }>;
    getContent?(params: Record<string, unknown>): Promise<{ data: unknown }>;
  };
  git?: {
    getCommit(params: Record<string, unknown>): Promise<{ data: { sha: string; tree: { sha: string } } }>;
    createTree(params: Record<string, unknown>): Promise<{ data: { sha: string } }>;
    createCommit(params: Record<string, unknown>): Promise<{ data: { sha: string } }>;
    createRef(params: Record<string, unknown>): Promise<unknown>;
  };
  pulls: {
    create?(params: Record<string, unknown>): Promise<{ data: { number: number; html_url: string } }>;
  };
}

export interface WorkflowRun {
  id: number;
  name?: string | null;
  head_sha?: string;
  head_branch?: string | null;
  status?: string | null;
  conclusion?: string | null;
  html_url?: string;
}

export interface WorkflowJob {
  id: number;
  run_id: number;
  name?: string;
  head_sha?: string;
  head_branch?: string | null;
  status?: string | null;
  conclusion?: string | null;
  html_url?: string | null;
}

/** A fix branch must live under this prefix. */
export const FIX_BRANCH_PREFIX = 'vigyl/';
export const MAX_PR_FILES = 10;
/** Per file; a model-written replacement bigger than this is not a minimal fix. */
export const MAX_PR_FILE_BYTES = 256 * 1024;
/** get_file_content refuses bigger files: the result is capped at 24 kB anyway. */
export const MAX_READ_FILE_BYTES = 200 * 1024;

const SHA_PATTERN = new RegExp('^[0-9a-f]{40}$');
/** GitHub prefixes each log line with an ISO timestamp; it only gets in the classifier's way. */
const TIMESTAMP_PREFIX = new RegExp('^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z ', 'gm');
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

export function isFullSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

/**
 * A repository-relative file path that is safe to read or write: no absolute
 * path, no "..", nothing inside .git, and nothing under .github (a workflow
 * change would run with the repository's secrets).
 */
export function isSafeRepoPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 400) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127 || code === 92) return false;
  }
  const parts = value.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return false;
  }
  const first = parts[0]!.toLowerCase();
  if (first === '.git' || first === '.github') return false;
  if (parts.some((part) => part.toLowerCase() === '.git')) return false;
  return true;
}

/** A head branch Vigyl may create: under vigyl/, a valid ref, not the base. */
export function isFixBranch(head: string, base: string): boolean {
  return head.startsWith(FIX_BRANCH_PREFIX) && head.length > FIX_BRANCH_PREFIX.length && isValidRef(head) && head !== base;
}

function decodeLog(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return '';
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

export interface CiToolDeps {
  register: RegisterTool;
  api: GitHubCiApi;
  target: (args: { owner?: string; repo?: string }) => RepoTarget;
  writesAllowed: () => boolean;
  writesDisabled: string;
  describeError: (error: unknown, subject: string) => string;
  repoShape: Record<string, unknown>;
}

const MISSING = 'This GitHub client does not support that call.';

export function registerGitHubCiTools(deps: CiToolDeps): void {
  const { register, api, target, repoShape } = deps;

  register(
    'get_job_log',
    {
      title: 'Get a GitHub Actions job log',
      description:
        'The end of a failed job log: give job_id, or run_id / check_suite_id to take that run’s first failed job. ' +
        'Default ' + DEFAULT_LOG_LINES + ' lines, max ' + MAX_LOG_LINES + '. Also says the commit and branch.',
      inputSchema: {
        ...repoShape,
        job_id: z.number().int().optional().describe('A job id.'),
        run_id: z.number().int().optional().describe('A workflow run id.'),
        check_suite_id: z.number().int().optional().describe('A check suite id (from a check_suite webhook).'),
        lines: z.number().int().optional().describe('Lines from the end, 1-' + MAX_LOG_LINES + '.'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { owner?: string; repo?: string; job_id?: unknown; run_id?: unknown; check_suite_id?: unknown; lines?: unknown };
      let where: RepoTarget;
      try {
        where = target(args);
      } catch (error) {
        return errorResult((error as Error).message);
      }
      const jobId = positive(args.job_id);
      const runIdArg = positive(args.run_id);
      const suiteId = positive(args.check_suite_id);
      const given = [args.job_id, args.run_id, args.check_suite_id].filter((value) => value !== undefined).length;
      if (given !== 1 || (jobId ?? runIdArg ?? suiteId) === undefined) {
        return errorResult('Give exactly one of job_id, run_id or check_suite_id, as a positive integer.');
      }
      const wanted = args.lines === undefined ? DEFAULT_LOG_LINES : positive(args.lines);
      if (wanted === undefined || wanted > MAX_LOG_LINES) return errorResult('lines is 1 to ' + MAX_LOG_LINES + '.');
      const actions = api.actions;
      const repository = where.owner + '/' + where.repo;
      try {
        let job: WorkflowJob | undefined;
        let runId = runIdArg;
        if (suiteId !== undefined) {
          if (!actions.listWorkflowRunsForRepo) return errorResult(MISSING);
          const { data } = await actions.listWorkflowRunsForRepo({ ...where, check_suite_id: suiteId, per_page: 10 });
          const runs = data.workflow_runs ?? [];
          const run = runs.find((candidate) => FAILED.has(String(candidate.conclusion))) ?? runs[0];
          if (run === undefined) return errorResult('No workflow run belongs to check suite ' + suiteId + '.');
          runId = run.id;
        }
        if (jobId !== undefined) {
          if (!actions.getJobForWorkflowRun) return errorResult(MISSING);
          job = (await actions.getJobForWorkflowRun({ ...where, job_id: jobId })).data;
        } else {
          if (!actions.listJobsForWorkflowRun) return errorResult(MISSING);
          const { data } = await actions.listJobsForWorkflowRun({ ...where, run_id: runId, filter: 'latest', per_page: 100 });
          job = (data.jobs ?? []).find((candidate) => FAILED.has(String(candidate.conclusion)));
          if (job === undefined) {
            return dataResult('github ' + repository + ' run ' + runId, {
              repository,
              run_id: runId,
              failed_job: null,
              note: 'No job in this run failed (or it is still running).',
            });
          }
        }
        if (!actions.downloadJobLogsForWorkflowRun) return errorResult(MISSING);
        const log = await actions.downloadJobLogsForWorkflowRun({ ...where, job_id: job.id });
        const text = decodeLog(log.data).replace(TIMESTAMP_PREFIX, '');
        return logResult('github job log', {
          repository,
          run_id: job.run_id,
          job_id: job.id,
          job_name: job.name,
          head_sha: isFullSha(job.head_sha) ? job.head_sha : undefined,
          head_branch: typeof job.head_branch === 'string' && isValidRef(job.head_branch) ? job.head_branch : undefined,
          conclusion: job.conclusion ?? undefined,
        }, tailLog(text, wanted));
      } catch (error) {
        return errorResult(deps.describeError(error, repository));
      }
    },
  );

  register(
    'get_file_content',
    {
      title: 'Read a file at a commit',
      description: 'One file of a repository at a branch, tag or commit, up to ' + MAX_READ_FILE_BYTES / 1024 + ' kB.',
      inputSchema: {
        ...repoShape,
        path: z.string().describe('Path inside the repository, e.g. src/index.ts.'),
        ref: z.string().optional().describe('Branch, tag or full commit SHA. Default main.'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { owner?: string; repo?: string; path?: unknown; ref?: unknown };
      let where: RepoTarget;
      try {
        where = target(args);
      } catch (error) {
        return errorResult((error as Error).message);
      }
      if (!isSafeRepoPath(args.path)) return errorResult('That is not a file path inside the repository.');
      const ref = typeof args.ref === 'string' && args.ref.trim() !== '' ? args.ref.trim() : 'main';
      if (!isValidRef(ref)) return errorResult('"' + ref + '" is not a valid git ref.');
      if (!api.repos.getContent) return errorResult(MISSING);
      const repository = where.owner + '/' + where.repo;
      try {
        const { data } = await api.repos.getContent({ ...where, path: args.path, ref });
        const file = data as { type?: string; encoding?: string; content?: string; size?: number };
        if (Array.isArray(data) || file.type !== 'file') return errorResult(args.path + ' is not a file.');
        if (typeof file.size === 'number' && file.size > MAX_READ_FILE_BYTES) {
          return errorResult(args.path + ' is ' + file.size + ' bytes; the limit is ' + MAX_READ_FILE_BYTES + '.');
        }
        if (file.encoding !== 'base64' || typeof file.content !== 'string') return errorResult('GitHub did not return the file content.');
        const content = Buffer.from(file.content, 'base64').toString('utf8');
        return dataResult('github ' + repository + ' file ' + args.path + ' at ' + ref, {
          repository,
          path: args.path,
          ref,
          size: Buffer.byteLength(content, 'utf8'),
          content,
        });
      } catch (error) {
        return errorResult(deps.describeError(error, repository + ':' + args.path));
      }
    },
  );

  register(
    'rerun_failed_jobs',
    {
      title: 'Re-run the failed jobs of a workflow run',
      description: 'Re-run only the failed jobs of one run (for a flaky failure). Requires GITHUB_ALLOW_WRITES.',
      inputSchema: {
        ...repoShape,
        run_id: z.number().int().describe('The workflow run id.'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { owner?: string; repo?: string; run_id?: unknown };
      if (!deps.writesAllowed()) return errorResult(deps.writesDisabled);
      let where: RepoTarget;
      try {
        where = target(args);
      } catch (error) {
        return errorResult((error as Error).message);
      }
      const runId = positive(args.run_id);
      if (runId === undefined) return errorResult('run_id is a positive integer.');
      if (!api.actions.reRunWorkflowFailedJobs) return errorResult(MISSING);
      const repository = where.owner + '/' + where.repo;
      try {
        await api.actions.reRunWorkflowFailedJobs({ ...where, run_id: runId });
        return dataResult('github ' + repository + ' failed jobs re-run', { repository, run_id: runId, rerun: true });
      } catch (error) {
        return errorResult(deps.describeError(error, repository + ' run ' + runId));
      }
    },
  );

  register(
    'create_pull_request',
    {
      title: 'Open a fix pull request',
      description:
        'Commit whole-file replacements on top of from_sha to a NEW branch under vigyl/ and open a pull request into base. ' +
        'Never pushes to an existing branch and never merges. Requires GITHUB_ALLOW_WRITES.',
      inputSchema: {
        ...repoShape,
        base: z.string().describe('The branch the pull request goes into.'),
        head: z.string().describe('The new branch to create; must start with vigyl/.'),
        from_sha: z.string().describe('The full commit SHA the fix is made on.'),
        title: z.string().describe('Pull request title.'),
        body: z.string().optional().describe('Pull request description, markdown.'),
        commit_message: z.string().optional().describe('Commit message. Defaults to the title.'),
        files: z
          .array(z.object({ path: z.string(), content: z.string() }))
          .describe('1-' + MAX_PR_FILES + ' files, each the complete new content.'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as {
        owner?: string; repo?: string; base?: unknown; head?: unknown; from_sha?: unknown;
        title?: unknown; body?: unknown; commit_message?: unknown; files?: unknown;
      };
      if (!deps.writesAllowed()) return errorResult(deps.writesDisabled);
      let where: RepoTarget;
      try {
        where = target(args);
      } catch (error) {
        return errorResult((error as Error).message);
      }
      const base = typeof args.base === 'string' ? args.base.trim() : '';
      const head = typeof args.head === 'string' ? args.head.trim() : '';
      if (!isValidRef(base)) return errorResult('base is not a valid branch name.');
      if (!isFixBranch(head, base)) {
        return errorResult('head must be a new branch under ' + FIX_BRANCH_PREFIX + ' and must not be the base.');
      }
      if (!isFullSha(args.from_sha)) return errorResult('from_sha must be a full 40-character commit SHA.');
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      if (title === '' || title.length > 256) return errorResult('A pull request needs a title of 1 to 256 characters.');
      const body = typeof args.body === 'string' ? args.body.slice(0, 60_000) : undefined;
      const message = typeof args.commit_message === 'string' && args.commit_message.trim() !== ''
        ? args.commit_message.slice(0, 10_000)
        : title;
      if (!Array.isArray(args.files) || args.files.length === 0 || args.files.length > MAX_PR_FILES) {
        return errorResult('files is 1 to ' + MAX_PR_FILES + ' entries.');
      }
      const files: Array<{ path: string; content: string }> = [];
      const seen = new Set<string>();
      for (const entry of args.files as unknown[]) {
        const file = entry as { path?: unknown; content?: unknown };
        if (!isSafeRepoPath(file?.path)) return errorResult('Every file path must be inside the repository and outside .git and .github.');
        if (typeof file.content !== 'string' || Buffer.byteLength(file.content, 'utf8') > MAX_PR_FILE_BYTES) {
          return errorResult('Every file needs its whole content as text, at most ' + MAX_PR_FILE_BYTES + ' bytes.');
        }
        if (seen.has(file.path)) return errorResult('A file is listed twice: ' + file.path);
        seen.add(file.path);
        files.push({ path: file.path, content: file.content });
      }
      if (!api.git || !api.pulls.create || !api.repos.get) return errorResult(MISSING);
      const repository = where.owner + '/' + where.repo;
      try {
        const repoInfo = await api.repos.get({ ...where });
        if (repoInfo.data.default_branch === head) return errorResult('head must not be the default branch.');
        const parent = await api.git.getCommit({ ...where, commit_sha: args.from_sha });
        const tree = await api.git.createTree({
          ...where,
          base_tree: parent.data.tree.sha,
          tree: files.map((file) => ({ path: file.path, mode: '100644', type: 'blob', content: file.content })),
        });
        const commit = await api.git.createCommit({ ...where, message, tree: tree.data.sha, parents: [args.from_sha] });
        // Creating the ref fails when the branch exists: an existing branch is never moved.
        await api.git.createRef({ ...where, ref: 'refs/heads/' + head, sha: commit.data.sha });
        const pr = await api.pulls.create({ ...where, head, base, title, ...(body === undefined ? {} : { body }), maintainer_can_modify: true });
        return dataResult('github ' + repository + ' pull request opened', {
          repository,
          number: pr.data.number,
          url: pr.data.html_url,
          head,
          base,
          commit: commit.data.sha,
          files: files.map((file) => file.path),
        });
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 422) return errorResult('GitHub refused it (HTTP 422): the branch ' + head + ' may already exist, or nothing changed.');
        return errorResult(deps.describeError(error, repository));
      }
    },
  );
}
