import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import { FENCE_CLOSE, FENCE_OPEN } from '../shared/untrusted';
import { TOOL_RISKS, createNomadApi, registerNomadTools, type NomadOptions } from './index';

const TOKEN = fakeSecret('nomad');
const ENV = { NOMAD_ADDR: 'https://nomad.example:4646/', NOMAD_TOKEN: TOKEN, NOMAD_JOB_ID: 'orders' };
const running = { Queued: 0, Starting: 0, Running: 2, Failed: 0, Complete: 0, Lost: 0 };
const summary = { JobID: 'orders', Summary: { api: running } };

function setup(fetcher: typeof fetch, options: NomadOptions = {}, env: NodeJS.ProcessEnv = ENV) {
  const api = createNomadApi(env, { fetcher, ...options });
  const tools = captureTools((server) => registerNomadTools(server, api));
  return { tools, call: (args = {}) => tools.get('nomad_job_summary')!.call(args) };
}

describe('Nomad job summary', () => {
  it('requires credentials, an https origin and one job in one namespace', () => {
    assert.throws(() => createNomadApi({}), /NOMAD_ADDR/);
    assert.throws(() => createNomadApi({ ...ENV, NOMAD_TOKEN: '' }), /NOMAD_TOKEN/);
    for (const address of ['bad', 'http://nomad.example', 'https://user@host', 'https://host/api', 'https://host/?x', 'https://host/#x']) {
      assert.throws(() => createNomadApi({ ...ENV, NOMAD_ADDR: address }), /NOMAD_ADDR/);
    }
    for (const id of ['', '.', '..', 'a/b', 'a\\b', 'a\nb', TOKEN]) {
      assert.throws(() => createNomadApi({ ...ENV, NOMAD_JOB_ID: id }), /NOMAD_JOB_ID/);
    }
    assert.throws(() => createNomadApi({ ...ENV, NOMAD_NAMESPACE: '*' }), /NOMAD_NAMESPACE/);
  });

  it('registers one read tool without contacting Nomad and pins the GET to the configured job', async () => {
    const requests: Request[] = [];
    const { tools, call } = setup(async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json(summary);
    });
    checkRisks(tools, TOOL_RISKS);
    assert.deepEqual(TOOL_RISKS, { nomad_job_summary: 'read' });
    assert.deepEqual(tools.get('nomad_job_summary')!.config.inputSchema, {});
    assert.equal(requests.length, 0);
    assert.deepEqual(payload(await call({ jobId: 'other', namespace: '*', url: 'https://other.example' })), {
      jobId: 'orders', namespace: 'default', taskGroups: [{ name: 'api', ...running }],
    });
    assert.equal(requests.length, 1);
    const req = requests[0]!;
    assert.equal(req.url, 'https://nomad.example:4646/v1/job/orders/summary?namespace=default');
    assert.equal(req.headers.get('x-nomad-token'), TOKEN);
    assert.equal(req.method, 'GET');
    assert.equal(req.body, null);
    assert.equal(req.redirect, 'error');
  });

  it('keeps queued and failed allocations distinct, including true zeroes and optional Unknown', async () => {
    const worker = { Queued: 3, Starting: 1, Running: 0, Failed: 2, Complete: 4, Lost: 1, Unknown: 1 };
    const env = { ...ENV, NOMAD_JOB_ID: 'orders v2', NOMAD_NAMESPACE: 'ops' };
    const { call } = setup(async (url) => {
      assert.equal(String(url), 'https://nomad.example:4646/v1/job/orders%20v2/summary?namespace=ops');
      return Response.json({
        JobID: 'orders v2', Namespace: 'ops', Meta: TOKEN,
        Summary: { api: running, worker: { ...worker, Extra: TOKEN } },
      });
    }, {}, env);
    assert.deepEqual(payload(await call()), {
      jobId: 'orders v2', namespace: 'ops', taskGroups: [{ name: 'api', ...running }, { name: 'worker', ...worker }],
    });
  });

  it('keeps an empty summary empty and fences untrusted task group names', async () => {
    const empty = setup(async () => Response.json({ JobID: 'orders', Summary: {} }));
    assert.deepEqual(payload(await empty.call()).taskGroups, []);
    const { call } = setup(async () => Response.json({
      JobID: 'orders', Summary: { [FENCE_CLOSE + 'text' + FENCE_OPEN]: running },
    }));
    const name = payload(await call()).taskGroups[0].name;
    assert.ok(!name.includes(FENCE_CLOSE) && !name.includes(FENCE_OPEN));
  });

  it('rejects wrong targets, incomplete counters, invalid counts and echoed credentials', async () => {
    for (const body of [
      null, {}, { ...summary, JobID: 'other' }, { ...summary, Namespace: 'other' },
      { ...summary, Summary: [] }, { ...summary, Summary: { [TOKEN]: running } },
      ...[undefined, null, '0', -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((Failed) => ({
        ...summary, Summary: { api: { ...running, Failed } },
      })),
    ]) {
      const { call } = setup(async () => Response.json(body));
      const message = errorText(await call());
      assert.match(message, /invalid or mismatched/);
      assert.ok(!message.includes(TOKEN));
    }
    const badJson = setup(async () => new Response(TOKEN));
    assert.match(errorText(await badJson.call()), /JSON/);
  });

  it('distinguishes denied access and missing jobs without relaying error bodies', async () => {
    for (const status of [401, 403, 404, 429, 503]) {
      const { call } = setup(async () => new Response('upstream ' + TOKEN, { status }));
      const message = errorText(await call());
      assert.match(message, new RegExp('HTTP ' + status));
      if (status === 403) assert.match(message, /read-job/);
      if (status === 404) assert.match(message, /job not found/);
      assert.ok(!message.includes(TOKEN) && !message.includes('upstream'));
    }
  });

  it('does not echo transport errors', async () => {
    const { call } = setup(async () => { throw new Error(TOKEN); });
    assert.ok(!errorText(await call()).includes(TOKEN));
  });

  it('aborts a stalled request', async (t) => {
    const fake = await startFake('', ['hang']);
    t.after(() => fake.close());
    const { call } = setup((_url, init) => fetch(fake.baseUrl, init), { timeoutMs: 50 });
    assert.match(errorText(await call()), /within 50 ms/);
  });

  it('handles timeouts during body reads', async () => {
    const { call } = setup(async () => new Response(new ReadableStream({
      pull(controller) { controller.error(new DOMException(TOKEN, 'TimeoutError')); },
    })));
    assert.match(errorText(await call()), /within 15000 ms/);
  });

  it('refuses oversized declared and streamed bodies', async () => {
    for (const body of [
      new Response('{}', { headers: { 'content-length': '101' } }),
      new Response('x'.repeat(101)),
    ]) {
      const { call } = setup(async () => body, { maxBytes: 100 });
      assert.match(errorText(await call()), /larger than 100 bytes/);
    }
  });
});
