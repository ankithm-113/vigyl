import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createFastlyApi, registerFastlyTools } from './index';

const TOKEN = fakeSecret('fastly');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = { FASTLY_API_TOKEN: TOKEN }) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const api = createFastlyApi(env, { baseUrl: fake.baseUrl });
  const tools = captureTools((server) => registerFastlyTools(server, api, () => NOW), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

describe('Fastly server', () => {
  it('uses the fixed host and declares risks', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.fastly_purge_all, 'destructive');
    assert.equal(TOOL_RISKS.fastly_purge_url, 'write');
    const rec = urlRecorder();
    await createFastlyApi({ FASTLY_API_TOKEN: TOKEN }, { fetcher: rec.fetcher })('GET', '/service');
    assert.equal(rec.urls[0], 'https://api.fastly.com/service');
  });

  it('names the missing token and sends nothing', async () => {
    const { fake, call } = await setup([], {});
    assert.equal(errorText(await call('fastly_services', {})), 'FASTLY_API_TOKEN is not set.');
    assert.equal(fake.requests.length, 0);
  });

  it('lists services with the key in the Fastly-Key header', async () => {
    const { fake, call } = await setup([{ body: [{ id: 'SU1Z0isxPaozGVKXdv0eY', name: 'www', type: 'vcl', version: 12, updated_at: '2026-12-01T00:00:00Z' }] }]);
    const data = payload(await call('fastly_services', {}));
    assert.equal(data[0].name, 'www');
    assert.equal(fake.requests[0]!.headers['fastly-key'], TOKEN);
    assert.ok(!fake.requests[0]!.query.toString().includes(TOKEN));
  });

  it('sums stats into request and error counts', async () => {
    const { fake, call } = await setup([{ body: { status: 'success', data: [
      { requests: 1000, errors: 20, status_4xx: 15, status_5xx: 5, hits: 900, miss: 100, bandwidth: 5000 },
      { requests: 500, errors: 10, status_4xx: 5, status_5xx: 5, hits: 400, miss: 100, bandwidth: 2000 },
    ] } }]);
    const data = payload(await call('fastly_stats', { service_id: 'abc123', hours: 2 }));
    assert.equal(fake.requests[0]!.path, '/stats/service/abc123');
    assert.equal(fake.requests[0]!.query.get('by'), 'hour');
    assert.equal(Number(fake.requests[0]!.query.get('to')) - Number(fake.requests[0]!.query.get('from')), 7200);
    assert.equal(data.requests, 1500);
    assert.equal(data.errors, 30);
    assert.equal(data.status_5xx, 10);
    assert.equal(data.hit_ratio, 0.8667);
    assert.equal(data.error_ratio, 0.02);
  });

  it('posts each purge to its endpoint', async () => {
    const { fake, call } = await setup([
      { body: { status: 'ok', id: 'p1' } }, { body: { status: 'ok', id: 'p2' } }, { body: { status: 'ok' } },
    ]);
    assert.equal(payload(await call('fastly_purge_url', { url: 'https://www.example.com/a/b.css' })).purge_id, 'p1');
    payload(await call('fastly_purge_key', { service_id: 'abc123', key: 'product-42' }));
    payload(await call('fastly_purge_all', { service_id: 'abc123' }));
    assert.deepEqual(fake.requests.map((r) => [r.method, r.path]), [
      ['POST', '/purge/www.example.com/a/b.css'],
      ['POST', '/service/abc123/purge/product-42'],
      ['POST', '/service/abc123/purge_all'],
    ]);
  });

  it('validates before sending', async () => {
    const { fake, call } = await setup();
    for (const url of ['www.example.com/x', 'https://e.com/x?y=1', 'https://u:p@e.com/', 'ftp://e.com/', 'https://e.com/a b']) {
      assert.equal((await call('fastly_purge_url', { url })).isError, true, url);
    }
    for (const key of ['', 'a/b', 'a b', 'x'.repeat(257)]) {
      assert.equal((await call('fastly_purge_key', { service_id: 'abc', key })).isError, true, key);
    }
    assert.equal((await call('fastly_purge_all', { service_id: '../x' })).isError, true);
    assert.equal((await call('fastly_stats', { service_id: 'abc', hours: 25 })).isError, true);
    assert.equal(fake.requests.length, 0);
  });

  it('never puts the token in a result', () => {
    assert.ok(seen.length > 8);
    for (const text of seen) assert.ok(!text.includes(TOKEN));
  });
});
