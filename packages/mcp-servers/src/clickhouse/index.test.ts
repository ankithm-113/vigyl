import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import * as ch from './index';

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

describe('ClickHouse', () => {
  const env = { CLICKHOUSE_URL: 'http://127.0.0.1:8123', CLICKHOUSE_USER: 'reader', CLICKHOUSE_PASSWORD: 'not-a-real-pass' };

  it('tags reads and the destructive delete', () => {
    assert.equal(ch.TOOL_RISKS.ch_query, 'read');
    assert.equal(ch.TOOL_RISKS.ch_delete_rows, 'destructive');
  });

  it('reads with GET, readonly and a timeout, and caps rows by wrapping the query', async () => {
    const { fetcher, seen } = fakeFetch(() => ({ meta: [{ name: 'n', type: 'UInt64' }], data: Array.from({ length: 300 }, (_, n) => ({ n })) }));
    const tools = collect(ch.registerClickHouseTools as never, ch.createClickHouseApi(env, fetcher));
    const result = await tools.get('ch_query')!.call({ sql: 'SELECT number AS n FROM numbers(1000000) LIMIT 900000', limit: 50 });
    assert.equal(result.isError, undefined, text(result));
    const request = seen[0]!;
    assert.equal(request.method, 'GET');
    assert.equal(request.url.searchParams.get('readonly'), '2');
    assert.equal(request.url.searchParams.get('max_execution_time'), '10');
    assert.equal(request.url.searchParams.get('max_result_rows'), '51');
    const query = request.url.searchParams.get('query')!;
    assert.ok(query.startsWith('SELECT * FROM (SELECT number'), query);
    assert.ok(query.endsWith(') LIMIT 51 FORMAT JSON'), query);
    assert.equal(request.headers['X-ClickHouse-User'], 'reader');
    assert.ok(text(result).includes('"returned": 50'));
    assert.ok(text(result).includes('"truncated": true'));
  });

  it('refuses writes, several statements, SETTINGS and FORMAT before sending', async () => {
    const { fetcher, seen } = fakeFetch(() => ({}));
    const tools = collect(ch.registerClickHouseTools as never, ch.createClickHouseApi(env, fetcher));
    for (const sql of ['INSERT INTO t VALUES (1)', 'SELECT 1; DROP TABLE t', 'SELECT 1 SETTINGS readonly = 0', 'SELECT 1 FORMAT CSV', 'ALTER TABLE t DELETE WHERE 1']) {
      assert.equal((await tools.get('ch_query')!.call({ sql })).isError, true, sql);
    }
    assert.equal(seen.length, 0);
  });

  it('a delete is a POST mutation on one table; match-everything and smuggled statements are refused', async () => {
    const { fetcher, seen } = fakeFetch(() => ({}));
    const tools = collect(ch.registerClickHouseTools as never, ch.createClickHouseApi(env, fetcher));
    assert.equal((await tools.get('ch_delete_rows')!.call({ table: 'logs.events', where: '1 = 1' })).isError, true);
    assert.equal((await tools.get('ch_delete_rows')!.call({ table: 'logs.events', where: "day < '2026-01-01'; DROP TABLE x" })).isError, true);
    assert.equal(seen.length, 0);
    const ok = await tools.get('ch_delete_rows')!.call({ table: 'logs.events', where: "day < '2026-01-01'" });
    assert.equal(ok.isError, undefined, text(ok));
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url.searchParams.get('query'), "ALTER TABLE logs.events DELETE WHERE day < '2026-01-01'");
  });
});
