#!/usr/bin/env node
/**
 * Vector database MCP server (part 3 feature 185): Pinecone, Qdrant, Weaviate
 * and pgvector behind one set of tools. Each tool takes `backend`; a backend
 * that is not configured says which variable to set.
 *
 *   vectordb_backends         read         which backends are configured (names only)
 *   vectordb_list             read         indexes / collections / classes / vector indexes
 *   vectordb_health           read         status, size, fullness, indexing state
 *   vectordb_probe            read         one timed nearest-neighbour query (counts only)
 *   vectordb_backups          read         backups or snapshots
 *   vectordb_create_snapshot  write        a backup or snapshot
 *   vectordb_delete           destructive  delete an index, collection or class (pgvector: a vector index)
 *
 * Rules that matter:
 * - Pinecone's data plane lives at a per-index host the control plane names.
 *   The API key goes there only when that host is under pinecone.io: a reply
 *   cannot send the key anywhere else.
 * - Qdrant and Weaviate are self-hosted or cloud: https, or plain http only to
 *   a private IP with <PREFIX>_ALLOW_PRIVATE_HTTP=true (shared/self-hosted.ts).
 * - pgvector reads run inside BEGIN TRANSACTION READ ONLY (the database
 *   server's runReadOnly), which Postgres enforces; the only statement run
 *   outside one is the approved DROP INDEX, and only after a read-only check
 *   that the index is an hnsw or ivfflat index.
 * - A probe returns how many results came back and how long it took, never the
 *   vectors or their metadata.
 * - A delete needs `confirm` to repeat the name.
 */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, bool, createJsonApi, num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { createSelfHostedApi, privateHttpAllowed, selfHostedUrl } from '../shared/self-hosted';
import { dataResult } from '../shared/untrusted';
import { createPool, describeDatabaseError, runReadOnly } from '../database/index';
import type { DatabasePool } from '../database/index';

const SERVER_NAME = 'vigyl-vectordb';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  vectordb_backends: 'read',
  vectordb_list: 'read',
  vectordb_health: 'read',
  vectordb_probe: 'read',
  vectordb_backups: 'read',
  vectordb_create_snapshot: 'write',
  vectordb_delete: 'destructive',
});

export const BACKENDS = ['pinecone', 'qdrant', 'weaviate', 'pgvector'] as const;
export type Backend = (typeof BACKENDS)[number];

/** The Pinecone API version this server was written against (docs/AI-OPS-STATUS.md). */
/** Pinned: 2026-10 moved dimension, metric and spec under schema and deployment; this server reads the 2025-10 shape. */
export const PINECONE_API_VERSION = '2025-10';
export const PINECONE_CONTROL = 'https://api.pinecone.io';
export const MAX_ITEMS = 100;
export const WEAVIATE_BACKUP_STORES = ['filesystem', 's3', 'gcs', 'azure'] as const;

const PINECONE_HOST = new RegExp('^[a-z0-9]([a-z0-9-]*[a-z0-9])?([.][a-z0-9]([a-z0-9-]*[a-z0-9])?)*[.]pinecone[.]io$');
const PINECONE_NAME = new RegExp('^[a-z0-9]([a-z0-9-]{0,43}[a-z0-9])?$');
const QDRANT_NAME = new RegExp('^[A-Za-z0-9_-]{1,255}$');
const WEAVIATE_CLASS = new RegExp('^[A-Z][A-Za-z0-9_]{0,254}$');
const PG_IDENT = new RegExp('^[A-Za-z_][A-Za-z0-9_]{0,62}$');
const LABEL = new RegExp('^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$');

/** True when a Pinecone index host may receive the API key. */
export function isPineconeHost(host: string): boolean {
  return host.length <= 253 && PINECONE_HOST.test(host) && !host.includes('..');
}

export interface VectorDeps {
  pinecone: JsonApi;
  /** The data-plane client for one index host (already checked by isPineconeHost). */
  pineconeData: (host: string) => JsonApi;
  qdrant: JsonApi;
  weaviate: JsonApi;
  /** The pgvector pool, made on first use; undefined when no URL is set. */
  pg: () => Promise<DatabasePool> | undefined;
  configured: Record<Backend, boolean>;
  weaviateStore: string;
  now?: () => number;
}

export interface VectorHooks {
  pinecone?: TestHooks;
  pineconeData?: TestHooks;
  qdrant?: TestHooks;
  weaviate?: TestHooks;
  pool?: DatabasePool;
}

function missing(name: string): JsonApi {
  const fail = (async () => {
    throw new VendorError(name);
  }) as unknown as JsonApi;
  return Object.assign(fail, { redact: (v: string) => v, vendor: 'vector database' });
}

export function createVectorDeps(env: Record<string, string | undefined> = process.env, hooks: VectorHooks = {}): VectorDeps {
  const pineKey = env.PINECONE_API_KEY?.trim() ?? '';
  const pineHeaders = { 'Api-Key': pineKey, 'X-Pinecone-API-Version': PINECONE_API_VERSION };
  const pineCreds = [{ name: 'PINECONE_API_KEY', value: pineKey }];
  const pinecone = createJsonApi({ vendor: 'Pinecone', base: PINECONE_CONTROL, credentials: pineCreds, headers: pineHeaders, authHint: 'Check PINECONE_API_KEY.', ...(hooks.pinecone ? { hooks: hooks.pinecone } : {}) });
  const pineconeData = (host: string): JsonApi => {
    if (!isPineconeHost(host)) return missing('Pinecone named an index host outside pinecone.io; the API key was not sent.');
    return createJsonApi({ vendor: 'Pinecone', base: 'https://' + host, credentials: pineCreds, headers: pineHeaders, authHint: 'Check PINECONE_API_KEY.', ...(hooks.pineconeData ? { hooks: hooks.pineconeData } : {}) });
  };

  const selfHosted = (prefix: 'QDRANT' | 'WEAVIATE', vendor: string, header: (key: string) => Record<string, string>, h?: TestHooks): JsonApi => {
    const key = env[prefix + '_API_KEY']?.trim() ?? '';
    const url = selfHostedUrl(prefix + '_URL', env[prefix + '_URL'], privateHttpAllowed(env, prefix + '_ALLOW_PRIVATE_HTTP'), prefix + '_ALLOW_PRIVATE_HTTP');
    return createSelfHostedApi({
      vendor,
      url,
      credentials: key ? [{ name: prefix + '_API_KEY', value: key }] : [],
      headers: key ? header(key) : {},
      authHint: 'Check ' + prefix + '_API_KEY.',
      ...(h ? { hooks: h } : {}),
    });
  };
  const qdrant = selfHosted('QDRANT', 'Qdrant', (key) => ({ 'api-key': key }), hooks.qdrant);
  const weaviate = selfHosted('WEAVIATE', 'Weaviate', (key) => ({ Authorization: 'Bearer ' + key }), hooks.weaviate);

  const pgUrl = env.PGVECTOR_DATABASE_URL?.trim() || '';
  let pool: Promise<DatabasePool> | undefined;
  const pg = (): Promise<DatabasePool> | undefined => {
    if (hooks.pool) return Promise.resolve(hooks.pool);
    if (!pgUrl) return undefined;
    pool = pool ?? createPool({ DATABASE_URL: pgUrl });
    return pool;
  };
  const store = (env.WEAVIATE_BACKUP_BACKEND?.trim() || 'filesystem').toLowerCase();
  return {
    pinecone,
    pineconeData,
    qdrant,
    weaviate,
    pg,
    configured: {
      pinecone: pineKey !== '',
      qdrant: (env.QDRANT_URL?.trim() ?? '') !== '',
      weaviate: (env.WEAVIATE_URL?.trim() ?? '') !== '',
      pgvector: pgUrl !== '' || hooks.pool !== undefined,
    },
    weaviateStore: (WEAVIATE_BACKUP_STORES as readonly string[]).includes(store) ? store : 'filesystem',
  };
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Obj;
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const enc = encodeURIComponent;

/** Check a name for its backend; the message says what is allowed. */
export function nameProblem(backend: Backend, name: string): string | undefined {
  switch (backend) {
    case 'pinecone': return PINECONE_NAME.test(name) ? undefined : 'A Pinecone index name is lowercase letters, digits and -, up to 45 characters.';
    case 'qdrant': return QDRANT_NAME.test(name) ? undefined : 'A Qdrant collection name is letters, digits, _ and -.';
    case 'weaviate': return WEAVIATE_CLASS.test(name) ? undefined : 'A Weaviate class name starts with a capital letter, then letters, digits and _.';
    case 'pgvector': return pgName(name) === undefined ? 'A pgvector name is table or schema.table (or an index name), letters, digits and _.' : undefined;
  }
}

/** "table" or "schema.table" as [schema, name]; undefined when not a plain identifier. */
export function pgName(name: string): [string, string] | undefined {
  const parts = name.split('.');
  if (parts.length > 2 || parts.some((p) => !PG_IDENT.test(p))) return undefined;
  return parts.length === 2 ? [parts[0]!, parts[1]!] : ['public', parts[0]!];
}

const quote = (ident: string): string => '"' + ident + '"';

/** Every pgvector index (hnsw or ivfflat) with its table, column, size and validity. */
export const PG_INDEXES_SQL = [
  'SELECT n.nspname AS schema, t.relname AS table_name, i.relname AS index_name, am.amname AS method,',
  ' pg_relation_size(i.oid) AS index_bytes, x.indisvalid AS valid, t.reltuples::bigint AS row_estimate',
  ' FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid',
  ' JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_am am ON am.oid = i.relam',
  " WHERE am.amname IN ('hnsw', 'ivfflat') AND ($1::text IS NULL OR (n.nspname = $1 AND t.relname = $2))",
  ' ORDER BY 1, 2, 3 LIMIT 100',
].join('');

/** Every column of type vector, with its dimensions (atttypmod) and the table size. */
export const PG_COLUMNS_SQL = [
  'SELECT n.nspname AS schema, c.relname AS table_name, a.attname AS column_name, a.atttypmod AS dimensions,',
  ' c.reltuples::bigint AS row_estimate, pg_total_relation_size(c.oid) AS table_bytes',
  ' FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace',
  " JOIN pg_type ty ON ty.oid = a.atttypid WHERE ty.typname = 'vector' AND a.attnum > 0 AND NOT a.attisdropped",
  " AND c.relkind IN ('r', 'p') AND ($1::text IS NULL OR (n.nspname = $1 AND c.relname = $2))",
  ' ORDER BY 1, 2, 3 LIMIT 100',
].join('');

export const PG_EXTENSION_SQL = "SELECT extversion FROM pg_extension WHERE extname = 'vector'";

/** The schema of a vector index by name, for the delete check. */
export const PG_INDEX_BY_NAME_SQL = [
  'SELECT n.nspname AS schema, i.relname AS index_name, am.amname AS method FROM pg_class i',
  ' JOIN pg_namespace n ON n.oid = i.relnamespace JOIN pg_am am ON am.oid = i.relam',
  " WHERE i.relkind = 'i' AND n.nspname = $1 AND i.relname = $2",
].join('');

const toNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
};

const NUMERIC_COLUMNS: ReadonlySet<string> = new Set(['dimensions', 'row_estimate', 'table_bytes', 'index_bytes']);

function pgRows(rows: Array<Record<string, unknown>>, keys: string[]): Obj[] {
  return rows.slice(0, MAX_ITEMS).map((row) => {
    const out: Obj = {};
    for (const key of keys) {
      const v = row[key];
      // pg returns bigint as a string: sizes and counts are converted, names kept as text.
      out[key] = NUMERIC_COLUMNS.has(key) ? toNumber(v) ?? null : typeof v === 'string' ? v.slice(0, 200) : typeof v === 'boolean' ? v : null;
    }
    return out;
  });
}

const backend = z.enum(BACKENDS);
const name = z.string().min(1).max(255);

export function registerVectorDbTools(server: McpServer, deps: VectorDeps): void {
  const tool = toolRegistrar(server, 'vector database', TOOL_RISKS);
  const now = (): number => (deps.now ?? (() => performance.now()))();

  const need = (b: Backend): void => {
    if (deps.configured[b]) return;
    const hint: Record<Backend, string> = {
      pinecone: 'PINECONE_API_KEY is not set.',
      qdrant: 'QDRANT_URL is not set.',
      weaviate: 'WEAVIATE_URL is not set.',
      pgvector: 'PGVECTOR_DATABASE_URL is not set.',
    };
    throw new VendorError(hint[b]);
  };
  const checked = (b: Backend, n: string): void => {
    need(b);
    const problem = nameProblem(b, n);
    if (problem !== undefined) throw new VendorError(problem);
  };

  /** One pgvector read inside a read-only transaction; driver messages never reach the model. */
  const pgRead = async (sql: string, values: unknown[]): Promise<Array<Record<string, unknown>>> => {
    const pool = deps.pg();
    if (pool === undefined) throw new VendorError('PGVECTOR_DATABASE_URL is not set.');
    try {
      return (await runReadOnly(await pool, sql, values)).rows;
    } catch (error) {
      throw new VendorError(describeDatabaseError(error));
    }
  };

  const pineconeIndex = async (n: string): Promise<Obj> => obj(await deps.pinecone<unknown>('GET', '/indexes/' + enc(n)));

  tool('vectordb_backends', {
    title: 'Vector database backends',
    description: 'Which vector database backends are configured (Pinecone, Qdrant, Weaviate, pgvector). Never shows a URL or key.',
    schema: z.object({}),
    invalid: 'vectordb_backends takes no arguments.',
  }, async () => dataResult('vectordb backends', { backends: BACKENDS.map((b) => ({ backend: b, configured: deps.configured[b] })) }));

  tool('vectordb_list', {
    title: 'List vector indexes',
    description: 'List Pinecone indexes, Qdrant collections, Weaviate classes or pgvector columns and indexes, with their state.',
    schema: z.object({ backend }),
    invalid: 'backend is one of pinecone, qdrant, weaviate, pgvector.',
  }, async ({ backend: b }) => {
    need(b);
    if (b === 'pinecone') {
      const res = obj(await deps.pinecone<unknown>('GET', '/indexes'));
      const indexes = arr(res.indexes).slice(0, MAX_ITEMS).map((i) => {
        const o = obj(i);
        const status = obj(o.status);
        return {
          name: str(o.name, 64), dimension: num(o.dimension), metric: str(o.metric, 20), vector_type: str(o.vector_type, 20),
          ready: bool(status.ready), state: str(status.state, 40), deletion_protection: str(o.deletion_protection, 20),
          kind: 'serverless' in obj(o.spec) ? 'serverless' : 'pod' in obj(o.spec) ? 'pod' : 'byoc' in obj(o.spec) ? 'byoc' : undefined,
        };
      });
      return dataResult('pinecone indexes', { backend: b, indexes });
    }
    if (b === 'qdrant') {
      const res = obj(obj(await deps.qdrant<unknown>('GET', '/collections')).result);
      return dataResult('qdrant collections', { backend: b, collections: arr(res.collections).slice(0, MAX_ITEMS).map((c) => ({ name: str(obj(c).name, 255) })) });
    }
    if (b === 'weaviate') {
      const res = obj(await deps.weaviate<unknown>('GET', '/v1/schema'));
      const classes = arr(res.classes).slice(0, MAX_ITEMS).map((c) => {
        const o = obj(c);
        return { name: str(o.class, 255), vectorizer: str(o.vectorizer, 60), vector_index_type: str(o.vectorIndexType, 30) };
      });
      return dataResult('weaviate classes', { backend: b, classes });
    }
    const ext = await pgRead(PG_EXTENSION_SQL, []);
    const columns = await pgRead(PG_COLUMNS_SQL, [null, null]);
    const indexes = await pgRead(PG_INDEXES_SQL, [null, null]);
    return dataResult('pgvector objects', {
      backend: b,
      extension_version: str(ext[0]?.extversion, 20) ?? null,
      columns: pgRows(columns, ['schema', 'table_name', 'column_name', 'dimensions', 'row_estimate', 'table_bytes']),
      indexes: pgRows(indexes, ['schema', 'table_name', 'index_name', 'method', 'index_bytes', 'valid', 'row_estimate']),
    });
  });

  tool('vectordb_health', {
    title: 'Vector index health',
    description: 'Status and size of one index, collection or class: vector count, dimensions, fullness, indexing and optimizer state.',
    schema: z.object({ backend, name }),
    invalid: 'backend is one of pinecone, qdrant, weaviate, pgvector; name is the index, collection, class or table.',
  }, async ({ backend: b, name: n }) => {
    checked(b, n);
    if (b === 'pinecone') {
      const index = await pineconeIndex(n);
      const host = str(index.host, 253) ?? '';
      const status = obj(index.status);
      const stats = obj(await deps.pineconeData(host)<unknown>('POST', '/describe_index_stats', { body: {} }));
      const namespaces = Object.entries(obj(stats.namespaces))
        .map(([ns, v]) => ({ namespace: ns.slice(0, 64), vectors: num(obj(v).vectorCount) }))
        .sort((x, y) => (y.vectors ?? 0) - (x.vectors ?? 0));
      return dataResult('pinecone index health', {
        backend: b, name: n, ready: bool(status.ready), state: str(status.state, 40), dimension: num(stats.dimension) ?? num(index.dimension),
        metric: str(index.metric, 20), total_vectors: num(stats.totalVectorCount), index_fullness: num(stats.indexFullness),
        namespaces: namespaces.slice(0, 20), namespace_count: namespaces.length, deletion_protection: str(index.deletion_protection, 20),
      });
    }
    if (b === 'qdrant') {
      const r = obj(obj(await deps.qdrant<unknown>('GET', '/collections/' + enc(n))).result);
      const vectors = obj(obj(obj(r.config).params).vectors);
      const single = typeof vectors.size === 'number';
      return dataResult('qdrant collection health', {
        backend: b, name: n, status: str(r.status, 20),
        optimizer_status: typeof r.optimizer_status === 'string' ? r.optimizer_status.slice(0, 40) : 'error' in obj(r.optimizer_status) ? 'error: ' + (str(obj(r.optimizer_status).error, 200) ?? '') : undefined,
        points: num(r.points_count), indexed_vectors: num(r.indexed_vectors_count), segments: num(r.segments_count),
        vectors: single ? [{ name: '', size: num(vectors.size), distance: str(vectors.distance, 20) }]
          : Object.entries(vectors).slice(0, 20).map(([k, v]) => ({ name: k.slice(0, 64), size: num(obj(v).size), distance: str(obj(v).distance, 20) })),
      });
    }
    if (b === 'weaviate') {
      const nodes = obj(await deps.weaviate<unknown>('GET', '/v1/nodes', { query: { output: 'verbose' } }));
      const shards: Obj[] = [];
      const nodeViews = arr(nodes.nodes).slice(0, 50).map((node) => {
        const o = obj(node);
        for (const s of arr(o.shards)) {
          const shard = obj(s);
          if (shard.class === n && shards.length < MAX_ITEMS) {
            shards.push({ node: str(o.name, 100), shard: str(shard.name, 100), objects: num(shard.objectCount), indexing: str(shard.vectorIndexingStatus, 30), queue: num(shard.vectorQueueLength) });
          }
        }
        return { name: str(o.name, 100), status: str(o.status, 30), version: str(o.version, 30) };
      });
      const objects = shards.reduce((sum, s) => sum + ((s.objects as number | undefined) ?? 0), 0);
      return dataResult('weaviate class health', { backend: b, name: n, nodes: nodeViews, shards, objects, found: shards.length > 0 });
    }
    const [schema, table] = pgName(n)!;
    const columns = await pgRead(PG_COLUMNS_SQL, [schema, table]);
    const indexes = await pgRead(PG_INDEXES_SQL, [schema, table]);
    return dataResult('pgvector table health', {
      backend: b, name: schema + '.' + table, found: columns.length > 0,
      columns: pgRows(columns, ['column_name', 'dimensions', 'row_estimate', 'table_bytes']),
      indexes: pgRows(indexes, ['index_name', 'method', 'index_bytes', 'valid']),
      unindexed_columns: columns.length > 0 && indexes.length === 0,
    });
  });

  tool('vectordb_probe', {
    title: 'Timed probe query',
    description: 'Run one small nearest-neighbour query and time it. Returns the result count and the milliseconds, never vectors or metadata. pgvector needs column.',
    schema: z.object({ backend, name, top_k: z.number().int().min(1).max(10).default(1), namespace: z.string().max(64).optional(), column: z.string().max(63).optional() }),
    invalid: 'backend and name are required; top_k is 1-10; column is a pgvector column name.',
  }, async ({ backend: b, name: n, top_k, namespace, column }) => {
    checked(b, n);
    let results = 0;
    let elapsed = 0;
    let note: string | undefined;
    if (b === 'pinecone') {
      const index = await pineconeIndex(n);
      const dimension = num(index.dimension);
      if (dimension === undefined || dimension < 1 || dimension > 20_000) throw new VendorError('Pinecone did not report a dense dimension for ' + n + '; a probe needs one.');
      const data = deps.pineconeData(str(index.host, 253) ?? '');
      const vector = new Array<number>(dimension).fill(1 / Math.sqrt(dimension));
      const start = now();
      const res = obj(await data<unknown>('POST', '/query', { body: { vector, topK: top_k, includeValues: false, includeMetadata: false, ...(namespace ? { namespace } : {}) } }));
      elapsed = now() - start;
      results = arr(res.matches).length;
    } else if (b === 'qdrant') {
      const scroll = obj(obj(await deps.qdrant<unknown>('POST', '/collections/' + enc(n) + '/points/scroll', { body: { limit: 1, with_payload: false, with_vector: true } })).result);
      const vector = obj(arr(scroll.points)[0]).vector;
      if (vector === undefined) {
        note = 'the collection has no points; nothing to probe with';
      } else {
        const named = !Array.isArray(vector) && vector !== null && typeof vector === 'object';
        const using = named ? Object.keys(vector as Obj)[0] : undefined;
        const query = named ? (vector as Obj)[using!] : vector;
        const start = now();
        const res = obj(obj(await deps.qdrant<unknown>('POST', '/collections/' + enc(n) + '/points/query', { body: { query, limit: top_k, with_payload: false, with_vector: false, ...(using ? { using } : {}) } })).result);
        elapsed = now() - start;
        results = arr(res.points).length;
      }
    } else if (b === 'weaviate') {
      const query = '{ Get { ' + n + '(limit: ' + top_k + ') { _additional { id } } } }';
      const start = now();
      const res = obj(await deps.weaviate<unknown>('POST', '/v1/graphql', { body: { query } }));
      elapsed = now() - start;
      if (arr(res.errors).length > 0) throw new VendorError('Weaviate rejected the probe query for ' + n + '.');
      results = arr(obj(obj(res.data).Get)[n]).length;
      note = 'a plain fetch of ' + top_k + ' object(s): the time to answer, not a vector search';
    } else {
      if (column === undefined || !PG_IDENT.test(column)) throw new VendorError('A pgvector probe needs column: the vector column to search.');
      const [schema, table] = pgName(n)!;
      const rel = quote(schema) + '.' + quote(table);
      const col = quote(column);
      const sql = 'SELECT 1 AS hit FROM ' + rel + ' ORDER BY ' + col + ' <-> (SELECT ' + col + ' FROM ' + rel + ' WHERE ' + col + ' IS NOT NULL LIMIT 1) LIMIT $1';
      const start = now();
      const rows = await pgRead(sql, [top_k]);
      elapsed = now() - start;
      results = rows.length;
    }
    return dataResult('vectordb probe', { backend: b, name: n, top_k, results, latency_ms: Math.round(elapsed * 10) / 10, ...(note ? { note } : {}) });
  });

  tool('vectordb_backups', {
    title: 'Vector backups and snapshots',
    description: 'List Pinecone backups of an index, Qdrant snapshots of a collection, or Weaviate backups (WEAVIATE_BACKUP_BACKEND, default filesystem).',
    schema: z.object({ backend, name }),
    invalid: 'backend and name are required.',
  }, async ({ backend: b, name: n }) => {
    checked(b, n);
    if (b === 'pinecone') {
      const res = obj(await deps.pinecone<unknown>('GET', '/indexes/' + enc(n) + '/backups'));
      const backups = arr(res.data).slice(0, MAX_ITEMS).map((x) => {
        const o = obj(x);
        return { id: str(o.backup_id, 100), name: str(o.name, 100), status: str(o.status, 30), created_at: str(o.created_at, 40), records: num(o.record_count), bytes: num(o.size_bytes) };
      });
      return dataResult('pinecone backups', { backend: b, name: n, backups });
    }
    if (b === 'qdrant') {
      const res = obj(await deps.qdrant<unknown>('GET', '/collections/' + enc(n) + '/snapshots'));
      const snapshots = arr(res.result).slice(0, MAX_ITEMS).map((x) => {
        const o = obj(x);
        return { name: str(o.name, 200), created_at: str(o.creation_time, 40), bytes: num(o.size) };
      });
      return dataResult('qdrant snapshots', { backend: b, name: n, snapshots });
    }
    if (b === 'weaviate') {
      const res = await deps.weaviate<unknown>('GET', '/v1/backups/' + enc(deps.weaviateStore));
      const backups = arr(res).filter((x) => arr(obj(x).classes).includes(n)).slice(0, MAX_ITEMS).map((x) => {
        const o = obj(x);
        return { id: str(o.id, 100), status: str(o.status, 30), started_at: str(o.startedAt, 40), completed_at: str(o.completedAt, 40) };
      });
      return dataResult('weaviate backups', { backend: b, name: n, store: deps.weaviateStore, backups });
    }
    return dataResult('pgvector backups', { backend: b, name: n, backups: [], note: 'pgvector data lives in Postgres: list backups with the database server (db_snapshots).' });
  });

  tool('vectordb_create_snapshot', {
    title: 'Create a vector backup or snapshot',
    description: 'Start a Pinecone backup, a Qdrant snapshot or a Weaviate backup of one index, collection or class. Requires approval. Not for pgvector (use db_snapshot).',
    schema: z.object({ backend, name, label: z.string().max(64).optional() }),
    invalid: 'backend and name are required; label is lowercase letters, digits and -.',
  }, async ({ backend: b, name: n, label }) => {
    checked(b, n);
    if (label !== undefined && !LABEL.test(label)) throw new VendorError('label is lowercase letters, digits and -, up to 64 characters.');
    const id = label ?? 'vigyl-' + new Date().toISOString().slice(0, 19).toLowerCase().split(':').join('-');
    if (b === 'pinecone') {
      const res = obj(await deps.pinecone<unknown>('POST', '/indexes/' + enc(n) + '/backups', { body: { name: id, description: 'Created by Vigyl' } }));
      return dataResult('pinecone backup started', { backend: b, name: n, id: str(res.backup_id, 100), status: str(res.status, 30) });
    }
    if (b === 'qdrant') {
      const res = obj(obj(await deps.qdrant<unknown>('POST', '/collections/' + enc(n) + '/snapshots', { query: { wait: 'true' } })).result);
      return dataResult('qdrant snapshot created', { backend: b, name: n, snapshot: str(res.name, 200), bytes: num(res.size) });
    }
    if (b === 'weaviate') {
      const res = obj(await deps.weaviate<unknown>('POST', '/v1/backups/' + enc(deps.weaviateStore), { body: { id, include: [n] } }));
      return dataResult('weaviate backup started', { backend: b, name: n, id: str(res.id, 100), status: str(res.status, 30), store: deps.weaviateStore });
    }
    throw new VendorError('pgvector has no snapshot of its own: snapshot the database with db_snapshot (the database server).');
  });

  tool('vectordb_delete', {
    title: 'Delete a vector index, collection or class',
    description: 'Delete a Pinecone index, a Qdrant collection or a Weaviate class with all its vectors, or drop a pgvector index (hnsw or ivfflat; the rows stay). confirm must repeat the name. Destructive: approve it in the Vigyl app.',
    schema: z.object({ backend, name, confirm: z.string().max(255) }),
    invalid: 'backend, name and confirm are required.',
  }, async ({ backend: b, name: n, confirm }) => {
    checked(b, n);
    if (confirm !== n) throw new VendorError('confirm must repeat the name exactly; nothing was deleted.');
    if (b === 'pinecone') {
      const index = await pineconeIndex(n);
      if (index.deletion_protection === 'enabled') throw new VendorError('Deletion protection is on for ' + n + '; turn it off in Pinecone first. Nothing was deleted.');
      await deps.pinecone<unknown>('DELETE', '/indexes/' + enc(n));
      return dataResult('pinecone index deleted', { backend: b, name: n, deleted: true });
    }
    if (b === 'qdrant') {
      const res = obj(await deps.qdrant<unknown>('DELETE', '/collections/' + enc(n)));
      return dataResult('qdrant collection deleted', { backend: b, name: n, deleted: res.result === true });
    }
    if (b === 'weaviate') {
      await deps.weaviate<unknown>('DELETE', '/v1/schema/' + enc(n));
      return dataResult('weaviate class deleted', { backend: b, name: n, deleted: true });
    }
    const [schema, index] = pgName(n)!;
    const found = await pgRead(PG_INDEX_BY_NAME_SQL, [schema, index]);
    const method = str(found[0]?.method, 20);
    if (method !== 'hnsw' && method !== 'ivfflat') {
      throw new VendorError('No hnsw or ivfflat index named ' + schema + '.' + index + '. Only a vector index can be dropped here; tables are for the database server.');
    }
    const pool = deps.pg();
    if (pool === undefined) throw new VendorError('PGVECTOR_DATABASE_URL is not set.');
    try {
      await (await pool).query('DROP INDEX ' + quote(schema) + '.' + quote(index), []);
    } catch (error) {
      throw new VendorError(describeDatabaseError(error));
    }
    return dataResult('pgvector index dropped', { backend: b, name: schema + '.' + index, method, deleted: true, note: 'the rows are untouched; searches fall back to a full scan until the index is rebuilt' });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, SERVER_VERSION, (server) => registerVectorDbTools(server, createVectorDeps()));
}
