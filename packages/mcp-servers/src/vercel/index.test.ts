import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FENCE_OPEN, FENCE_CLOSE } from '../shared/untrusted';
import { registerVercelTools, createVercelApi } from './index';

interface Captured {
  config: { annotations?: Record<string, unknown> };
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}
interface RequestRecord { url: string; init: RequestInit | undefined }
type Reply = { body: unknown; status?: number };
const NL = String.fromCharCode(10);

function collectTools(replies: Reply[], env: Record<string, string | undefined> = { VERCEL_TOKEN: 'test-token', VERCEL_TEAM_ID: 'team_a-1' }) {
  const requests: RequestRecord[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('Unexpected request');
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  const tools = new Map<string, Captured>();
  const fakeServer = {
    registerTool(name: string, config: Captured['config'], call: Captured['call']) {
      tools.set(name, { config, call });
    },
  };
  registerVercelTools(fakeServer as unknown as Parameters<typeof registerVercelTools>[0], createVercelApi(env, fetcher));
  return { tools, requests };
}

function payload(result: Awaited<ReturnType<Captured['call']>>): unknown {
  assert.equal(result.isError, undefined);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith(FENCE_OPEN));
  assert.ok(text.endsWith(FENCE_CLOSE));
  return JSON.parse(text.split(NL).slice(2, -1).join(NL));
}

function check(request: RequestRecord, path: string, method = 'GET', team = true) {
  const expected = new URL('https://api.vercel.com' + path);
  if (team) expected.searchParams.set('teamId', 'team_a-1');
  assert.equal(request.url, expected.toString());
  assert.equal(request.init?.method, method);
  assert.equal(new Headers(request.init?.headers).get('authorization'), 'Bearer test-token');
}

describe('Vercel', () => {
  it('requires a token at client creation, not import', () => {
    assert.throws(() => createVercelApi({}), /VERCEL_TOKEN/);
    assert.throws(() => createVercelApi({ VERCEL_TOKEN: ' ' }), /VERCEL_TOKEN/);
  });

  it('lists projects with team scope and metadata only', async () => {
    const { tools, requests } = collectTools([{ body: { projects: [{
      id: 'prj_1', name: 'app', framework: 'nextjs', latestDeployments: [{ url: 'app.test' }], secret: 'excluded',
    }] } }]);
    const result = await tools.get('vercel_list_projects')!.call({});
    check(requests[0]!, '/v9/projects');
    assert.deepEqual(payload(result), [{ id: 'prj_1', name: 'app', framework: 'nextjs', latestDeployment: 'app.test' }]);
  });

  it('works without team scope', async () => {
    const { tools, requests } = collectTools([{ body: { projects: [] } }], { VERCEL_TOKEN: 'test-token' });
    assert.deepEqual(payload(await tools.get('vercel_list_projects')!.call({})), []);
    check(requests[0]!, '/v9/projects', 'GET', false);
  });

  it('lists deployments with bounded limit, ISO time and first-line commit', async () => {
    const d = { uid: 'dpl_1', url: 'app.test', state: 'READY', createdAt: 0,
      meta: { githubCommitRef: 'main', githubCommitMessage: 'Subject' + NL + 'private body' } };
    const { tools, requests } = collectTools([
      { body: { deployments: [d] } }, { body: { deployments: [] } },
    ]);
    assert.deepEqual(payload(await tools.get('vercel_deployments')!.call({ projectId: 'prj_a-1' })), [
      { id: 'dpl_1', url: 'app.test', state: 'READY', branch: 'main', commit: 'Subject', createdAt: '1970-01-01T00:00:00.000Z' },
    ]);
    check(requests[0]!, '/v6/deployments?projectId=' + encodeURIComponent('prj_a-1') + '&limit=5');
    await tools.get('vercel_deployments')!.call({ projectId: 'prj_a-1', limit: 20 });
    check(requests[1]!, '/v6/deployments?projectId=prj_a-1&limit=20');
    for (const limit of [0, 21, 1.5]) {
      assert.equal((await tools.get('vercel_deployments')!.call({ projectId: 'prj_1', limit })).isError, true);
    }
    assert.equal(requests.length, 2);
  });

  it('gets deployment status with ISO times', async () => {
    const { tools, requests } = collectTools([{ body: { id: 'dpl_a-1', url: 'app.test', readyState: 'ERROR',
      errorMessage: 'Build failed', buildingAt: 0, ready: 1000 } }]);
    assert.deepEqual(payload(await tools.get('vercel_deploy_status')!.call({ deploymentId: 'dpl_a-1' })), {
      id: 'dpl_a-1', url: 'app.test', state: 'ERROR', errorMessage: 'Build failed',
      buildingAt: '1970-01-01T00:00:00.000Z', ready: '1970-01-01T00:00:01.000Z',
    });
    check(requests[0]!, '/v13/deployments/' + encodeURIComponent('dpl_a-1'));
  });

  it('never requests decrypted values or returns values even when present', async () => {
    const { tools, requests } = collectTools([{ body: { envs: [
      { key: 'API_KEY', target: ['production'], type: 'encrypted', id: 'env_1',
        value: 'secret-string', decrypted: 'secret-string', extra: 'secret-string' },
    ] } }]);
    const result = await tools.get('vercel_env_vars')!.call({ projectId: 'prj_a-1' });
    assert.deepEqual(payload(result), [{ key: 'API_KEY', target: ['production'], type: 'encrypted', id: 'env_1' }]);
    assert.ok(!JSON.stringify(result).includes('secret-string'));
    check(requests[0]!, '/v9/projects/' + encodeURIComponent('prj_a-1') + '/env');
    assert.equal(new URL(requests[0]!.url).searchParams.has('decrypt'), false);
  });

  it('looks up project name and target before requesting redeploy', async () => {
    for (const target of ['production', undefined]) {
      const { tools, requests } = collectTools([
        { body: { id: 'dpl_1', name: 'app', target } },
        { body: { id: 'dpl_2', url: 'new.test', readyState: 'QUEUED', unused: 'excluded' } },
      ]);
      assert.deepEqual(payload(await tools.get('vercel_redeploy')!.call({ deploymentId: 'dpl_1' })), {
        id: 'dpl_2', url: 'new.test', state: 'QUEUED',
      });
      check(requests[0]!, '/v13/deployments/dpl_1');
      check(requests[1]!, '/v13/deployments?forceNew=1', 'POST');
      assert.deepEqual(JSON.parse(String(requests[1]!.init?.body)), {
        deploymentId: 'dpl_1', name: 'app', ...(target ? { target } : {}),
      });
      assert.equal(new Headers(requests[1]!.init?.headers).get('content-type'), 'application/json');
    }
  });

  it('validates all IDs before requests and marks tools for approval', async () => {
    const { tools, requests } = collectTools([]);
    for (const [name, tool] of tools) {
      const acts = name === 'vercel_redeploy' || name === 'vercel_delete_deployment';
      assert.equal(tool.config.annotations?.readOnlyHint, !acts, name);
      if (acts) assert.equal(tool.config.annotations?.destructiveHint, true);
      if (name === 'vercel_list_projects') continue;
      for (const id of ['', 'a/b', 'a%2Fb', 'a b', 'a' + NL, 'a'.repeat(101)]) {
        assert.equal((await tool.call({ projectId: id, deploymentId: id })).isError, true, name);
      }
    }
    assert.equal(requests.length, 0);
  });

  it('returns an error on non-2xx without relaying the upstream body', async () => {
    const { tools } = collectTools([{ status: 401, body: { message: 'private detail' } }]);
    const result = await tools.get('vercel_list_projects')!.call({});
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /401/);
    assert.ok(!JSON.stringify(result).includes('private detail'));
  });
});

describe('Vercel previews (part 2, feature 85)', () => {
  it('lists preview deployments with their pull request', async () => {
    const { tools, requests } = collectTools([{ body: { deployments: [
      { uid: 'dpl_1', url: 'a.vercel.app', state: 'READY', target: null, createdAt: 1, meta: { githubCommitRef: 'feat', githubPrId: '42', githubOrg: 'acme', githubRepo: 'shop' } },
      { uid: 'dpl_2', url: 'b.vercel.app', state: 'READY', target: 'production', createdAt: 2 },
    ] } }]);
    const data = payload(await tools.get('vercel_list_previews')!.call({ projectId: 'prj_1' })) as Array<Record<string, unknown>>;
    assert.equal(data.length, 1);
    assert.equal(data[0]!.pr, 42);
    assert.equal(data[0]!.repository, 'acme/shop');
    assert.ok(requests[0]!.url.includes('target=preview'));
  });

  it('deletes a preview deployment and refuses a production one', async () => {
    const ok = collectTools([{ body: { url: 'a.vercel.app', target: null } }, { body: {} }]);
    payload(await ok.tools.get('vercel_delete_deployment')!.call({ deploymentId: 'dpl_1' }));
    check(ok.requests[1]!, '/v13/deployments/dpl_1', 'DELETE');
    const prod = collectTools([{ body: { url: 'b.vercel.app', target: 'production' } }]);
    const result = await prod.tools.get('vercel_delete_deployment')!.call({ deploymentId: 'dpl_2' });
    assert.equal(result.isError, true);
    assert.equal(prod.requests.length, 1);
    assert.equal(ok.tools.get('vercel_delete_deployment')!.config.annotations?.destructiveHint, true);
  });
});
