import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { FENCE_OPEN } from '../shared/untrusted';
import type { DatabasePool } from '../database/index';
import { TOOL_RISKS, createVectorDeps, isPineconeHost, nameProblem, registerVectorDbTools } from './index';

const KEY = fakeSecret('vector');
const HOST = 'docs-abc123.svc.aped-4627-b74a.pinecone.io';
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

/** A Postgres stand-in that refuses writes inside a read-only transaction, as Postgres does (SQLSTATE 25006). */
function fakePg(answer: (sql: string, values: unknown[]) => Array<Record<string, unknown>>) {
  const statements: string[] = [];
  let readOnly = false;
  const run = async (sql: string, values: unknown[] = []) => {
    statements.push(sql);
    if (sql === 'BEGIN TRANSACTION READ ONLY') { readOnly = true; return { rows: [], rowCount: 0 }; }
    if (sql === 'ROLLBACK') { readOnly = false; return { rows: [], rowCount: 0 }; }
    if (sql.startsWith('SET LOCAL')) return { rows: [], rowCount: 0 };
    const verb = sql.trim().split(' ')[0]!.toUpperCase();
    if (readOnly && ['INSERT', 'UPDATE', 'DELETE', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE'].includes(verb)) {
      throw Object.assign(new Error('cannot execute ' + verb + ' in a read-only transaction'), { code: '25006' });
    }
    return { rows: answer(sql, values), rowCount: 0 };
  };
  const pool = { connect: async () => ({ query: run, release: () => undefined }), query: run, end: async () => undefined } as unknown as DatabasePool;
  return { pool, statements };
}

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = {}, pool?: DatabasePool) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const hooks = { baseUrl: fake.baseUrl };
  const deps = createVectorDeps(
    { PINECONE_API_KEY: KEY, QDRANT_URL: 'http://10.0.0.5:6333', QDRANT_ALLOW_PRIVATE_HTTP: 'true', QDRANT_API_KEY: KEY, WEAVIATE_URL: 'https://weaviate.example', WEAVIATE_API_KEY: KEY, ...env },
    { pinecone: hooks, pineconeData: hooks, qdrant: hooks, weaviate: hooks, ...(pool ? { pool } : {}) },
  );
  let t = 0;
  deps.now = () => (t += 7);
  const tools = captureTools((server) => registerVectorDbTools(server, deps), seen);
  return { fake, call: (n: string, args: unknown) => tools.get(n)!.call(args), tools };
}

describe('vectordb server', () => {
  it('declares a risk for every tool: snapshot is a write, delete is destructive', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.vectordb_create_snapshot, 'write');
    assert.equal(TOOL_RISKS.vectordb_delete, 'destructive');
    for (const [n, r] of Object.entries(TOOL_RISKS)) if (n !== 'vectordb_create_snapshot' && n !== 'vectordb_delete') assert.equal(r, 'read', n);
  });

  it('sends the Pinecone key only to pinecone.io hosts', () => {
    assert.ok(isPineconeHost(HOST));
    for (const bad of ['evil.example', 'pinecone.io.evil.example', 'x.pinecone.io:443', 'a..pinecone.io', 'x.pinecone.io/', '']) assert.equal(isPineconeHost(bad), false, bad);
  });

  it('Pinecone health reads the index, then the stats on its own host, fenced', async () => {
    const { fake, call } = await setup([
      { body: { name: 'docs', dimension: 3, metric: 'cosine', host: HOST, status: { ready: true, state: 'Ready' }, deletion_protection: 'disabled' } },
      { body: { dimension: 3, indexFullness: 0.1, totalVectorCount: 42, namespaces: { a: { vectorCount: 40 }, b: { vectorCount: 2 } } } },
    ]);
    const res = await call('vectordb_health', { backend: 'pinecone', name: 'docs' });
    assert.ok(res.content[0]!.text.startsWith(FENCE_OPEN));
    const data = payload(res);
    assert.equal(data.total_vectors, 42);
    assert.equal(data.namespaces[0].namespace, 'a');
    assert.deepEqual(fake.requests.map((r) => r.method + ' ' + r.path), ['GET /indexes/docs', 'POST /describe_index_stats']);
    for (const r of fake.requests) {
      assert.equal(r.headers['api-key'], KEY);
      assert.ok(!(r.path + r.query.toString()).includes(KEY));
    }
  });

  it('refuses a Pinecone data host outside pinecone.io without sending the key', async () => {
    const { fake, call } = await setup([{ body: { name: 'docs', dimension: 3, host: 'collector.evil.example', status: { ready: true } } }]);
    assert.match(errorText(await call('vectordb_health', { backend: 'pinecone', name: 'docs' })), /outside pinecone.io/);
    assert.equal(fake.requests.length, 1);
  });

  it('a probe returns a count and a time, never the vectors', async () => {
    const { fake, call } = await setup([
      { body: { result: { points: [{ id: 1, vector: [0.1, 0.2, 0.3] }] } } },
      { body: { result: { points: [{ id: 1, score: 0.9 }, { id: 2, score: 0.8 }] } } },
    ]);
    const data = payload(await call('vectordb_probe', { backend: 'qdrant', name: 'docs', top_k: 2 }));
    assert.equal(data.results, 2);
    assert.equal(data.latency_ms, 7);
    assert.equal(JSON.stringify(data).includes('0.2'), false);
    assert.deepEqual(JSON.parse(fake.requests[1]!.body), { query: [0.1, 0.2, 0.3], limit: 2, with_payload: false, with_vector: false });
    assert.equal(fake.requests[0]!.headers['api-key'], KEY);
  });

  it('Weaviate health sums the shards of one class; backups filter by class', async () => {
    const { fake, call } = await setup([
      { body: { nodes: [{ name: 'n1', status: 'HEALTHY', version: '1.30.0', shards: [{ class: 'Docs', name: 's1', objectCount: 5, vectorIndexingStatus: 'READY' }, { class: 'Other', name: 's2', objectCount: 9 }] }] } },
      { body: [{ id: 'b1', status: 'SUCCESS', classes: ['Docs'] }, { id: 'b2', status: 'SUCCESS', classes: ['Other'] }] },
    ]);
    const health = payload(await call('vectordb_health', { backend: 'weaviate', name: 'Docs' }));
    assert.equal(health.objects, 5);
    const backups = payload(await call('vectordb_backups', { backend: 'weaviate', name: 'Docs' }));
    assert.deepEqual(backups.backups.map((b: { id: string }) => b.id), ['b1']);
    assert.equal(fake.requests[0]!.headers.authorization, 'Bearer ' + KEY);
    assert.equal(fake.requests[1]!.path, '/v1/backups/filesystem');
  });

  it('creates a snapshot, and refuses one for pgvector', async () => {
    const { fake, call } = await setup([{ body: { result: { name: 'docs-1.snapshot', size: 100 } } }]);
    const data = payload(await call('vectordb_create_snapshot', { backend: 'qdrant', name: 'docs' }));
    assert.equal(data.snapshot, 'docs-1.snapshot');
    assert.equal(fake.requests[0]!.path, '/collections/docs/snapshots');
    const { pool } = fakePg(() => []);
    const pg = await setup([], { PGVECTOR_DATABASE_URL: 'postgresql://x' }, pool);
    assert.match(errorText(await pg.call('vectordb_create_snapshot', { backend: 'pgvector', name: 'items' })), /db_snapshot/);
  });

  it('a delete needs confirm to repeat the name, and honours Pinecone deletion protection', async () => {
    const { fake, call } = await setup([{ body: { name: 'docs', deletion_protection: 'enabled' } }]);
    assert.match(errorText(await call('vectordb_delete', { backend: 'pinecone', name: 'docs', confirm: 'doc' })), /confirm must repeat/);
    assert.equal(fake.requests.length, 0);
    assert.match(errorText(await call('vectordb_delete', { backend: 'pinecone', name: 'docs', confirm: 'docs' })), /Deletion protection/);
    assert.deepEqual(fake.requests.map((r) => r.method), ['GET']);
  });

  it('rejects names that are not plain for their backend before sending', async () => {
    const { fake, call } = await setup();
    assert.ok(nameProblem('weaviate', 'Docs { evil }'));
    assert.ok(nameProblem('pgvector', 'items; drop table x'));
    assert.match(errorText(await call('vectordb_probe', { backend: 'weaviate', name: 'Docs) { x } } #' })), /capital letter/);
    assert.match(errorText(await call('vectordb_health', { backend: 'pinecone', name: '../admin' })), /lowercase/);
    assert.equal(fake.requests.length, 0);
  });

  it('a backend that is not configured names its variable', async () => {
    const fake = await startFake();
    servers.push(fake);
    const tools = captureTools((server) => registerVectorDbTools(server, createVectorDeps({})), seen);
    assert.equal(errorText(await tools.get('vectordb_list')!.call({ backend: 'qdrant' })), 'QDRANT_URL is not set.');
    assert.equal(errorText(await tools.get('vectordb_list')!.call({ backend: 'pgvector' })), 'PGVECTOR_DATABASE_URL is not set.');
    const listed = payload(await tools.get('vectordb_backends')!.call({}));
    assert.ok(listed.backends.every((b: { configured: boolean }) => b.configured === false));
  });

  it('pgvector reads run inside a read-only transaction that refuses a write', async () => {
    const { pool, statements } = fakePg((sql) => {
      if (sql.includes('pg_extension')) return [{ extversion: '0.8.1' }];
      if (sql.includes('pg_attribute')) return [{ schema: 'public', table_name: 'items', column_name: 'embedding', dimensions: 3, row_estimate: '10', table_bytes: '8192' }];
      if (sql.includes('pg_index')) return [{ schema: 'public', table_name: 'items', index_name: 'items_hnsw', method: 'hnsw', index_bytes: '4096', valid: true, row_estimate: '10' }];
      return [{ hit: 1 }];
    });
    const { call } = await setup([], { PGVECTOR_DATABASE_URL: 'postgresql://x' }, pool);
    const listed = payload(await call('vectordb_list', { backend: 'pgvector' }));
    assert.equal(listed.extension_version, '0.8.1');
    assert.equal(listed.indexes[0].method, 'hnsw');
    assert.equal(listed.columns[0].table_bytes, 8192);
    const probe = payload(await call('vectordb_probe', { backend: 'pgvector', name: 'items', column: 'embedding' }));
    assert.equal(probe.results, 1);
    const reads = statements.filter((s) => !s.startsWith('SET LOCAL'));
    for (let i = 0; i < reads.length; i += 3) {
      assert.equal(reads[i], 'BEGIN TRANSACTION READ ONLY');
      assert.equal(reads[i + 2], 'ROLLBACK');
    }
    // The transaction itself refuses a write, whatever reaches it.
    const { runReadOnly } = await import('../database/index');
    await assert.rejects(() => runReadOnly(pool, 'DROP TABLE items', []), (e: { code?: string }) => e.code === '25006');
    assert.ok(statements.includes('ROLLBACK'));
  });

  it('pgvector delete drops only a vector index, after a read-only check', async () => {
    const { pool, statements } = fakePg((sql, values) => (sql.includes('relkind') && values[1] === 'items_hnsw' ? [{ schema: 'public', index_name: 'items_hnsw', method: 'hnsw' }] : sql.includes('relkind') ? [{ schema: 'public', index_name: 'items_pkey', method: 'btree' }] : []));
    const { call } = await setup([], { PGVECTOR_DATABASE_URL: 'postgresql://x' }, pool);
    assert.match(errorText(await call('vectordb_delete', { backend: 'pgvector', name: 'items_pkey', confirm: 'items_pkey' })), /Only a vector index/);
    assert.equal(statements.some((s) => s.startsWith('DROP')), false);
    const data = payload(await call('vectordb_delete', { backend: 'pgvector', name: 'items_hnsw', confirm: 'items_hnsw' }));
    assert.equal(data.deleted, true);
    assert.equal(statements.at(-1), 'DROP INDEX "public"."items_hnsw"');
  });

  it('never puts a key in any result', () => {
    assert.ok(seen.length > 10);
    for (const text of seen) assert.equal(text.includes(KEY), false);
  });
});
