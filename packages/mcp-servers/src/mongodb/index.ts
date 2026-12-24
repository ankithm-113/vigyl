#!/usr/bin/env node
/**
 * MongoDB MCP server (feature 82), on the official driver: its core is pure
 * JavaScript and its native parts (kerberos, snappy, zstd, client-side
 * encryption) are optional peer dependencies that are not installed. It is an
 * optional dependency of this package, so a missing driver is a clear message.
 * Version 6 is used because 7 and later need Node 20.19 or newer.
 *
 * MongoDB has no read-only transaction to lean on, so the boundary is the
 * operator's database user (give Vigyl a read role) plus what is refused
 * here: JavaScript operators ($where, $function, $accumulator) anywhere, and
 * the $out / $merge stages that write. Every read has maxTimeMS and a limit.
 * A delete is two steps, like the SQL servers: mongo_delete_preview counts,
 * mongo_delete_many (destructive) needs that preview's id and summary.
 */
import { createHash } from 'node:crypto';

import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import { PreviewStore, isPreviewId } from '../shared/workspace-cli';

const SERVER_NAME = 'vigyl-mongodb';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  mongo_collections: 'read',
  mongo_find: 'read',
  mongo_count: 'read',
  mongo_aggregate: 'read',
  mongo_delete_preview: 'read',
  mongo_delete_many: 'destructive',
});

export const MONGO_DEFAULT_LIMIT = 50;
export const MONGO_MAX_LIMIT = 500;
export const MONGO_MAX_TIME_MS = 10_000;
export const MONGO_PREVIEW_TTL_MS = 10 * 60_000;

/** What the tools need from a database; the driver implements it in createMongoApi, tests fake it. */
export interface MongoApi {
  collections(): Promise<string[]>;
  find(collection: string, filter: object, options: { projection?: object; sort?: object; limit: number; maxTimeMS: number }): Promise<unknown[]>;
  count(collection: string, filter: object, maxTimeMS: number): Promise<number>;
  aggregate(collection: string, pipeline: object[], maxTimeMS: number): Promise<unknown[]>;
  deleteMany(collection: string, filter: object): Promise<number>;
}

const COLLECTION = new RegExp('^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$');

export function isCollectionName(name: string): boolean {
  return COLLECTION.test(name) && !name.startsWith('system.');
}

const JS_OPERATORS = ['$where', '$function', '$accumulator'];
const WRITE_STAGES = ['$out', '$merge'];

/** The first refused operator anywhere in the value, or undefined. */
export function refusedOperator(value: unknown, stages = false, depth = 0): string | undefined {
  if (depth > 40) return 'nesting deeper than 40';
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = refusedOperator(item, stages, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (JS_OPERATORS.includes(key)) return key;
      if (stages && WRITE_STAGES.includes(key)) return key;
      const found = refusedOperator(inner, stages, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

export class MongoSetupError extends Error {}

export function describeMongoError(error: unknown): string {
  if (error instanceof MongoSetupError) return error.message;
  const name = (error as { name?: string }).name ?? '';
  const code = (error as { code?: number }).code;
  if (code === 50) return 'The query was stopped for running longer than ' + MONGO_MAX_TIME_MS / 1000 + ' seconds.';
  if (code === 13) return 'The MongoDB user is not allowed to do that.';
  if (code === 18) return 'MongoDB rejected the credentials.';
  if (name.includes('ServerSelection') || name.includes('Network')) return 'Could not reach MongoDB.';
  return 'The MongoDB call failed.';
}

/** The driver-backed api. The driver is loaded, and the connection made, on first use. */
export function createMongoApi(env: Record<string, string | undefined> = process.env): MongoApi {
  const url = env.MONGODB_URL?.trim() ?? '';
  type Db = {
    listCollections(filter: object, options: object): { toArray(): Promise<Array<{ name: string }>> };
    collection(name: string): {
      find(filter: object, options: object): { toArray(): Promise<unknown[]> };
      countDocuments(filter: object, options: object): Promise<number>;
      aggregate(pipeline: object[], options: object): { toArray(): Promise<unknown[]> };
      deleteMany(filter: object): Promise<{ deletedCount?: number }>;
    };
  };
  let db: Promise<Db> | undefined;
  const connect = (): Promise<Db> => {
    if (!url) return Promise.reject(new MongoSetupError('MONGODB_URL is not set. It should be a mongodb:// or mongodb+srv:// URL naming the database.'));
    if (!new RegExp('^mongodb([+]srv)?://').test(url)) return Promise.reject(new MongoSetupError('MONGODB_URL must be a mongodb:// or mongodb+srv:// URL.'));
    db ??= (async () => {
      let driver: { MongoClient: new (url: string, options: object) => { connect(): Promise<unknown>; db(): Db } };
      try {
        driver = (await import('mongodb')) as unknown as typeof driver;
      } catch {
        throw new MongoSetupError('The mongodb driver is not installed. It is an optional dependency of @vigylx/mcp-servers: reinstall without --omit=optional.');
      }
      const client = new driver.MongoClient(url, { maxPoolSize: 3, serverSelectionTimeoutMS: 10_000, appName: 'vigyl-mcp' });
      await client.connect();
      return client.db();
    })();
    db.catch(() => {
      db = undefined;
    });
    return db;
  };
  return {
    collections: async () => (await (await connect()).listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).slice(0, 1000),
    find: async (collection, filter, options) => (await connect()).collection(collection).find(filter, options).toArray(),
    count: async (collection, filter, maxTimeMS) => (await connect()).collection(collection).countDocuments(filter, { maxTimeMS }),
    aggregate: async (collection, pipeline, maxTimeMS) => (await connect()).collection(collection).aggregate(pipeline, { maxTimeMS, allowDiskUse: false }).toArray(),
    deleteMany: async (collection, filter) => (await (await connect()).collection(collection).deleteMany(filter)).deletedCount ?? 0,
  };
}

const filterSchema = z.record(z.string(), z.unknown());

function hash(collection: string, filter: object): string {
  return createHash('sha256').update(collection).update(String.fromCharCode(0)).update(JSON.stringify(filter)).digest('hex');
}

interface DeletePreview {
  hash: string;
  summary: string;
  count: number;
}

export function registerMongoTools(server: McpServer, api: MongoApi, now: () => number = Date.now): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);
  const previews = new PreviewStore<DeletePreview>(MONGO_PREVIEW_TTL_MS, now);

  const checkCollection = (name: string | undefined): string | undefined =>
    name !== undefined && isCollectionName(name) ? undefined : 'collection must be a collection name (not system.*).';

  registerTool('mongo_collections', {
    title: 'List collections',
    description: 'The collections in the database named in MONGODB_URL. Read-only.',
    inputSchema: {},
  }, async () => {
    try {
      return dataResult('collections', { collections: await api.collections() });
    } catch (error) {
      return errorResult(describeMongoError(error));
    }
  });

  registerTool('mongo_find', {
    title: 'Find documents',
    description: 'find() with a filter, optional projection and sort, at most ' + MONGO_MAX_LIMIT + ' documents and maxTimeMS ' + MONGO_MAX_TIME_MS +
      '. $where, $function and $accumulator are refused. Read-only.',
    inputSchema: {
      collection: z.string(),
      filter: filterSchema.optional(),
      projection: filterSchema.optional(),
      sort: filterSchema.optional(),
      limit: z.number().int().min(1).max(MONGO_MAX_LIMIT).optional(),
    },
  }, async (raw: never) => {
    const args = raw as { collection: string; filter?: object; projection?: object; sort?: object; limit?: number };
    const bad = checkCollection(args.collection);
    if (bad) return errorResult(bad);
    const op = refusedOperator([args.filter, args.projection, args.sort]);
    if (op) return errorResult(op + ' is refused: it runs JavaScript on the server.');
    try {
      const docs = await api.find(args.collection, args.filter ?? {}, {
        ...(args.projection ? { projection: args.projection } : {}),
        ...(args.sort ? { sort: args.sort } : {}),
        limit: args.limit ?? MONGO_DEFAULT_LIMIT,
        maxTimeMS: MONGO_MAX_TIME_MS,
      });
      return dataResult('documents', { returned: docs.length, documents: docs.slice(0, MONGO_MAX_LIMIT) });
    } catch (error) {
      return errorResult(describeMongoError(error));
    }
  });

  registerTool('mongo_count', {
    title: 'Count documents',
    description: 'countDocuments with a filter and maxTimeMS. Read-only.',
    inputSchema: { collection: z.string(), filter: filterSchema.optional() },
  }, async (raw: never) => {
    const args = raw as { collection: string; filter?: object };
    const bad = checkCollection(args.collection);
    if (bad) return errorResult(bad);
    const op = refusedOperator(args.filter);
    if (op) return errorResult(op + ' is refused: it runs JavaScript on the server.');
    try {
      return dataResult('count', { count: await api.count(args.collection, args.filter ?? {}, MONGO_MAX_TIME_MS) });
    } catch (error) {
      return errorResult(describeMongoError(error));
    }
  });

  registerTool('mongo_aggregate', {
    title: 'Run an aggregation',
    description: 'aggregate() with up to 20 stages; $out and $merge (they write) and JavaScript operators are refused; a $limit is appended. Read-only.',
    inputSchema: {
      collection: z.string(),
      pipeline: z.array(filterSchema).max(20),
      limit: z.number().int().min(1).max(MONGO_MAX_LIMIT).optional(),
    },
  }, async (raw: never) => {
    const args = raw as { collection: string; pipeline: object[]; limit?: number };
    const bad = checkCollection(args.collection);
    if (bad) return errorResult(bad);
    const op = refusedOperator(args.pipeline, true);
    if (op) return errorResult(op + ' is refused in a read-only aggregation.');
    const limit = args.limit ?? MONGO_DEFAULT_LIMIT;
    try {
      const docs = await api.aggregate(args.collection, [...args.pipeline, { $limit: limit }], MONGO_MAX_TIME_MS);
      return dataResult('aggregation', { returned: docs.length, documents: docs.slice(0, limit) });
    } catch (error) {
      return errorResult(describeMongoError(error));
    }
  });

  registerTool('mongo_delete_preview', {
    title: 'Preview a delete',
    description: 'Count what a delete with this filter would remove. Changes nothing. Returns preview_id and preview_summary for mongo_delete_many (within 10 minutes).',
    inputSchema: { collection: z.string(), filter: filterSchema },
  }, async (raw: never) => {
    const args = raw as { collection: string; filter: object };
    const bad = checkCollection(args.collection);
    if (bad) return errorResult(bad);
    if (!args.filter || Object.keys(args.filter).length === 0) return errorResult('An empty filter matches every document; it is refused.');
    const op = refusedOperator(args.filter);
    if (op) return errorResult(op + ' is refused.');
    try {
      const count = await api.count(args.collection, args.filter, MONGO_MAX_TIME_MS);
      const summary = 'delete ' + count + ' document' + (count === 1 ? '' : 's') + ' from ' + args.collection;
      const id = previews.put({ hash: hash(args.collection, args.filter), summary, count });
      return dataResult('delete preview', { preview_id: id, preview_summary: summary, matching: count });
    } catch (error) {
      return errorResult(describeMongoError(error));
    }
  });

  registerTool('mongo_delete_many', {
    title: 'Delete the previewed documents',
    description: 'deleteMany with the same collection and filter a mongo_delete_preview counted; preview_id and preview_summary must match. ' +
      'If more documents match now than the preview counted, nothing is deleted. DESTRUCTIVE. Requires approval.',
    inputSchema: { collection: z.string(), filter: filterSchema, preview_id: z.string(), preview_summary: z.string().max(1000) },
  }, async (raw: never) => {
    const args = raw as { collection: string; filter: object; preview_id: string; preview_summary: string };
    if (!isPreviewId(args.preview_id ?? '')) return errorResult('preview_id is not a preview id. Run mongo_delete_preview first.');
    const preview = previews.take(args.preview_id);
    if (!preview) return errorResult('No such preview (each is used once and lasts 10 minutes).');
    if (preview.hash !== hash(args.collection ?? '', args.filter ?? {})) return errorResult('The collection or filter differs from the preview; nothing was deleted.');
    if (preview.summary !== args.preview_summary) return errorResult('preview_summary does not match the preview; nothing was deleted.');
    try {
      const now = await api.count(args.collection, args.filter, MONGO_MAX_TIME_MS);
      if (now > preview.count) return errorResult(now + ' documents match now; the preview counted ' + preview.count + '. Nothing was deleted.');
      const deleted = await api.deleteMany(args.collection, args.filter);
      return dataResult('delete result', { deleted });
    } catch (error) {
      return errorResult(describeMongoError(error));
    }
  });
}

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerMongoTools(server, createMongoApi());
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + NL);
    process.exit(1);
  });
}
