import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { collect, checkRisks, errorText, fakeToken, logBody, NL, numberedLog, payload, startFake, type Fake, type Route } from '../shared/ci-fake-server.test';
import { createAzdoApi, isProjectName, MAX_WIQL_CHARS, registerAzdoTools, TOOL_RISKS } from './index';

const BACKSLASH = String.fromCharCode(92);
const PAT = fakeToken();
const BASIC = 'Basic ' + Buffer.from(':' + PAT).toString('base64');
const fakes: Fake[] = [];
after(async () => { for (const f of fakes) await f.close(); });

async function setup(routes: Record<string, Route>, env: Record<string, string | undefined> = {}, timeoutMs?: number) {
  const fake = await startFake(routes);
  fakes.push(fake);
  const api = createAzdoApi({ AZDO_ORG_URL: fake.url + '/contoso', AZDO_PAT: PAT, ...env }, fetch, timeoutMs);
  const tools = collect((server) => registerAzdoTools(server, api));
  return { fake, ...tools };
}

const P = '/contoso/My%20Project/_apis';

describe('Azure DevOps config', () => {
  it('declares a risk for every tool; only runs and new work items need approval', async () => {
    const { tools } = await setup({});
    checkRisks(tools, TOOL_RISKS);
    assert.deepEqual(Object.entries(TOOL_RISKS).filter(([, r]) => r !== 'read').map(([n]) => n).sort(), ['azdo_create_work_item', 'azdo_run_pipeline']);
  });

  it('requires an https organisation URL', () => {
    assert.equal(createAzdoApi({ AZDO_ORG_URL: 'https://dev.azure.com/contoso/' }).base, 'https://dev.azure.com/contoso');
    assert.throws(() => createAzdoApi({}), /AZDO_ORG_URL is not set/);
    assert.throws(() => createAzdoApi({ AZDO_ORG_URL: 'https://dev.azure.com' }), /must name the organisation/);
    assert.throws(() => createAzdoApi({ AZDO_ORG_URL: 'http://dev.azure.com/contoso' }), /must use https/);
  });

  it('names a missing PAT and sends nothing', async () => {
    const { fake, call } = await setup({}, { AZDO_PAT: '' });
    assert.equal(errorText(await call('azdo_list_repos', { project: 'p' })), 'AZDO_PAT is not set.');
    assert.equal(fake.seen.length, 0);
  });

  it('validates project names', async () => {
    assert.equal(isProjectName('My Project'), true);
    for (const bad of ['..', 'a/b', ' a', 'a ', 'a%2F', 'a?b', 'x'.repeat(65), '_apis/../x']) assert.equal(isProjectName(bad), false, bad);
    const { fake, call } = await setup({});
    errorText(await call('azdo_list_pipelines', { project: '../_apis' }));
    assert.equal(fake.seen.length, 0);
  });
});

describe('Azure DevOps reads', () => {
  it('lists pipelines with basic auth (empty user) and the api version', async () => {
    const { fake, call } = await setup({ ['GET ' + P + '/pipelines']: { json: { count: 1, value: [{ id: 4, name: 'CI', folder: BACKSLASH, revision: 2 }] } } });
    assert.deepEqual(payload(await call('azdo_list_pipelines', { project: 'My Project' })), [{ id: 4, name: 'CI', folder: BACKSLASH, revision: 2 }]);
    const s = fake.seen[0]!;
    assert.ok(s.headers.authorization === BASIC, 'basic auth missing');
    assert.equal(s.query.get('api-version'), '7.1');
    assert.equal(s.query.get('$top'), '50');
  });

  it('lists runs through the build API', async () => {
    const { fake, call } = await setup({ ['GET ' + P + '/build/builds']: { json: { value: [{
      id: 812, buildNumber: '20261224.3', status: 'completed', result: 'failed', sourceBranch: 'refs/heads/main',
      sourceVersion: 'c'.repeat(40), requestedFor: { displayName: 'Ann', uniqueName: 'ann@contoso.com' },
      _links: { web: { href: 'https://dev.azure.com/contoso/x' } },
    }] } } });
    const data = payload(await call('azdo_list_runs', { project: 'My Project', pipeline_id: 4, limit: 5 }));
    assert.equal(data[0].result, 'failed');
    assert.equal(data[0].requested_for, 'Ann');
    assert.ok(!JSON.stringify(data).includes('ann@contoso.com'));
    assert.equal(fake.seen[0]!.query.get('definitions'), '4');
    assert.equal(fake.seen[0]!.query.get('$top'), '5');
  });

  it('picks the last failed task log from the timeline and returns its tail', async () => {
    const { fake, call } = await setup({
      ['GET ' + P + '/build/builds/812/timeline']: { json: { records: [
        { type: 'Job', name: 'Build', result: 'failed', log: { id: 1 }, finishTime: '2026-12-24T10:05:00Z' },
        { type: 'Task', name: 'Lint', result: 'failed', log: { id: 5 }, finishTime: '2026-12-24T10:01:00Z' },
        { type: 'Task', name: 'Run tests', result: 'failed', log: { id: 7 }, finishTime: '2026-12-24T10:04:00Z' },
        { type: 'Task', name: 'Checkout', result: 'succeeded', log: { id: 3 }, finishTime: '2026-12-24T10:00:00Z' },
      ] } },
      ['GET ' + P + '/build/builds/812/logs/7']: { text: numberedLog(2500) },
    });
    const { head, log } = logBody(await call('azdo_run_log', { project: 'My Project', run_id: 812, lines: 2000 }));
    assert.ok(log.length <= 2000);
    assert.equal(log.at(-1), 'line 2500');
    assert.ok(head.includes('log: 7'));
    assert.ok(head.includes('step: Run tests'));
    assert.ok(head.includes('failed_tasks: Lint, Run tests'));
    assert.equal(fake.seen[1]!.headers.accept, 'text/plain');
  });

  it('reads a chosen log without the timeline', async () => {
    const { fake, call } = await setup({ ['GET ' + P + '/build/builds/812/logs/3']: { text: 'one' + NL + 'two' } });
    assert.deepEqual(logBody(await call('azdo_run_log', { project: 'My Project', run_id: 812, log_id: 3 })).log, ['one', 'two']);
    assert.equal(fake.seen.length, 1);
  });

  it('lists repos', async () => {
    const { call } = await setup({ ['GET ' + P + '/git/repositories']: { json: { value: [{ id: 'r1', name: 'api', defaultBranch: 'refs/heads/main', webUrl: 'https://x' }] } } });
    assert.equal(payload(await call('azdo_list_repos', { project: 'My Project' }))[0].default_branch, 'refs/heads/main');
  });

  it('runs a WIQL query and fetches the items, names only', async () => {
    const wiql = 'SELECT [System.Id] FROM WorkItems WHERE [System.State] = ' + "'Active'" + NL + 'ORDER BY [System.ChangedDate] DESC';
    const { fake, call } = await setup({
      ['POST ' + P + '/wit/wiql']: { json: { workItems: [{ id: 11 }, { id: 12 }] } },
      ['GET ' + P + '/wit/workitems']: { json: { value: [{ id: 11, fields: {
        'System.Title': 'Broken build', 'System.State': 'Active', 'System.WorkItemType': 'Bug',
        'System.AssignedTo': { displayName: 'Ann', uniqueName: 'ann@contoso.com' },
      } }] } },
    });
    const data = payload(await call('azdo_list_work_items', { project: 'My Project', wiql, limit: 2 }));
    assert.deepEqual(data[0], { id: 11, type: 'Bug', title: 'Broken build', state: 'Active', assigned_to: 'Ann' });
    assert.ok(!JSON.stringify(data).includes('ann@contoso.com'));
    assert.deepEqual(JSON.parse(fake.seen[0]!.body), { query: wiql });
    assert.equal(fake.seen[0]!.query.get('$top'), '2');
    assert.equal(fake.seen[1]!.query.get('ids'), '11,12');
  });

  it('refuses WIQL that is too long, not a SELECT, or has control bytes', async () => {
    const { fake, call } = await setup({});
    for (const wiql of ['SELECT ' + 'x'.repeat(MAX_WIQL_CHARS), 'DELETE FROM WorkItems', 'SELECT [x]' + String.fromCharCode(0), '']) {
      errorText(await call('azdo_list_work_items', { project: 'p', wiql }));
    }
    errorText(await call('azdo_list_work_items', { project: 'p', wiql: 'SELECT [System.Id] FROM WorkItems', limit: 51 }));
    assert.equal(fake.seen.length, 0);
  });

  it('returns nothing without a second call when WIQL matches nothing', async () => {
    const { fake, call } = await setup({ ['POST ' + P + '/wit/wiql']: { json: { workItems: [] } } });
    assert.deepEqual(payload(await call('azdo_list_work_items', { project: 'My Project', wiql: 'select [System.Id] from WorkItems' })), []);
    assert.equal(fake.seen.length, 1);
  });
});

describe('Azure DevOps writes', () => {
  it('runs a pipeline on a branch with template parameters', async () => {
    const { fake, call } = await setup({ ['POST ' + P + '/pipelines/4/runs']: { json: { id: 900, name: '20261224.4', state: 'inProgress' } } });
    const data = payload(await call('azdo_run_pipeline', { project: 'My Project', pipeline_id: 4, branch: 'fix/ci', parameters: { env: 'staging' } }));
    assert.equal(data.id, 900);
    assert.deepEqual(JSON.parse(fake.seen[0]!.body), {
      resources: { repositories: { self: { refName: 'refs/heads/fix/ci' } } },
      templateParameters: { env: 'staging' },
    });
    for (const branch of ['a b', 'refs/pull/1/merge', '../x', 'a..b', '-x']) {
      errorText(await call('azdo_run_pipeline', { project: 'My Project', pipeline_id: 4, branch }));
    }
    assert.equal(fake.seen.length, 1);
  });

  it('creates a work item with a JSON patch, an escaped description and the vigyl tag', async () => {
    const { fake, call } = await setup({ ['POST ' + P + '/wit/workitems/$Bug']: { json: { id: 55, fields: { 'System.State': 'New' }, _links: { html: { href: 'https://x/55' } } } } });
    const data = payload(await call('azdo_create_work_item', {
      project: 'My Project', type: 'Bug', title: 'CI red on main', description: 'Fails at <script>' + NL + 'see log', tags: ['ci'],
    }));
    assert.deepEqual(data, { id: 55, type: 'Bug', title: 'CI red on main', state: 'New', tags: ['ci', 'vigyl'], web_url: 'https://x/55' });
    const s = fake.seen[0]!;
    assert.equal(s.headers['content-type'], 'application/json-patch+json');
    assert.deepEqual(JSON.parse(s.body), [
      { op: 'add', path: '/fields/System.Title', value: 'CI red on main' },
      { op: 'add', path: '/fields/System.Tags', value: 'ci; vigyl' },
      { op: 'add', path: '/fields/System.Description', value: 'Fails at &lt;script&gt;<br>see log' },
    ]);
  });

  it('encodes a work item type with a space and refuses odd types and tags', async () => {
    const { fake, call } = await setup({ ['POST ' + P + '/wit/workitems/$User%20Story']: { json: { id: 56 } } });
    assert.equal(payload(await call('azdo_create_work_item', { project: 'My Project', type: 'User Story', title: 't' })).id, 56);
    for (const args of [{ type: 'Bug/../x' }, { type: '$Bug' }, { tags: ['a;b'] }, { title: '' }, { title: 'x'.repeat(256) }]) {
      errorText(await call('azdo_create_work_item', { project: 'My Project', type: 'Bug', title: 't', ...args }));
    }
    assert.equal(fake.seen.length, 1);
  });
});

describe('Azure DevOps errors', () => {
  it('treats a 203 sign-in page and a redirect as auth failures, and times out', async () => {
    const { call, texts } = await setup({
      ['GET ' + P + '/pipelines']: { status: 203, text: '<html>Sign in</html>' },
      ['GET ' + P + '/git/repositories']: { status: 302, headers: { location: 'https://login.example/' } },
      ['GET ' + P + '/build/builds']: { status: 400, json: { message: 'bad PAT ' + PAT } },
      ['GET ' + P + '/build/builds/1/timeline']: 'hang',
    }, {}, 300);
    assert.match(errorText(await call('azdo_list_pipelines', { project: 'My Project' })), /HTTP 203.*Check AZDO_PAT/);
    assert.match(errorText(await call('azdo_list_repos', { project: 'My Project' })), /HTTP 302/);
    assert.match(errorText(await call('azdo_list_runs', { project: 'My Project', pipeline_id: 1 })), /redacted/);
    assert.match(errorText(await call('azdo_run_log', { project: 'My Project', run_id: 1 })), /did not answer/);
    for (const text of texts) assert.ok(!text.includes(PAT), 'PAT leaked');
  });
});
