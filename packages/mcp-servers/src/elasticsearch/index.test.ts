import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import * as es from './index';

const NL = String.fromCharCode(10);

interface Seen {
  method: string;
  url: URL;
  body: string;
  headers: Record<string, string>;
}

function fakeFetch(reply: (seen: Seen) => unknown, status = 200): { fetcher: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetcher = (async (input: string, init: RequestInit = {}) => {
    const entry = { method: String(init.method), url: new URL(input), body: String(init.body ?? ''), headers: (init.headers ?? {}) as Record<string, string> };
    seen.push(entry);
    return new Response(JSON.stringify(reply(entry) ?? {}), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetcher, seen };
}

interface Tool {
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

function collect(register: (server: never, api: never) => void, api: unknown): Map<string, Tool> {
  const out = new Map<string, Tool>();
  register({ registerTool: (name: string, _c: unknown, call: Tool['call']) => out.set(name, { call }) } as never, api as never);
  return out;
}

const text = (r: { content: Array<{ text: string }> }): string => r.content.map((p) => p.text).join(NL);

describe('Elasticsearch / OpenSearch', () => {
  const env = { ELASTICSEARCH_URL: 'http://127.0.0.1:9200', ELASTICSEARCH_API_KEY: 'not-a-real-key' };

  it('tags reads and the destructive deletes', () => {
    assert.equal(es.TOOL_RISKS.es_search, 'read');
    assert.equal(es.TOOL_RISKS.es_delete_by_query, 'destructive');
    assert.equal(es.TOOL_RISKS.es_delete_index, 'destructive');
  });

  it('searches with a capped size and a timeout', async () => {
    const { fetcher, seen } = fakeFetch(() => ({ took: 3, hits: { total: { value: 1 }, hits: [{ _id: '1' }] } }));
    const tools = collect(es.registerElasticTools as never, es.createElasticApi(env, fetcher));
    const result = await tools.get('es_search')!.call({ index: 'logs-*', query: { match: { level: 'error' } }, size: 20 });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(seen[0]!.url.pathname, '/logs-*/_search');
    const body = JSON.parse(seen[0]!.body) as Record<string, unknown>;
    assert.equal(body.size, 20);
    assert.equal(body.timeout, '10s');
    assert.equal(seen[0]!.headers.Authorization, 'ApiKey not-a-real-key');
  });

  it('refuses scripts anywhere in a query', async () => {
    const { fetcher, seen } = fakeFetch(() => ({}));
    const tools = collect(es.registerElasticTools as never, es.createElasticApi(env, fetcher));
    const query = { bool: { filter: [{ script: { script: { source: 'doc.x.value > 1' } } }] } };
    assert.equal((await tools.get('es_search')!.call({ index: 'logs', query })).isError, true);
    assert.equal((await tools.get('es_count')!.call({ index: 'logs', query })).isError, true);
    assert.equal(seen.length, 0);
  });

  it('deletes only one concrete index, never a wildcard, list, _all or system index', async () => {
    for (const bad of ['logs-*', 'a,b', '_all', '.security', '-x']) assert.equal(es.isDeleteTarget(bad), false, bad);
    assert.equal(es.isDeleteTarget('logs-2026.12.01'), true);
    assert.equal(es.isSearchTarget('_all'), false);
    assert.equal(es.isSearchTarget('logs-*,metrics-*'), true);
    const { fetcher, seen } = fakeFetch(() => ({ acknowledged: true }));
    const tools = collect(es.registerElasticTools as never, es.createElasticApi(env, fetcher));
    const ok = await tools.get('es_delete_index')!.call({ index: 'logs-2026.12.01' });
    assert.equal(ok.isError, undefined, text(ok));
    assert.equal(seen[0]!.method, 'DELETE');
  });

  it('delete-by-query needs a real query and runs as a task', async () => {
    const { fetcher, seen } = fakeFetch(() => ({ task: 'node:1' }));
    const tools = collect(es.registerElasticTools as never, es.createElasticApi(env, fetcher));
    assert.equal((await tools.get('es_delete_by_query')!.call({ index: 'logs', query: { match_all: {} } })).isError, true);
    const ok = await tools.get('es_delete_by_query')!.call({ index: 'logs', query: { range: { '@timestamp': { lt: 'now-90d' } } } });
    assert.equal(ok.isError, undefined, text(ok));
    assert.equal(seen[0]!.url.searchParams.get('wait_for_completion'), 'false');
  });

  it('refuses two kinds of credentials at once', () => {
    assert.throws(() => es.createElasticApi({ ...env, ELASTICSEARCH_USERNAME: 'u' }));
  });
});
