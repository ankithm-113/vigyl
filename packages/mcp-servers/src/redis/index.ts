#!/usr/bin/env node
/**
 * Redis MCP server (feature 82), over a minimal RESP client (resp.ts).
 *
 * Read: INFO, DBSIZE, SCAN, TYPE, TTL, GET of small strings, and KEYS only on
 * a small database. Write: SET and EXPIRE. Destructive: DEL and FLUSHDB of the
 * configured database. CONFIG, MODULE, EVAL, SCRIPT, FUNCTION, DEBUG and the
 * rest are refused by the client itself.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { printable } from '../shared/http-json';
import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import {
  RedisClientError,
  RespError,
  parseInfo,
  parseRedisUrl,
  redisCall,
  type RedisTarget,
  type RespValue,
  type SocketFactory,
} from './resp';

const SERVER_NAME = 'vigyl-redis';
const VERSION = SERVER_VERSION;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  redis_info: 'read',
  redis_dbsize: 'read',
  redis_scan: 'read',
  redis_keys: 'read',
  redis_type: 'read',
  redis_ttl: 'read',
  redis_get: 'read',
  redis_set: 'write',
  redis_expire: 'write',
  redis_del: 'destructive',
  redis_flushdb: 'destructive',
});

export const MAX_VALUE_BYTES = 64 * 1024;
export const KEYS_MAX_DBSIZE = 1000;
export const MAX_SCAN_KEYS = 1000;
export const INFO_SECTIONS = ['server', 'clients', 'memory', 'persistence', 'stats', 'replication', 'cpu', 'keyspace'] as const;

export interface RedisApi {
  /** The configured target, or the reason there is none. */
  target(): RedisTarget;
  call(commands: ReadonlyArray<readonly string[]>): Promise<RespValue[]>;
}

export function createRedisApi(env: Record<string, string | undefined> = process.env, socket?: SocketFactory): RedisApi {
  let parsed: RedisTarget | undefined;
  let problem: string | undefined;
  try {
    parsed = parseRedisUrl(env.REDIS_URL, env);
  } catch (error) {
    problem = (error as Error).message;
  }
  return {
    target: () => {
      if (!parsed) throw new RedisClientError(problem ?? 'REDIS_URL is not set.');
      return parsed;
    },
    call: (commands) => {
      if (!parsed) return Promise.reject(new RedisClientError(problem ?? 'REDIS_URL is not set.'));
      return redisCall(parsed, commands, socket ? { socket } : {});
    },
  };
}

const keySchema = z.string().min(1).max(1024).refine(printable, 'keys must be printable text');

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof RedisClientError ? error.message : 'The Redis call failed.');
}

/** A RESP error reply as our own sentence: the server's text can carry key names, so only its code word is kept. */
function replyError(value: RespValue): string | undefined {
  if (!(value instanceof RespError)) return undefined;
  const code = value.message.split(' ')[0] ?? 'ERR';
  if (code === 'WRONGTYPE') return 'That key holds a different type.';
  if (code === 'NOPERM' || code === 'NOAUTH') return 'The Redis user is not allowed to do that.';
  if (code === 'READONLY') return 'This Redis is a read-only replica.';
  return 'Redis refused the command (' + code.slice(0, 20) + ').';
}

export function registerRedisTools(server: McpServer, api: RedisApi): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  const one = async (command: readonly string[]): Promise<RespValue> => (await api.call([command]))[0] ?? null;

  registerTool('redis_info', {
    title: 'Redis INFO',
    description: 'Server INFO for one section (' + INFO_SECTIONS.join(', ') + '), parsed. Read-only.',
    inputSchema: { section: z.enum(INFO_SECTIONS).optional().describe('Default: server.') },
  }, async (raw: never) => {
    const args = raw as { section?: string };
    try {
      const reply = await one(['INFO', args.section ?? 'server']);
      const bad = replyError(reply);
      if (bad) return errorResult(bad);
      return dataResult('redis info', parseInfo(String(reply ?? '')));
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_dbsize', {
    title: 'Keys in the database',
    description: 'DBSIZE of the configured database. Read-only.',
    inputSchema: {},
  }, async () => {
    try {
      const reply = await one(['DBSIZE']);
      return replyError(reply) ? errorResult(replyError(reply)!) : dataResult('redis dbsize', { db: api.target().db, keys: reply });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_scan', {
    title: 'Scan keys',
    description: 'SCAN with an optional MATCH pattern, up to ' + MAX_SCAN_KEYS + ' keys. Never blocks the server the way KEYS does. Read-only.',
    inputSchema: {
      match: z.string().min(1).max(200).refine(printable).optional().describe('Glob, e.g. session:*'),
      limit: z.number().int().min(1).max(MAX_SCAN_KEYS).optional().describe('Keys to return (default 100).'),
      cursor: z.string().regex(new RegExp('^[0-9]{1,20}$')).optional().describe('Continue from a previous cursor.'),
    },
  }, async (raw: never) => {
    const args = raw as { match?: string; limit?: number; cursor?: string };
    const limit = args.limit ?? 100;
    let cursor = args.cursor ?? '0';
    const keys: string[] = [];
    try {
      for (let round = 0; round < 50; round += 1) {
        const command = ['SCAN', cursor, ...(args.match ? ['MATCH', args.match] : []), 'COUNT', '200'];
        const reply = await one(command);
        const bad = replyError(reply);
        if (bad) return errorResult(bad);
        if (!Array.isArray(reply) || reply.length !== 2 || !Array.isArray(reply[1])) return errorResult('Unexpected SCAN reply.');
        cursor = String(reply[0]);
        for (const key of reply[1]) if (typeof key === 'string' && keys.length < limit) keys.push(key);
        if (cursor === '0' || keys.length >= limit) break;
      }
      return dataResult('redis keys', { keys, cursor, complete: cursor === '0' });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_keys', {
    title: 'List keys (small databases only)',
    description: 'KEYS with a pattern, only when the database has at most ' + KEYS_MAX_DBSIZE + ' keys: KEYS blocks the server while it runs. Use redis_scan otherwise. Read-only.',
    inputSchema: { pattern: z.string().min(1).max(200).refine(printable) },
  }, async (raw: never) => {
    const args = raw as { pattern: string };
    try {
      const size = await one(['DBSIZE']);
      if (typeof size !== 'number') return errorResult('Could not read DBSIZE.');
      if (size > KEYS_MAX_DBSIZE) return errorResult('KEYS is refused on a database with ' + size + ' keys (over ' + KEYS_MAX_DBSIZE + '): it blocks the server. Use redis_scan.');
      const reply = await one(['KEYS', args.pattern]);
      const bad = replyError(reply);
      if (bad) return errorResult(bad);
      return dataResult('redis keys', { keys: Array.isArray(reply) ? reply.slice(0, KEYS_MAX_DBSIZE) : [] });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_type', {
    title: 'Type of a key',
    description: 'TYPE of one key. Read-only.',
    inputSchema: { key: keySchema },
  }, async (raw: never) => {
    try {
      const reply = await one(['TYPE', (raw as { key: string }).key]);
      return replyError(reply) ? errorResult(replyError(reply)!) : dataResult('redis type', { type: reply });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_ttl', {
    title: 'Time to live of a key',
    description: 'TTL in seconds (-1 no expiry, -2 no such key). Read-only.',
    inputSchema: { key: keySchema },
  }, async (raw: never) => {
    try {
      const reply = await one(['TTL', (raw as { key: string }).key]);
      return replyError(reply) ? errorResult(replyError(reply)!) : dataResult('redis ttl', { ttl: reply });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_get', {
    title: 'Get a small string value',
    description: 'GET a string key of at most ' + MAX_VALUE_BYTES / 1024 + ' KB (checked with STRLEN first). Read-only.',
    inputSchema: { key: keySchema },
  }, async (raw: never) => {
    const key = (raw as { key: string }).key;
    try {
      const [type, length] = await api.call([['TYPE', key], ['STRLEN', key]]);
      if (type === 'none') return errorResult('No such key.');
      if (type !== 'string') return errorResult('That key holds a ' + String(type) + ', not a string.');
      if (typeof length !== 'number' || length > MAX_VALUE_BYTES) return errorResult('That value is ' + String(length) + ' bytes, over the ' + MAX_VALUE_BYTES + ' byte limit.');
      const value = await one(['GET', key]);
      return replyError(value) ? errorResult(replyError(value)!) : dataResult('redis value', { key, value });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_set', {
    title: 'Set a string value',
    description: 'SET a key to a string (at most ' + MAX_VALUE_BYTES / 1024 + ' KB), optionally with a TTL. Requires approval.',
    inputSchema: {
      key: keySchema,
      value: z.string().max(MAX_VALUE_BYTES),
      ttl_seconds: z.number().int().min(1).max(10 * 365 * 86_400).optional(),
    },
  }, async (raw: never) => {
    const args = raw as { key: string; value: string; ttl_seconds?: number };
    if (Buffer.byteLength(args.value, 'utf8') > MAX_VALUE_BYTES) return errorResult('That value is too large.');
    try {
      const reply = await one(['SET', args.key, args.value, ...(args.ttl_seconds ? ['EX', String(args.ttl_seconds)] : [])]);
      return replyError(reply) ? errorResult(replyError(reply)!) : dataResult('redis set', { key: args.key, ok: reply === 'OK' });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_expire', {
    title: 'Set a key to expire',
    description: 'EXPIRE a key after the given seconds. Requires approval.',
    inputSchema: { key: keySchema, seconds: z.number().int().min(1).max(10 * 365 * 86_400) },
  }, async (raw: never) => {
    const args = raw as { key: string; seconds: number };
    try {
      const reply = await one(['EXPIRE', args.key, String(args.seconds)]);
      return replyError(reply) ? errorResult(replyError(reply)!) : dataResult('redis expire', { key: args.key, set: reply === 1 });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_del', {
    title: 'Delete keys',
    description: 'DEL up to 100 named keys (no patterns). DESTRUCTIVE. Requires approval.',
    inputSchema: { keys: z.array(keySchema).min(1).max(100) },
  }, async (raw: never) => {
    const args = raw as { keys: string[] };
    try {
      const reply = await one(['DEL', ...args.keys]);
      return replyError(reply) ? errorResult(replyError(reply)!) : dataResult('redis del', { deleted: reply });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('redis_flushdb', {
    title: 'Empty the configured database',
    description: 'FLUSHDB of the database in REDIS_URL only (never FLUSHALL). confirm_db must be that database number. DESTRUCTIVE. Requires approval.',
    inputSchema: { confirm_db: z.number().int().min(0).describe('The database number being emptied, shown in the approval.') },
  }, async (raw: never) => {
    const args = raw as { confirm_db: number };
    try {
      const target = api.target();
      if (args.confirm_db !== target.db) return errorResult('confirm_db is ' + args.confirm_db + ' but the configured database is ' + target.db + '; nothing was deleted.');
      const reply = await one(['FLUSHDB']);
      return replyError(reply) ? errorResult(replyError(reply)!) : dataResult('redis flushdb', { db: target.db, ok: reply === 'OK' });
    } catch (error) {
      return failure(error);
    }
  });
}

async function main(): Promise<void> {
  const api = createRedisApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerRedisTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + String.fromCharCode(10));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + String.fromCharCode(10));
    process.exit(1);
  });
}
