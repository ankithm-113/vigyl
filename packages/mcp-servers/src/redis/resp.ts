/**
 * A minimal RESP2 client over node:net / node:tls (feature 82).
 *
 * No driver: Redis's wire protocol is small enough to speak directly, which
 * keeps the dependency list as it is. Bounded on every side: one connection
 * per call, a timeout, a reply size cap, an array length cap and a nesting
 * cap. Only the commands in ALLOWED are ever sent; CONFIG, MODULE, EVAL,
 * SCRIPT, FUNCTION, DEBUG and friends are refused here, before a byte leaves,
 * whatever the caller asks for.
 */
import * as net from 'node:net';
import * as tls from 'node:tls';

const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);
const CRLF = CR + LF;

export type RespValue = string | number | null | RespValue[] | RespError;

export class RespError {
  constructor(readonly message: string) {}
}

export class RedisClientError extends Error {}

export const RESP_TIMEOUT_MS = 10_000;
export const RESP_MAX_REPLY_BYTES = 1024 * 1024;
export const RESP_MAX_ARRAY = 10_000;
export const RESP_MAX_DEPTH = 4;

/** The only commands this client will send. */
export const ALLOWED = new Set([
  'AUTH', 'SELECT', 'PING', 'INFO', 'DBSIZE', 'SCAN', 'TYPE', 'TTL', 'PTTL', 'STRLEN', 'GET', 'SET', 'EXPIRE', 'DEL', 'FLUSHDB', 'KEYS', 'QUIT',
]);

/** Refused with a reason, so the message says why rather than just "unknown". */
export const REFUSED: Readonly<Record<string, string>> = {
  CONFIG: 'CONFIG changes or reveals server settings',
  MODULE: 'MODULE loads native code into the server',
  EVAL: 'EVAL runs a script on the server',
  EVALSHA: 'EVALSHA runs a script on the server',
  EVAL_RO: 'EVAL_RO runs a script on the server',
  EVALSHA_RO: 'EVALSHA_RO runs a script on the server',
  FCALL: 'FCALL runs a function on the server',
  FUNCTION: 'FUNCTION loads code into the server',
  SCRIPT: 'SCRIPT manages server-side scripts',
  DEBUG: 'DEBUG can crash or stall the server',
  SHUTDOWN: 'SHUTDOWN stops the server',
  FLUSHALL: 'FLUSHALL empties every database; only FLUSHDB of the configured one is offered',
  MIGRATE: 'MIGRATE moves keys to another server',
  REPLICAOF: 'REPLICAOF changes replication',
  SLAVEOF: 'SLAVEOF changes replication',
  ACL: 'ACL changes users and permissions',
  CLIENT: 'CLIENT can kill other connections',
  MONITOR: "MONITOR streams every command, including other clients' data",
  SYNC: 'SYNC streams the whole dataset',
  PSYNC: 'PSYNC streams the whole dataset',
};

/** Encode one command as a RESP array of bulk strings. */
export function encodeCommand(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from('*' + args.length + CRLF)];
  for (const arg of args) {
    const bytes = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from('$' + bytes.length + CRLF), bytes, Buffer.from(CRLF));
  }
  return Buffer.concat(parts);
}

/** Parse one reply from the start of `buffer`: the value and the bytes used, or undefined when more bytes are needed. Throws on a malformed or over-limit reply. */
export function parseReply(buffer: Buffer, offset = 0, depth = 0): { value: RespValue; end: number } | undefined {
  if (depth > RESP_MAX_DEPTH) throw new RedisClientError('The Redis reply is nested too deeply.');
  if (offset >= buffer.length) return undefined;
  const lineEnd = buffer.indexOf(CRLF, offset);
  if (lineEnd === -1) {
    if (buffer.length - offset > 64 * 1024) throw new RedisClientError('The Redis reply has an over-long line.');
    return undefined;
  }
  const type = String.fromCharCode(buffer[offset]!);
  const line = buffer.toString('utf8', offset + 1, lineEnd);
  const after = lineEnd + 2;
  switch (type) {
    case '+':
      return { value: line, end: after };
    case '-':
      return { value: new RespError(line), end: after };
    case ':': {
      const n = Number(line);
      if (!Number.isFinite(n)) throw new RedisClientError('The Redis reply has a bad integer.');
      return { value: n, end: after };
    }
    case '$': {
      const length = Number(line);
      if (!Number.isInteger(length) || length < -1) throw new RedisClientError('The Redis reply has a bad length.');
      if (length === -1) return { value: null, end: after };
      if (length > RESP_MAX_REPLY_BYTES) throw new RedisClientError('The Redis value is larger than ' + RESP_MAX_REPLY_BYTES + ' bytes.');
      if (buffer.length < after + length + 2) return undefined;
      return { value: buffer.toString('utf8', after, after + length), end: after + length + 2 };
    }
    case '*': {
      const count = Number(line);
      if (!Number.isInteger(count) || count < -1) throw new RedisClientError('The Redis reply has a bad array length.');
      if (count === -1) return { value: null, end: after };
      if (count > RESP_MAX_ARRAY) throw new RedisClientError('The Redis reply has more than ' + RESP_MAX_ARRAY + ' items.');
      const items: RespValue[] = [];
      let cursor = after;
      for (let i = 0; i < count; i += 1) {
        const item = parseReply(buffer, cursor, depth + 1);
        if (item === undefined) return undefined;
        items.push(item.value);
        cursor = item.end;
      }
      return { value: items, end: cursor };
    }
    default:
      throw new RedisClientError('The server did not answer in the Redis protocol.');
  }
}

export interface RedisTarget {
  host: string;
  port: number;
  tls: boolean;
  username?: string;
  password?: string;
  db: number;
}

const LOOPBACK = ['127.0.0.1', '::1', '[::1]'];

/** Read REDIS_URL. Plain redis:// only to the loopback address unless VIGYL_REDIS_ALLOW_PLAINTEXT=true. Messages never contain the value. */
export function parseRedisUrl(raw: string | undefined, env: Record<string, string | undefined> = {}): RedisTarget {
  if (raw === undefined || raw.trim() === '') throw new RedisClientError('REDIS_URL is not set. It should be a rediss:// URL.');
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RedisClientError('REDIS_URL is not a valid URL.');
  }
  const secure = url.protocol === 'rediss:';
  if (!secure && url.protocol !== 'redis:') throw new RedisClientError('REDIS_URL must start with rediss:// (or redis://).');
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (host === '') throw new RedisClientError('REDIS_URL names no host.');
  if (!secure && !LOOPBACK.includes(host) && env.VIGYL_REDIS_ALLOW_PLAINTEXT !== 'true') {
    throw new RedisClientError('REDIS_URL must use rediss:// (TLS); plain redis:// is allowed only to 127.0.0.1 and ::1, or with VIGYL_REDIS_ALLOW_PLAINTEXT=true.');
  }
  const port = url.port === '' ? 6379 : Number(url.port);
  const dbText = url.pathname.replace(new RegExp('^/'), '');
  const db = dbText === '' ? 0 : Number(dbText);
  if (!Number.isInteger(db) || db < 0 || db > 15000) throw new RedisClientError('REDIS_URL has a database number that is not one.');
  const password = url.password !== '' ? decodeURIComponent(url.password) : env.REDIS_PASSWORD || undefined;
  const username = url.username !== '' ? decodeURIComponent(url.username) : undefined;
  return { host, port, tls: secure, db, ...(username !== undefined ? { username } : {}), ...(password !== undefined ? { password } : {}) };
}

export type SocketFactory = (target: RedisTarget) => net.Socket;

export const defaultSocket: SocketFactory = (target) =>
  target.tls ? tls.connect({ host: target.host, port: target.port, servername: net.isIP(target.host) ? undefined : target.host }) : net.connect({ host: target.host, port: target.port });

export function refusal(command: string): string | undefined {
  const name = command.toUpperCase();
  if (REFUSED[name] !== undefined) return name + ' is refused: ' + REFUSED[name] + '.';
  if (!ALLOWED.has(name)) return name + ' is not a command Vigyl sends.';
  return undefined;
}

/**
 * Open a connection, authenticate, select the database, run the commands in
 * order, close. Every command is checked against ALLOWED first.
 */
export async function redisCall(
  target: RedisTarget,
  commands: ReadonlyArray<readonly string[]>,
  options: { socket?: SocketFactory; timeoutMs?: number } = {},
): Promise<RespValue[]> {
  const all: string[][] = [];
  if (target.password !== undefined) all.push(target.username !== undefined ? ['AUTH', target.username, target.password] : ['AUTH', target.password]);
  if (target.db !== 0) all.push(['SELECT', String(target.db)]);
  for (const command of commands) all.push([...command]);
  for (const command of all) {
    const why = refusal(command[0] ?? '');
    if (why !== undefined) throw new RedisClientError(why);
  }
  const prefix = all.length - commands.length;
  const timeoutMs = options.timeoutMs ?? RESP_TIMEOUT_MS;

  return new Promise<RespValue[]>((resolve, reject) => {
    const socket = (options.socket ?? defaultSocket)(target);
    let buffer = Buffer.alloc(0);
    const replies: RespValue[] = [];
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(replies.slice(prefix));
    };
    const timer = setTimeout(() => finish(new RedisClientError('Redis did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.')), timeoutMs);
    socket.on('error', () => finish(new RedisClientError('Could not reach Redis.')));
    socket.on('close', () => finish(new RedisClientError('Redis closed the connection.')));
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > RESP_MAX_REPLY_BYTES + 64 * 1024) {
        finish(new RedisClientError('The Redis reply was too large.'));
        return;
      }
      try {
        for (;;) {
          const parsed = parseReply(buffer);
          if (parsed === undefined) break;
          buffer = buffer.subarray(parsed.end);
          if (parsed.value instanceof RespError && replies.length < prefix) {
            finish(new RedisClientError(replies.length === 0 && target.password !== undefined ? 'Redis rejected the credentials.' : 'Redis refused to select the database.'));
            return;
          }
          replies.push(parsed.value);
          if (replies.length === all.length) {
            finish();
            return;
          }
        }
      } catch (error) {
        finish(error instanceof Error ? error : new RedisClientError('Bad Redis reply.'));
      }
    });
    socket.write(Buffer.concat(all.map(encodeCommand)));
  });
}

/** INFO text as { section: { key: value } }. */
export function parseInfo(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let section = 'info';
  for (const rawLine of text.split(LF)) {
    const line = rawLine.endsWith(CR) ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('# ')) {
      section = line.slice(2).trim().toLowerCase();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    (out[section] ??= {})[line.slice(0, colon)] = line.slice(colon + 1);
  }
  return out;
}
