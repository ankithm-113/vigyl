import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { FENCE_OPEN } from '../shared/untrusted';
import { isFixBranch, isSafeRepoPath } from './ci';
import { TOOL_RISKS, registerGitHubTools, type GitHubApi } from './index';

const NL = String.fromCharCode(10);
const SHA = 'a'.repeat(40);
const WRITES = { GITHUB_REPO: 'acme/app', GITHUB_ALLOW_WRITES: 'true' };

type Result = { content: Array<{ text: string }>; isError?: boolean };

function tools(api: unknown, env: Record<string, string | undefined> = { GITHUB_REPO: 'acme/app' }) {
  const map = new Map<string, { config: { annotations?: Record<string, unknown> }; call: (args: unknown) => Promise<Result> }>();
  registerGitHubTools(
    { registerTool: (name: string, config: never, call: never) => map.set(name, { config, call }) } as never,
    api as GitHubApi,
    env,
  );
  return map;
}

const text = (result: Result): string => result.content.map((part) => part.text).join(NL);
const body = (result: Result): Record<string, unknown> => JSON.parse(text(result).split(NL).slice(2, -1).join(NL));

describe('github CI tools: risks', () => {
  it('reads run unasked, the re-run and the PR are writes', () => {
    assert.equal(TOOL_RISKS.get_job_log, 'read');
    assert.equal(TOOL_RISKS.get_file_content, 'read');
    assert.equal(TOOL_RISKS.rerun_failed_jobs, 'write');
    assert.equal(TOOL_RISKS.create_pull_request, 'write');
    const map = tools({ actions: {}, repos: {}, pulls: {} });
    assert.equal(map.get('get_job_log')!.config.annotations?.readOnlyHint, true);
    assert.equal(map.get('create_pull_request')!.config.annotations?.readOnlyHint, false);
    assert.equal(map.get('rerun_failed_jobs')!.config.annotations?.readOnlyHint, false);
  });
});

describe('get_job_log', () => {
  it('finds the failed job of a run, strips timestamps and fences the tail with its facts', async () => {
    const asked: Record<string, unknown>[] = [];
    const api = {
      actions: {
        listJobsForWorkflowRun: async (params: Record<string, unknown>) => {
          asked.push(params);
          return { data: { jobs: [
            { id: 1, run_id: 9, name: 'lint', conclusion: 'success' },
            { id: 2, run_id: 9, name: 'test', conclusion: 'failure', head_sha: SHA, head_branch: 'main' },
          ] } };
        },
        downloadJobLogsForWorkflowRun: async (params: Record<string, unknown>) => {
          asked.push(params);
          return { data: '2026-12-24T10:00:00.1234567Z npm test' + NL + '2026-12-24T10:00:01.0000000Z FAIL src/a.test.ts' + NL };
        },
      },
      repos: {},
      pulls: {},
    };
    const result = await tools(api).get('get_job_log')!.call({ run_id: 9 });
    const out = text(result);
    assert.ok(out.startsWith(FENCE_OPEN));
    assert.match(out, /job_id: 2/);
    assert.match(out, new RegExp('head_sha: ' + SHA));
    assert.match(out, /head_branch: main/);
    assert.ok(out.includes(NL + 'FAIL src/a.test.ts'), out);
    assert.ok(!out.includes('2026-12-24T10'), 'timestamps stay');
    assert.equal(asked[1]!.job_id, 2);
  });

  it('wants exactly one id', async () => {
    const map = tools({ actions: {}, repos: {}, pulls: {} });
    assert.equal((await map.get('get_job_log')!.call({})).isError, true);
    assert.equal((await map.get('get_job_log')!.call({ run_id: 1, job_id: 2 })).isError, true);
    assert.equal((await map.get('get_job_log')!.call({ run_id: -1 })).isError, true);
  });
});

describe('get_file_content', () => {
  it('decodes a file and refuses paths outside the repository', async () => {
    const api = {
      actions: {},
      repos: { getContent: async () => ({ data: { type: 'file', encoding: 'base64', content: Buffer.from('export const x = 1;').toString('base64'), size: 19 } }) },
      pulls: {},
    };
    const map = tools(api);
    assert.equal(body(await map.get('get_file_content')!.call({ path: 'src/x.ts', ref: SHA })).content, 'export const x = 1;');
    for (const bad of ['../x', '/etc/passwd', '.github/workflows/ci.yml', '.git/config', 'a//b']) {
      assert.equal((await map.get('get_file_content')!.call({ path: bad })).isError, true, bad);
    }
  });
});

describe('create_pull_request', () => {
  function gitApi(calls: string[], defaultBranch = 'main') {
    return {
      actions: {},
      repos: { get: async () => ({ data: { default_branch: defaultBranch } }) },
      git: {
        getCommit: async () => { calls.push('getCommit'); return { data: { sha: SHA, tree: { sha: 'tree0' } } }; },
        createTree: async () => { calls.push('createTree'); return { data: { sha: 'tree1' } }; },
        createCommit: async (p: Record<string, unknown>) => { calls.push('createCommit:' + JSON.stringify(p.parents)); return { data: { sha: 'b'.repeat(40) } }; },
        createRef: async (p: Record<string, unknown>) => { calls.push('createRef:' + String(p.ref)); return {}; },
      },
      pulls: { create: async (p: Record<string, unknown>) => { calls.push('pulls.create:' + String(p.head) + '->' + String(p.base)); return { data: { number: 5, html_url: 'https://github.com/acme/app/pull/5' } }; } },
    };
  }
  const args = { base: 'main', head: 'vigyl/ci-fix-1234', from_sha: SHA, title: 'Fix CI', files: [{ path: 'src/x.ts', content: 'ok' }] };

  it('needs GITHUB_ALLOW_WRITES', async () => {
    const calls: string[] = [];
    const result = await tools(gitApi(calls)).get('create_pull_request')!.call(args);
    assert.equal(result.isError, true);
    assert.deepEqual(calls, []);
  });

  it('commits on the failing commit, creates a NEW vigyl/ branch and opens the PR; never merges', async () => {
    const calls: string[] = [];
    const result = await tools(gitApi(calls), WRITES).get('create_pull_request')!.call(args);
    assert.equal(body(result).url, 'https://github.com/acme/app/pull/5');
    assert.deepEqual(calls, ['getCommit', 'createTree', 'createCommit:["' + SHA + '"]', 'createRef:refs/heads/vigyl/ci-fix-1234', 'pulls.create:vigyl/ci-fix-1234->main']);
  });

  it('refuses any head outside vigyl/, the base itself, the default branch, or a workflow file', async () => {
    const calls: string[] = [];
    const map = tools(gitApi(calls, 'vigyl/ci-fix-1234'), WRITES);
    for (const bad of [
      { ...args, head: 'main' },
      { ...args, head: 'feature/x' },
      { ...args, base: 'vigyl/x', head: 'vigyl/x' },
      { ...args, files: [{ path: '.github/workflows/ci.yml', content: 'x' }] },
      { ...args, from_sha: 'abc' },
      args, // head is the default branch here
    ]) {
      assert.equal((await map.get('create_pull_request')!.call(bad)).isError, true, JSON.stringify(bad));
    }
    assert.deepEqual(calls, []);
  });

  it('says so when the branch already exists (GitHub answers 422) instead of moving it', async () => {
    const api = gitApi([]);
    api.git.createRef = async () => { throw Object.assign(new Error('Reference already exists'), { status: 422 }); };
    const result = await tools(api, WRITES).get('create_pull_request')!.call(args);
    assert.match(text(result), /already exist/);
  });
});

describe('rerun_failed_jobs', () => {
  it('re-runs once writes are on', async () => {
    let asked: Record<string, unknown> | undefined;
    const api = { actions: { reRunWorkflowFailedJobs: async (p: Record<string, unknown>) => { asked = p; return {}; } }, repos: {}, pulls: {} };
    assert.equal((await tools(api).get('rerun_failed_jobs')!.call({ run_id: 9 })).isError, true);
    assert.equal(body(await tools(api, WRITES).get('rerun_failed_jobs')!.call({ run_id: 9 })).rerun, true);
    assert.equal(asked!.run_id, 9);
  });
});

describe('path and branch rules', () => {
  it('keeps writes inside the repository and under vigyl/', () => {
    assert.equal(isSafeRepoPath('src/a.ts'), true);
    assert.equal(isSafeRepoPath('docs/../x'), false);
    assert.equal(isSafeRepoPath('.GitHub/workflows/x.yml'), false);
    assert.equal(isSafeRepoPath('a/.git/hooks/x'), false);
    assert.equal(isFixBranch('vigyl/ci-fix-1', 'main'), true);
    assert.equal(isFixBranch('vigyl/', 'main'), false);
    assert.equal(isFixBranch('main', 'main'), false);
  });
});
