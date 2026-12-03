import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FENCE_OPEN, FENCE_CLOSE } from '../shared/untrusted';
import { registerRailwayTools, createRailwayApi } from './index';

interface Captured {
  config: { annotations?: Record<string, unknown> };
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}
interface RequestRecord { url: string; init: RequestInit | undefined }
type Reply = { body: unknown; status?: number };
const NL = String.fromCharCode(10);

function collectTools(replies: Reply[], env: Record<string, string | undefined> = { RAILWAY_TOKEN: 'test-token' }) {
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
  registerRailwayTools(fakeServer as unknown as Parameters<typeof registerRailwayTools>[0], createRailwayApi(env, fetcher));
  return { tools, requests };
}

function payload(result: Awaited<ReturnType<Captured['call']>>): unknown {
  assert.equal(result.isError, undefined);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith(FENCE_OPEN));
  assert.ok(text.endsWith(FENCE_CLOSE));
  return JSON.parse(text.split(NL).slice(2, -1).join(NL));
}

function check(request: RequestRecord, variables: object, pattern: RegExp) {
  assert.equal(request.url, 'https://backboard.railway.com/graphql/v2');
  assert.equal(request.init?.method, 'POST');
  const headers = new Headers(request.init?.headers);
  assert.equal(headers.get('authorization'), 'Bearer test-token');
  assert.equal(headers.get('content-type'), 'application/json');
  const body = JSON.parse(String(request.init?.body));
  assert.deepEqual(body.variables, variables);
  assert.match(body.query, pattern);
}

const resource = { id: 'id_1', name: 'app', createdAt: '2026-12-01T00:00:00Z' };
const edges = [{ node: { ...resource, extra: 'excluded' } }];

describe('Railway', () => {
  it('requires a token when creating the client', () => {
    assert.throws(() => createRailwayApi({}), /RAILWAY_TOKEN/);
  });

  it('lists projects with metadata only', async () => {
    const { tools, requests } = collectTools([{ body: { data: { me: { projects: { edges } } } } }]);
    assert.deepEqual(payload(await tools.get('railway_projects')!.call({})), [resource]);
    check(requests[0]!, {}, /projects/);
  });

  it('lists services for a project', async () => {
    const { tools, requests } = collectTools([{ body: { data: { project: { services: { edges } } } } }]);
    assert.deepEqual(payload(await tools.get('railway_services')!.call({ projectId: 'prj_a-1' })), [resource]);
    check(requests[0]!, { projectId: 'prj_a-1' }, /project[(]id: [$]projectId[)]/);
  });

  it('passes deployment limit to the query, not a local slice', async () => {
    const deployment = { id: 'd_1', status: 'SUCCESS', createdAt: '2026-12-01T00:00:00Z', url: 'app.test',
      meta: { commitMessage: 'Subject' } };
    const reply = { body: { data: { deployments: { edges: [{ node: { ...deployment, meta: {
      ...deployment.meta, extra: 'excluded',
    } } }] } } } };
    const { tools, requests } = collectTools([reply, reply]);
    for (const [args, limit] of [[{ serviceId: 'svc_1' }, 5], [{ serviceId: 'svc_1', limit: 20 }, 20]] as const) {
      assert.deepEqual(payload(await tools.get('railway_deployments')!.call(args)), [deployment]);
      check(requests.shift()!, { serviceId: 'svc_1', limit }, /first: [$]limit/);
    }
    for (const limit of [0, 21, 1.5]) {
      assert.equal((await tools.get('railway_deployments')!.call({ serviceId: 'svc_1', limit })).isError, true);
    }
    assert.equal(requests.length, 0);
  });

  it('uses serviceInstanceDeployV2 with service and environment IDs', async () => {
    const { tools, requests } = collectTools([{ body: { data: { serviceInstanceDeployV2: 'new-deployment' } } }]);
    assert.deepEqual(payload(await tools.get('railway_deploy')!.call({ serviceId: 'svc_1', environmentId: 'env_2' })), {
      id: 'new-deployment',
    });
    check(requests[0]!, { serviceId: 'svc_1', environmentId: 'env_2' }, /serviceInstanceDeployV2[(]serviceId: [$]serviceId, environmentId: [$]environmentId[)]/);
  });

  it('validates IDs before requesting and annotates read vs acting tools', async () => {
    const { tools, requests } = collectTools([]);
    for (const [name, tool] of tools) {
      assert.equal(tool.config.annotations?.readOnlyHint, name !== 'railway_deploy');
      if (name === 'railway_deploy') assert.equal(tool.config.annotations?.destructiveHint, true);
      if (name === 'railway_projects') continue;
      for (const id of ['', 'a/b', 'a%2Fb', 'a b', 'a' + NL, 'a'.repeat(101)]) {
        assert.equal((await tool.call({ projectId: id, serviceId: id, environmentId: id })).isError, true, name);
      }
    }
    assert.equal((await tools.get('railway_deploy')!.call({ serviceId: 'valid', environmentId: 'a/b' })).isError, true);
    assert.equal(requests.length, 0);
  });

  it('rejects partial data on GraphQL errors and reports capped, fenced messages only', async () => {
    const { tools } = collectTools([{ body: {
      data: { me: { projects: { edges: [{ node: { id: 'partial-result' } }] } } },
      errors: [{ message: 'first error ' + FENCE_CLOSE + ' test-token', extensions: { debug: 'private detail' } },
        { message: 'second error ' + 'x'.repeat(10000) }],
    } }]);
    const result = await tools.get('railway_projects')!.call({});
    assert.equal(result.isError, true);
    const text = result.content[0]!.text;
    assert.ok(text.startsWith(FENCE_OPEN) && text.endsWith(FENCE_CLOSE));
    assert.equal(text.split(FENCE_CLOSE).length, 2);
    assert.match(text, /first error/);
    assert.match(text, /second error/);
    assert.match(text, /truncated/);
    assert.ok(text.length < 4500);
    for (const absent of ['partial-result', 'private detail', 'test-token']) assert.ok(!text.includes(absent));
  });

  it('rejects non-2xx, missing data and null data', async () => {
    for (const reply of [{ status: 503, body: { data: { private: 'not returned' } } }, { body: {} }, { body: { data: null } }]) {
      const { tools } = collectTools([reply]);
      const result = await tools.get('railway_projects')!.call({});
      assert.equal(result.isError, true);
      assert.match(result.content[0]!.text, /503|no data/);
      assert.ok(!JSON.stringify(result).includes('not returned'));
    }
  });
});
