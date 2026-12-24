import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FENCE_CLOSE, FENCE_OPEN } from '../shared/untrusted';
import { isPreviewName, previewPrNumber } from '../shared/preview-names';
import { TOOL_RISKS, registerGitHubTools, type GitHubApi } from './index';

const NL = String.fromCharCode(10);
type Result = { content: Array<{ text: string }>; isError?: boolean };

function collect(api: Partial<GitHubApi['repos']>, env: Record<string, string> = { GITHUB_REPO: 'acme/shop', GITHUB_ALLOW_WRITES: 'true' }) {
  const tools = new Map<string, (args: unknown) => Promise<Result>>();
  const server = { registerTool: (name: string, _c: unknown, h: (args: unknown) => Promise<Result>) => tools.set(name, h) };
  const full = { pulls: { list: async () => ({ data: [] }) }, checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
    repos: { listCommits: async () => ({ data: [] }), ...api }, actions: { createWorkflowDispatch: async () => ({}) },
    issues: { create: async () => ({ data: { number: 1, html_url: '' } }) } } as unknown as GitHubApi;
  registerGitHubTools(server as never, full, env);
  return (name: string, args: unknown) => tools.get(name)!(args);
}

function payload(result: Result): any {
  assert.equal(result.isError, undefined, result.content[0]?.text);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith(FENCE_OPEN) && text.endsWith(FENCE_CLOSE));
  return JSON.parse(text.split(NL).slice(2, -1).join(NL));
}

describe('GitHub preview environments (part 2, feature 85)', () => {
  it('knows a preview name and its pull request number', () => {
    for (const name of ['pr-12', 'PR-12', 'preview-login-page', 'preview-7']) assert.equal(isPreviewName(name), true, name);
    for (const name of ['production', 'staging', 'pr-', 'pr-a/b', 'mypr-1', 'pr-1 x']) assert.equal(isPreviewName(name), false, name);
    assert.equal(previewPrNumber('pr-12'), 12);
    assert.equal(previewPrNumber('preview-7'), 7);
    assert.equal(previewPrNumber('preview-login'), undefined);
  });

  it('tags the list read and the delete destructive', () => {
    assert.equal(TOOL_RISKS.github_list_environments, 'read');
    assert.equal(TOOL_RISKS.github_delete_environment, 'destructive');
  });

  it('lists environments with previews marked', async () => {
    const call = collect({ getAllEnvironments: async () => ({ data: { environments: [{ name: 'production' }, { name: 'pr-9', created_at: '2026-12-01T00:00:00Z' }] } }) });
    const data = payload(await call('github_list_environments', {}));
    assert.equal(data.repository, 'acme/shop');
    assert.deepEqual(data.environments.map((e: { name: string; preview: boolean }) => [e.name, e.preview]), [['production', false], ['pr-9', true]]);
    assert.equal(data.environments[1].pr, 9);
  });

  it('deletes only a preview environment, and only with writes allowed', async () => {
    const deleted: unknown[] = [];
    const repos = { deleteAnEnvironment: async (params: Record<string, unknown>) => { deleted.push(params); return {}; } };
    const call = collect(repos);
    assert.equal(payload(await call('github_delete_environment', { name: 'pr-9' })).deleted, true);
    const refused = await call('github_delete_environment', { name: 'production' });
    assert.equal(refused.isError, true);
    const off = collect(repos, { GITHUB_REPO: 'acme/shop' });
    assert.equal((await off('github_delete_environment', { name: 'pr-10' })).isError, true);
    assert.deepEqual(deleted, [{ owner: 'acme', repo: 'shop', environment_name: 'pr-9' }]);
  });
});
