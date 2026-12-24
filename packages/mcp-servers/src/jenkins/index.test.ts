import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { collect, checkRisks, errorText, fakeToken, logBody, numberedLog, payload, startFake, type Fake, type Route } from '../shared/ci-fake-server.test';
import { createJenkinsApi, jobPath, registerJenkinsTools, TOOL_RISKS } from './index';

const USER = 'vigyl-bot';
const TOKEN = fakeToken();
const BASIC = 'Basic ' + Buffer.from(USER + ':' + TOKEN).toString('base64');
const fakes: Fake[] = [];
after(async () => { for (const f of fakes) await f.close(); });

async function setup(routes: Record<string, Route>, env: Record<string, string | undefined> = {}, timeoutMs?: number) {
  const fake = await startFake(routes);
  fakes.push(fake);
  const api = createJenkinsApi({ JENKINS_URL: fake.url + '/jenkins', JENKINS_USER: USER, JENKINS_API_TOKEN: TOKEN, ...env }, fetch, timeoutMs);
  const tools = collect((server) => registerJenkinsTools(server, api));
  return { fake, ...tools };
}

const J = '/jenkins/job/team/job/api%20build';

describe('Jenkins config', () => {
  it('declares a risk for every tool; only the trigger needs approval', async () => {
    const { tools } = await setup({});
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.jenkins_trigger_build, 'write');
  });

  it('requires JENKINS_URL over https (http only to loopback)', () => {
    assert.throws(() => createJenkinsApi({ JENKINS_USER: USER, JENKINS_API_TOKEN: TOKEN }), /JENKINS_URL is not set/);
    assert.throws(() => createJenkinsApi({ JENKINS_URL: 'http://ci.example.com', JENKINS_USER: USER, JENKINS_API_TOKEN: TOKEN }), /must use https/);
    assert.equal(createJenkinsApi({ JENKINS_URL: 'https://ci.example.com/jenkins/' }).base, 'https://ci.example.com/jenkins');
  });

  it('names each missing variable', async () => {
    for (const [env, name] of [[{ JENKINS_USER: '' }, 'JENKINS_USER'], [{ JENKINS_API_TOKEN: '' }, 'JENKINS_API_TOKEN']] as const) {
      const { fake, call } = await setup({}, env);
      assert.equal(errorText(await call('jenkins_nodes')), name + ' is not set.');
      assert.equal(fake.seen.length, 0);
    }
  });
});

describe('job names', () => {
  it('builds folder paths and refuses path tricks', () => {
    assert.equal(jobPath('team/api build'), '/job/team/job/api%20build');
    assert.equal(jobPath('release-1.2_(x)'), '/job/release-1.2_(x)');
    for (const bad of ['..', 'team/..', '../script', 'a/./b', 'a//b', '/a', 'a/', 'a%2F..', 'a?x=1', 'a#b', 'a;b',
      'a' + String.fromCharCode(92) + 'b', ' a', 'a ', 'a' + String.fromCharCode(10), 'x'.repeat(401), 'a/b/c/d/e/f/g/h/i/j/k']) {
      assert.equal(jobPath(bad), undefined, bad);
    }
  });

  it('refuses a tricky job name before any request', async () => {
    const { fake, call } = await setup({});
    for (const tool of ['jenkins_job_status', 'jenkins_build_log', 'jenkins_trigger_build']) {
      assert.match(errorText(await call(tool, { job: '../../script' })), /Invalid/);
    }
    errorText(await call('jenkins_list_jobs', { folder: 'a/../../b' }));
    assert.equal(fake.seen.length, 0);
  });
});

describe('Jenkins reads', () => {
  it('lists jobs with basic auth and the tree filter', async () => {
    const { fake, call } = await setup({ 'GET /jenkins/job/team/api/json': { json: { jobs: [
      { name: 'api build', color: 'red_anime', _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', lastBuild: { number: 12, result: null, building: true, timestamp: 0 } },
      { name: 'docs', color: 'blue', _class: 'hudson.model.FreeStyleProject' },
    ] } } });
    const data = payload(await call('jenkins_list_jobs', { folder: 'team' }));
    assert.equal(data.count, 2);
    assert.deepEqual(data.jobs[0], {
      name: 'api build', path: 'team/api build', kind: 'WorkflowJob', status: 'failed', running: true,
      last_build: { number: 12, building: true, started: new Date(0).toISOString() },
    });
    assert.equal(data.jobs[1].status, 'success');
    const s = fake.seen[0]!;
    assert.ok(s.headers.authorization === BASIC, 'basic auth missing');
    assert.ok(s.query.get('tree')!.startsWith('jobs['));
  });

  it('reports a job and one build, never a password parameter', async () => {
    const { call } = await setup({
      ['GET ' + J + '/api/json']: { json: { fullName: 'team/api build', color: 'red', healthReport: [{ score: 20, description: 'Build stability: 4 of 5 failed' }], lastFailedBuild: { number: 12 } } },
      ['GET ' + J + '/12/api/json']: { json: { number: 12, result: 'FAILURE', building: false, actions: [
        { causes: [{ shortDescription: 'Started by user ann' }] },
        { parameters: [{ _class: 'hudson.model.StringParameterValue', name: 'ENV', value: 'prod' },
          { _class: 'hudson.model.PasswordParameterValue', name: 'DB_PASS', value: 'hunter2' }] },
      ] } },
    });
    const data = payload(await call('jenkins_job_status', { job: 'team/api build', build: 12 }));
    assert.equal(data.status, 'failed');
    assert.equal(data.health_score, 20);
    assert.equal(data.last_failed_build, 12);
    assert.equal(data.build.result, 'FAILURE');
    assert.deepEqual(data.build.causes, ['Started by user ann']);
    assert.deepEqual(data.build.parameters, [{ name: 'ENV', value: 'prod' }]);
    assert.ok(!JSON.stringify(data).includes('hunter2'));
  });

  it('tails the progressive console text and says when a build is still running', async () => {
    const { fake, call } = await setup({ ['GET ' + J + '/lastFailedBuild/logText/progressiveText']: {
      text: numberedLog(5000), headers: { 'x-more-data': 'true', 'x-text-size': '99' },
    } });
    const { head, log } = logBody(await call('jenkins_build_log', { job: 'team/api build', build: 'lastFailedBuild', lines: 50 }));
    assert.equal(log.length, 50);
    assert.equal(log.at(-1), 'line 5000');
    assert.ok(head.includes('running: true'));
    assert.equal(fake.seen[0]!.query.get('start'), '0');
    errorText(await call('jenkins_build_log', { job: 'x', build: 'nextBuild' }));
    errorText(await call('jenkins_build_log', { job: 'x', build: -1 }));
  });

  it('lists nodes', async () => {
    const { call } = await setup({ 'GET /jenkins/computer/api/json': { json: { busyExecutors: 1, totalExecutors: 4, computer: [
      { displayName: 'built-in', offline: false, numExecutors: 2, idle: false, offlineCauseReason: '' },
      { displayName: 'agent-1', offline: true, temporarilyOffline: true, offlineCauseReason: 'disk full', numExecutors: 2, idle: true },
    ] } } });
    const data = payload(await call('jenkins_nodes'));
    assert.equal(data.total_executors, 4);
    assert.equal(data.nodes[0].offline_reason, undefined);
    assert.equal(data.nodes[1].offline_reason, 'disk full');
  });
});

describe('jenkins_trigger_build', () => {
  it('fetches the crumb, sends it with its session cookie, and reads the queue id', async () => {
    const { fake, call } = await setup({
      'GET /jenkins/crumbIssuer/api/json': { json: { crumb: 'abc123', crumbRequestField: 'Jenkins-Crumb' }, headers: { 'set-cookie': ['JSESSIONID.x1=s3ss; Path=/; HttpOnly', 'other=1'] } },
      ['POST ' + J + '/buildWithParameters']: (seen) => ({ status: 201, headers: { location: fake.url + '/jenkins/queue/item/321/' }, text: seen.body }),
    });
    const data = payload(await call('jenkins_trigger_build', { job: 'team/api build', parameters: { ENV: 'staging', 'run.tests': 'yes & more' } }));
    assert.deepEqual(data, { job: 'team/api build', queued: true, queue_id: 321, parameters: ['ENV', 'run.tests'] });
    const post = fake.seen[1]!;
    assert.equal(post.method, 'POST');
    assert.equal(post.headers['jenkins-crumb'], 'abc123');
    assert.equal(post.headers.cookie, 'JSESSIONID.x1=s3ss');
    assert.ok(post.headers.authorization === BASIC);
    assert.equal(post.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(post.body)), { ENV: 'staging', 'run.tests': 'yes & more' });
  });

  it('builds without parameters when CSRF protection is off, and ignores a foreign Location', async () => {
    const { fake, call } = await setup({
      ['POST ' + J + '/build']: { status: 201, headers: { location: 'https://evil.example/queue/item/9/' } },
    });
    const data = payload(await call('jenkins_trigger_build', { job: 'team/api build' }));
    assert.equal(data.queue_id, undefined);
    assert.deepEqual(fake.seen.map((s) => s.method + ' ' + s.path), ['GET /jenkins/crumbIssuer/api/json', 'POST ' + J + '/build']);
  });

  it('refuses bad parameters and a bad crumb', async () => {
    const { fake, call } = await setup({ 'GET /jenkins/crumbIssuer/api/json': { json: { crumb: 'c', crumbRequestField: 'Bad Header:' } } });
    errorText(await call('jenkins_trigger_build', { job: 'a', parameters: { 'bad name': 'x' } }));
    errorText(await call('jenkins_trigger_build', { job: 'a', parameters: { A: 'x' + String.fromCharCode(10) } }));
    errorText(await call('jenkins_trigger_build', { job: 'a', parameters: Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['P' + i, 'v'])) }));
    assert.equal(fake.seen.length, 0);
    assert.match(errorText(await call('jenkins_trigger_build', { job: 'a' })), /crumb Vigyl cannot use/);
    assert.equal(fake.seen.filter((s) => s.method === 'POST').length, 0);
  });
});

describe('Jenkins errors', () => {
  it('refuses a redirect to the login page, relays 403, and times out', async () => {
    const { call, texts } = await setup({
      'GET /jenkins/api/json': { status: 302, headers: { location: '/jenkins/login' } },
      'GET /jenkins/computer/api/json': { status: 403, text: '<html>' + TOKEN + '</html>' },
      ['GET ' + J + '/lastBuild/logText/progressiveText']: 'hang',
    }, {}, 300);
    assert.match(errorText(await call('jenkins_list_jobs')), /redirect \(HTTP 302\)/);
    assert.match(errorText(await call('jenkins_nodes')), /HTTP 403/);
    assert.match(errorText(await call('jenkins_build_log', { job: 'team/api build' })), /did not answer/);
    for (const text of texts) assert.ok(!text.includes(TOKEN), 'token leaked');
  });
});
