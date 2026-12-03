import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FENCE_OPEN, FENCE_CLOSE } from '../shared/untrusted';
import { registerSupabaseTools, createSupabaseApi, readSupabaseConfig } from './index';

interface Captured {
  config: { annotations?: Record<string, unknown> };
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}
interface RequestRecord { url: string; init: RequestInit | undefined }
type Reply = { body: unknown; status?: number };
const NL = String.fromCharCode(10);

function collectTools(replies: Reply[], env: Record<string, string | undefined> = { SUPABASE_ACCESS_TOKEN: 'test-token', SUPABASE_PROJECT_REF: 'proj_a-1' }) {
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
  registerSupabaseTools(fakeServer as unknown as Parameters<typeof registerSupabaseTools>[0], createSupabaseApi(readSupabaseConfig(env), fetcher));
  return { tools, requests };
}

function payload(result: Awaited<ReturnType<Captured['call']>>): unknown {
  assert.equal(result.isError, undefined);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith(FENCE_OPEN));
  assert.ok(text.endsWith(FENCE_CLOSE));
  return JSON.parse(text.split(NL).slice(2, -1).join(NL));
}

function check(request: RequestRecord, path: string) {
  assert.equal(request.url, 'https://api.supabase.com/v1/projects/' + encodeURIComponent('proj_a-1') + path);
  assert.equal(request.init?.method, 'GET');
  assert.equal(new Headers(request.init?.headers).get('authorization'), 'Bearer test-token');
  assert.equal(request.init?.body, undefined);
}

describe('Supabase', () => {
  it('requires a token and project reference at startup, not import', () => {
    assert.throws(() => readSupabaseConfig({}), /SUPABASE_ACCESS_TOKEN/);
    assert.throws(() => readSupabaseConfig({ SUPABASE_ACCESS_TOKEN: 'token' }), /SUPABASE_PROJECT_REF/);
    assert.throws(() => readSupabaseConfig({ SUPABASE_PROJECT_REF: 'ref' }), /SUPABASE_ACCESS_TOKEN/);
    assert.throws(() => readSupabaseConfig({ SUPABASE_ACCESS_TOKEN: 'token', SUPABASE_PROJECT_REF: 'a/b' }), /Invalid SUPABASE_PROJECT_REF/);
  });

  it('returns health and usage, both fenced', async () => {
    const health = [{ name: 'db', healthy: true }];
    const usage = { requests: 10 };
    const { tools, requests } = collectTools([{ body: health }, { body: usage }]);
    assert.deepEqual(payload(await tools.get('supabase_project_health')!.call({})), { health, usage });
    check(requests[0]!, '/health');
    check(requests[1]!, '/usage');
  });

  it('reports unavailable usage on 404 without dropping health', async () => {
    const health = [{ name: 'db', healthy: true }];
    const { tools, requests } = collectTools([{ body: health }, { status: 404, body: { private: 'not returned' } }]);
    const result = await tools.get('supabase_project_health')!.call({});
    assert.deepEqual(payload(result), { health, note: 'Usage endpoint unavailable (HTTP 404).' });
    assert.ok(!JSON.stringify(result).includes('not returned'));
    check(requests[0]!, '/health');
    check(requests[1]!, '/usage');
  });

  it('does not silently hide other usage failures', async () => {
    const { tools } = collectTools([{ body: [] }, { status: 403, body: { private: 'not returned' } }]);
    const result = await tools.get('supabase_project_health')!.call({});
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /403/);
    assert.ok(!JSON.stringify(result).includes('not returned'));
  });

  it('lists only allow-listed function metadata', async () => {
    const f = { name: 'Function', slug: 'fn', status: 'ACTIVE', version: 2, updated_at: 1000 };
    const { tools, requests } = collectTools([{ body: [{ ...f, secret: 'excluded', source: 'excluded' }] }]);
    assert.deepEqual(payload(await tools.get('supabase_functions_list')!.call({})), [f]);
    check(requests[0]!, '/functions');
  });

  it('lists only allow-listed bucket metadata', async () => {
    const bucket = { id: 'images', name: 'images', public: false, created_at: '2026-12-01T00:00:00Z' };
    const { tools, requests } = collectTools([{ body: [{ ...bucket, owner: 'excluded', objects: 'excluded' }] }]);
    assert.deepEqual(payload(await tools.get('supabase_storage_buckets')!.call({})), [bucket]);
    check(requests[0]!, '/storage/buckets');
  });

  it('fences auth statistics and labels the unverified shape', async () => {
    const stats = [{ day: '2026-12-01', count: 5 }];
    const { tools, requests } = collectTools([{ body: stats }]);
    assert.deepEqual(payload(await tools.get('supabase_auth_stats')!.call({})), {
      note: 'Unverified API response shape.', stats,
    });
    check(requests[0]!, '/analytics/endpoints/usage.daily-active-users');
  });

  it('registers five read-only tools, supabase_db_query among them', () => {
    const { tools } = collectTools([]);
    assert.equal(tools.size, 5);
    for (const tool of tools.values()) assert.equal(tool.config.annotations?.readOnlyHint, true);
    assert.ok(tools.has('supabase_db_query'));
  });

  // The guide checked only that the text started with select or with.
  it('refuses a write hidden in a WITH clause without calling Supabase', async () => {
    const { tools, requests } = collectTools([]);
    const result = await tools.get('supabase_db_query')!.call({ sql: 'WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x' });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /Query refused/);
    assert.equal(requests.length, 0);
  });

  it('sends an accepted query wrapped as a capped subquery, with read_only', async () => {
    const { tools, requests } = collectTools([{ body: [{ count: 3 }] }]);
    const result = await tools.get('supabase_db_query')!.call({ sql: 'SELECT count(*) FROM users;' });
    assert.deepEqual(payload(result), [{ count: 3 }]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, 'https://api.supabase.com/v1/projects/' + encodeURIComponent('proj_a-1') + '/database/query');
    assert.equal(requests[0]!.init?.method, 'POST');
    const body = JSON.parse(String(requests[0]!.init?.body)) as { query: string; read_only: boolean };
    assert.equal(body.read_only, true);
    assert.equal(body.query, 'SELECT * FROM (' + NL + 'SELECT count(*) FROM users' + NL + ') AS vigyl_q LIMIT 1000');
  });

  it('reports a failed query without the database error text', async () => {
    const { tools } = collectTools([{ body: { message: 'relation secret_table does not exist' }, status: 400 }]);
    const result = await tools.get('supabase_db_query')!.call({ sql: 'SELECT * FROM secret_table' });
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0]!.text, /secret_table/);
  });
});
