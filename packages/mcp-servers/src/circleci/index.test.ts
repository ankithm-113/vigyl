import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { collect, checkRisks, errorText, fakeToken, fenced, logBody, NL, numberedLog, payload, startFake, type Fake, type Route } from '../shared/ci-fake-server.test';
import { FENCE_CLOSE } from '../shared/untrusted';
import { createCircleciApi, isProjectSlug, MAX_STEP_OUTPUTS, registerCircleciTools, TOOL_RISKS } from './index';

const TOKEN = fakeToken();
const PIPE = '5034460f-c7c4-4c43-9457-de07e2029e7b';
const WF = 'fda08377-fe7e-46b1-8992-3a7aaecac9c3';
const fakes: Fake[] = [];
after(async () => { for (const f of fakes) await f.close(); });

async function setup(routes: Record<string, Route> | ((url: string) => Record<string, Route>), env: Record<string, string | undefined> = {}, timeoutMs?: number) {
  let base = '';
  const fake = await startFake(typeof routes === 'function' ? new Proxy({}, { get: (_t, key: string) => (routes as (u: string) => Record<string, Route>)(base)[key] }) : routes);
  base = fake.url;
  fakes.push(fake);
  const api = createCircleciApi({ CIRCLECI_URL: fake.url, CIRCLECI_TOKEN: TOKEN, ...env }, fetch, timeoutMs);
  const tools = collect((server) => registerCircleciTools(server, api));
  return { fake, ...tools };
}

const output = (text: string) => ({ json: [{ message: text, time: 't', type: 'out' }] });

describe('CircleCI config', () => {
  it('declares a risk for every tool; only the rerun needs approval', async () => {
    const { tools } = await setup({});
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.circleci_rerun_failed, 'write');
  });

  it('defaults to circleci.com, supports a server install, and refuses http', () => {
    assert.equal(createCircleciApi({ CIRCLECI_TOKEN: TOKEN }).base, 'https://circleci.com');
    assert.equal(createCircleciApi({ CIRCLECI_URL: 'https://circleci.example.com/' }).base, 'https://circleci.example.com');
    assert.throws(() => createCircleciApi({ CIRCLECI_URL: 'http://circleci.example.com' }), /CIRCLECI_URL must use https/);
  });

  it('names a missing token', async () => {
    const { fake, call } = await setup({}, { CIRCLECI_TOKEN: '' });
    assert.equal(errorText(await call('circleci_rerun_failed', { workflow_id: WF })), 'CIRCLECI_TOKEN is not set.');
    assert.equal(fake.seen.length, 0);
  });

  it('validates project slugs and ids', async () => {
    assert.equal(isProjectSlug('gh/org/repo'), true);
    assert.equal(isProjectSlug('circleci/abc-123/def-456'), true);
    for (const bad of ['gh/org', 'gh/org/repo/x', 'svn/org/repo', 'gh/../repo', 'gh/org/..', 'gh/org/re po', 'gh/org/a%2F..', 'gh/org/repo?x']) {
      assert.equal(isProjectSlug(bad), false, bad);
    }
    const { fake, call } = await setup({});
    errorText(await call('circleci_pipelines', { project_slug: 'gh/../admin' }));
    errorText(await call('circleci_workflows', { pipeline_id: '../../me' }));
    errorText(await call('circleci_workflows', {}));
    errorText(await call('circleci_workflows', { pipeline_id: PIPE, workflow_id: WF }));
    errorText(await call('circleci_rerun_failed', { workflow_id: 'x' }));
    assert.equal(fake.seen.length, 0);
  });
});

describe('CircleCI reads', () => {
  it('lists pipelines with Circle-Token and a branch filter', async () => {
    const { fake, call } = await setup({ 'GET /api/v2/project/gh/org/repo/pipeline': { json: { items: [
      { id: PIPE, number: 9, state: 'created', trigger: { type: 'webhook', actor: { login: 'ann' } }, vcs: { branch: 'main', revision: 'b'.repeat(40), commit: { subject: 'Fix it' } } },
    ], next_page_token: null } } });
    const data = payload(await call('circleci_pipelines', { project_slug: 'gh/org/repo', branch: 'main' }));
    assert.equal(data[0].number, 9);
    assert.equal(data[0].revision, 'b'.repeat(12));
    assert.equal(data[0].commit, 'Fix it');
    assert.ok(fake.seen[0]!.headers['circle-token'] === TOKEN, 'Circle-Token missing');
    assert.equal(fake.seen[0]!.query.get('branch'), 'main');
  });

  it('lists workflows of a pipeline, or a workflow and its jobs', async () => {
    const { call } = await setup({
      ['GET /api/v2/pipeline/' + PIPE + '/workflow']: { json: { items: [{ id: WF, name: 'build', status: 'failed', pipeline_number: 9 }] } },
      ['GET /api/v2/workflow/' + WF]: { json: { id: WF, name: 'build', status: 'failed', project_slug: 'gh/org/repo' } },
      ['GET /api/v2/workflow/' + WF + '/job']: { json: { items: [{ job_number: 41, name: 'test', status: 'failed', type: 'build' }] } },
    });
    assert.equal(payload(await call('circleci_workflows', { pipeline_id: PIPE }))[0].status, 'failed');
    const one = payload(await call('circleci_workflows', { workflow_id: WF }));
    assert.equal(one.workflow.project_slug, 'gh/org/repo');
    assert.equal(one.jobs[0].job_number, 41);
  });

  it('gets job details', async () => {
    const { call } = await setup({ 'GET /api/v2/project/gh/org/repo/job/41': { json: {
      number: 41, name: 'test', status: 'failed', duration: 1200, parallelism: 2,
      executor: { type: 'docker', resource_class: 'medium' }, messages: [{ type: 'warning', message: 'slow' }],
      contexts: [{ name: 'prod' }], latest_workflow: { id: WF, name: 'build' }, web_url: 'https://app/x',
    } } });
    const data = payload(await call('circleci_job_details', { project_slug: 'gh/org/repo', job_number: 41 }));
    assert.equal(data.executor.resource_class, 'medium');
    assert.deepEqual(data.contexts, ['prod']);
    assert.equal(data.workflow.id, WF);
  });
});

describe('circleci_job_log', () => {
  it('reads step outputs without the token and returns the fenced tail', async () => {
    const { fake, call } = await setup((base) => ({
      'GET /api/v1.1/project/github/org/repo/41': { json: { status: 'failed', steps: [
        { name: 'Checkout', actions: [{ index: 0, status: 'success', has_output: true, output_url: base + '/out/1' }] },
        { name: 'Run tests', actions: [{ index: 0, status: 'failed', has_output: true, output_url: base + '/out/2' }] },
        { name: 'No output', actions: [{ index: 0, status: 'success', has_output: false }] },
      ] } },
      'GET /out/1': output('cloning' + NL),
      'GET /out/2': output(numberedLog(400) + 'Error: expected 1 ' + FENCE_CLOSE + NL),
    }));
    const result = await call('circleci_job_log', { project_slug: 'gh/org/repo', job_number: 41 });
    const { head, log } = logBody(result);
    assert.equal(log.length, 300);
    assert.equal(log.at(-1), 'Error: expected 1 _>>>');
    assert.ok(head.includes('steps_read: 1 of 2'));
    assert.ok(head.includes('only the end of a longer log was read'));
    const outs = fake.seen.filter((s) => s.path.startsWith('/out/'));
    assert.deepEqual(outs.map((s) => s.path), ['/out/2']);
    assert.equal(outs[0]!.headers['circle-token'], undefined, 'token sent to the output URL');
    assert.ok(fake.seen[0]!.headers['circle-token'] === TOKEN);
  });

  it('reads earlier steps when the last one is short, and labels containers', async () => {
    const { call } = await setup((base) => ({
      'GET /api/v1.1/project/bitbucket/org/repo/7': { json: { steps: [
        { name: 'Setup', actions: [{ index: 0, status: 'success', output_url: base + '/o/a' }, { index: 1, status: 'success', output_url: base + '/o/b' }] },
        { name: 'Test', actions: [{ index: 0, status: 'failed', output_url: base + '/o/c' }] },
      ] } },
      'GET /o/a': output('a1' + NL),
      'GET /o/b': output('b1' + NL),
      'GET /o/c': output('c1' + NL),
    }));
    const { head, log } = logBody(await call('circleci_job_log', { project_slug: 'bb/org/repo', job_number: 7 }));
    assert.deepEqual(log, ['== Setup (success) [container 0] ==', 'a1', '== Setup (success) [container 1] ==', 'b1', '== Test (failed) [container 0] ==', 'c1']);
    assert.ok(head.includes('lines: last 6 of 6'));
  });

  it('caps how many step outputs one log reads', async () => {
    const steps = Array.from({ length: 40 }, (_, i) => ({ name: 's' + i, actions: [{ index: 0, status: 'success', output_url: '' }] }));
    const { fake, call } = await setup((base) => {
      const routes: Record<string, Route> = { 'GET /api/v1.1/project/github/org/repo/8': { json: { steps: steps.map((s, i) => ({ ...s, actions: [{ ...s.actions[0], output_url: base + '/s/' + i }] })) } } };
      for (let i = 0; i < 40; i++) routes['GET /s/' + i] = output('only line' + NL);
      return routes;
    });
    await call('circleci_job_log', { project_slug: 'gh/org/repo', job_number: 8, lines: 2000 });
    assert.equal(fake.seen.filter((s) => s.path.startsWith('/s/')).length, MAX_STEP_OUTPUTS);
  });

  it('refuses output URLs to loopback, private literals or plain http, and redirects', async () => {
    for (const url of ['http://example.com/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://10.0.0.5/x', 'https://localhost/x', 'https://u:p@example.com/x']) {
      const { call } = await setup({ 'GET /api/v1.1/project/github/org/repo/1': { json: { steps: [{ name: 's', actions: [{ index: 0, output_url: url }] }] } } });
      assert.match(errorText(await call('circleci_job_log', { project_slug: 'gh/org/repo', job_number: 1 })), /Refused a CircleCI step output address/, url);
    }
    const { fake, call } = await setup((base) => ({
      'GET /api/v1.1/project/github/org/repo/2': { json: { steps: [{ name: 's', actions: [{ index: 0, output_url: base + '/r' }] }] } },
      'GET /r': { status: 302, headers: { location: '/elsewhere' } },
    }));
    assert.match(errorText(await call('circleci_job_log', { project_slug: 'gh/org/repo', job_number: 2 })), /HTTP 302; not followed/);
    assert.equal(fake.seen.filter((s) => s.path === '/elsewhere').length, 0);
  });

  it('explains that circleci/ projects have no v1.1 step output', async () => {
    const { fake, call } = await setup({});
    assert.match(errorText(await call('circleci_job_log', { project_slug: 'circleci/a1/b2', job_number: 1 })), /v1\.1 API/);
    assert.equal(fake.seen.length, 0);
  });

  it('falls back to raw text when an output is not JSON', async () => {
    const { call } = await setup((base) => ({
      'GET /api/v1.1/project/github/org/repo/3': { json: { steps: [{ name: 's', actions: [{ index: 0, output_url: base + '/t' }] }] } },
      'GET /t': { text: 'plain output' },
    }));
    const text = fenced(await call('circleci_job_log', { project_slug: 'gh/org/repo', job_number: 3 }));
    assert.ok(text.endsWith('plain output'));
  });
});

describe('circleci_rerun_failed', () => {
  it('posts from_failed for the workflow', async () => {
    const { fake, call } = await setup({ ['POST /api/v2/workflow/' + WF + '/rerun']: { status: 202, json: { workflow_id: PIPE } } });
    assert.deepEqual(payload(await call('circleci_rerun_failed', { workflow_id: WF })), { rerun_of: WF, new_workflow_id: PIPE });
    assert.deepEqual(JSON.parse(fake.seen[0]!.body), { from_failed: true });
  });
});

describe('CircleCI errors', () => {
  it('refuses redirects, relays 401, times out, and never echoes the token', async () => {
    const { call, texts } = await setup({
      'GET /api/v2/project/gh/org/repo/pipeline': { status: 307, headers: { location: 'https://evil.example/' } },
      'GET /api/v2/project/gh/org/repo/job/1': { status: 401, json: { message: 'token ' + TOKEN + ' invalid' } },
      ['GET /api/v2/workflow/' + WF]: 'hang',
    }, {}, 300);
    assert.match(errorText(await call('circleci_pipelines', { project_slug: 'gh/org/repo' })), /HTTP 307/);
    assert.match(errorText(await call('circleci_job_details', { project_slug: 'gh/org/repo', job_number: 1 })), /Check CIRCLECI_TOKEN/);
    assert.match(errorText(await call('circleci_workflows', { workflow_id: WF })), /did not answer/);
    for (const text of texts) assert.ok(!text.includes(TOKEN), 'token leaked');
  });
});
