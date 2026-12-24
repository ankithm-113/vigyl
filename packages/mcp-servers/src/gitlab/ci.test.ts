import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { collect, errorText, fakeToken, payload, startFake, type Fake, type Route } from '../shared/ci-fake-server.test';
import { createGitlabApi, registerGitlabTools } from './index';

const TOKEN = fakeToken();
const fakes: Fake[] = [];
after(async () => { for (const f of fakes) await f.close(); });

async function setup(routes: Record<string, Route>) {
  const fake = await startFake(routes);
  fakes.push(fake);
  const api = createGitlabApi({ GITLAB_URL: fake.url, GITLAB_TOKEN: TOKEN }, fetch);
  return { fake, ...collect((server) => registerGitlabTools(server, api)) };
}

const P = '/api/v4/projects/group%2Fapp';
const SHA = 'c'.repeat(40);
const MR = {
  project: 'group/app', source_branch: 'vigyl/ci-fix-1', target_branch: 'main', start_sha: SHA,
  title: 'Fix CI', files: [{ path: 'src/a.ts', content: 'fixed' }],
};

describe('GitLab CI heal tools', () => {
  it('gitlab_get_job reports the ref and commit', async () => {
    const { call } = await setup({ ['GET ' + P + '/jobs/7']: { json: { id: 7, name: 'test', status: 'failed', ref: 'main', commit: { id: SHA }, pipeline: { id: 3 } } } });
    const data = payload(await call('gitlab_get_job', { project: 'group/app', job_id: 7 }));
    assert.equal(data.sha, SHA);
    assert.equal(data.ref, 'main');
    assert.equal(data.pipeline_id, 3);
  });

  it('gitlab_get_file decodes the file at a ref and refuses .gitlab paths outside the repo', async () => {
    const { fake, call } = await setup({ ['GET ' + P + '/repository/files/src%2Fa.ts']: { json: { encoding: 'base64', content: Buffer.from('x = 1').toString('base64'), size: 5 } } });
    assert.equal(payload(await call('gitlab_get_file', { project: 'group/app', path: 'src/a.ts', ref: SHA })).content, 'x = 1');
    assert.equal(fake.seen[0]!.query.get('ref'), SHA);
    errorText(await call('gitlab_get_file', { project: 'group/app', path: '../x', ref: 'main' }));
  });

  it('gitlab_create_mr makes a new branch from the failing commit and opens an MR', async () => {
    const { fake, call } = await setup({
      ['GET ' + P + '/repository/branches/vigyl%2Fci-fix-1']: { status: 404, json: { message: '404 Branch Not Found' } },
      ['POST ' + P + '/repository/commits']: { json: { id: 'd'.repeat(40) } },
      ['POST ' + P + '/merge_requests']: { json: { iid: 4, web_url: 'https://gitlab.com/group/app/-/merge_requests/4' } },
    });
    const data = payload(await call('gitlab_create_mr', MR));
    assert.equal(data.iid, 4);
    const commit = JSON.parse(fake.seen[1]!.body);
    assert.equal(commit.branch, 'vigyl/ci-fix-1');
    assert.equal(commit.start_sha, SHA);
    assert.equal(commit.actions[0].file_path, 'src/a.ts');
    const mr = JSON.parse(fake.seen[2]!.body);
    assert.equal(mr.source_branch, 'vigyl/ci-fix-1');
    assert.equal(mr.target_branch, 'main');
    assert.equal(fake.seen.some((s) => s.path.endsWith('/merge')), false, 'never merges');
  });

  it('never writes to a branch that exists, and refuses heads outside vigyl/', async () => {
    const { fake, call } = await setup({ ['GET ' + P + '/repository/branches/vigyl%2Fci-fix-1']: { json: { name: 'vigyl/ci-fix-1' } } });
    assert.match(errorText(await call('gitlab_create_mr', MR)), /already exists/);
    assert.equal(fake.seen.filter((s) => s.method === 'POST').length, 0);
    errorText(await call('gitlab_create_mr', { ...MR, source_branch: 'main', target_branch: 'dev' }));
    errorText(await call('gitlab_create_mr', { ...MR, target_branch: 'vigyl/ci-fix-1' }));
    errorText(await call('gitlab_create_mr', { ...MR, files: [{ path: '.github/x.yml', content: 'x' }] }));
  });
});
