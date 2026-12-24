import { strict as assert } from 'node:assert';
import * as net from 'node:net';
import { after, before, describe, it } from 'node:test';

import { KEYS_MAX_DBSIZE, TOOL_RISKS, createRedisApi, registerRedisTools } from './index';
import { RespError, encodeCommand, parseInfo, parseRedisUrl, parseReply, redisCall, refusal } from './resp';

const CRLF = String.fromCharCode(13, 10);
const NL = String.fromCharCode(10);

function bulk(value: string | null): string {
  return value === null ? '$-1' + CRLF : '$' + Buffer.byteLength(value) + CRLF + value + CRLF;
}

/** A fake Redis that records commands and answers from a table. */
class FakeRedis {
  readonly received: string[][] = [];
  private server!: net.Server;
  port = 0;
  dbsize = 3;
  store = new Map<string, string>([['greeting', 'hello'], ['big', 'x'.repeat(70_000)]]);

  async start(): Promise<void> {
    this.server = net.createServer((socket) => {
      let buffer = Buffer.alloc(0);
      // The client closes as soon as it has its answers.
      socket.on('error', () => undefined);
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          const parsed = parseReply(buffer);
          if (!parsed) break;
          buffer = buffer.subarray(parsed.end);
          const command = (parsed.value as string[]).map(String);
          this.received.push(command);
          socket.write(this.answer(command));
        }
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private answer(command: string[]): string {
    const [name, ...args] = command;
    switch (name) {
      case 'AUTH':
        return args.at(-1) === 'right-pass' ? '+OK' + CRLF : '-WRONGPASS invalid username-password pair' + CRLF;
      case 'SELECT':
        return '+OK' + CRLF;
      case 'DBSIZE':
        return ':' + this.dbsize + CRLF;
      case 'INFO':
        return bulk('# Server' + CRLF + 'redis_version:7.2.4' + CRLF + 'uptime_in_seconds:99' + CRLF);
      case 'SCAN':
        return args[0] === '0' ? '*2' + CRLF + bulk('7') + '*2' + CRLF + bulk('a') + bulk('b') : '*2' + CRLF + bulk('0') + '*1' + CRLF + bulk('c');
      case 'KEYS':
        return '*1' + CRLF + bulk('greeting');
      case 'TYPE':
        return this.store.has(args[0]!) ? '+string' + CRLF : '+none' + CRLF;
      case 'STRLEN':
        return ':' + (this.store.get(args[0]!)?.length ?? 0) + CRLF;
      case 'GET':
        return bulk(this.store.get(args[0]!) ?? null);
      case 'SET':
        this.store.set(args[0]!, args[1]!);
        return '+OK' + CRLF;
      case 'DEL':
        return ':' + args.filter((k) => this.store.delete(k)).length + CRLF;
      case 'FLUSHDB':
        this.store.clear();
        return '+OK' + CRLF;
      default:
        return '-ERR unknown command' + CRLF;
    }
  }
}

interface Tool {
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

function toolsFor(env: Record<string, string>): Map<string, Tool> {
  const out = new Map<string, Tool>();
  registerRedisTools({ registerTool: (name: string, _c: unknown, call: Tool['call']) => out.set(name, { call }) } as never, createRedisApi(env));
  return out;
}

const text = (r: { content: Array<{ text: string }> }): string => r.content.map((p) => p.text).join(NL);

describe('RESP encoding and parsing', () => {
  it('encodes a command as an array of bulk strings', () => {
    assert.equal(encodeCommand(['GET', 'k']).toString(), '*2' + CRLF + '$3' + CRLF + 'GET' + CRLF + '$1' + CRLF + 'k' + CRLF);
  });

  it('parses every RESP2 type and waits for partial replies', () => {
    assert.deepEqual(parseReply(Buffer.from('+OK' + CRLF))?.value, 'OK');
    assert.ok(parseReply(Buffer.from('-ERR no' + CRLF))?.value instanceof RespError);
    assert.equal(parseReply(Buffer.from(':42' + CRLF))?.value, 42);
    assert.equal(parseReply(Buffer.from('$-1' + CRLF))?.value, null);
    assert.equal(parseReply(Buffer.from('$5' + CRLF + 'he')), undefined);
    assert.deepEqual(parseReply(Buffer.from('*2' + CRLF + ':1' + CRLF + bulk('x')))?.value, [1, 'x']);
  });

  it('refuses over-limit and malformed replies', () => {
    assert.throws(() => parseReply(Buffer.from('$99999999' + CRLF)));
    assert.throws(() => parseReply(Buffer.from('*99999999' + CRLF)));
    assert.throws(() => parseReply(Buffer.from('HTTP/1.1 400' + CRLF)));
    assert.throws(() => parseReply(Buffer.from('*1' + CRLF + '*1' + CRLF + '*1' + CRLF + '*1' + CRLF + '*1' + CRLF + '*1' + CRLF + ':1' + CRLF)));
  });

  it('parses INFO', () => {
    assert.deepEqual(parseInfo('# Memory' + CRLF + 'used_memory:10' + CRLF), { memory: { used_memory: '10' } });
  });
});

describe('the Redis URL', () => {
  it('needs TLS except to the loopback address', () => {
    assert.throws(() => parseRedisUrl('redis://cache.internal:6379'));
    assert.equal(parseRedisUrl('redis://cache.internal:6379', { VIGYL_REDIS_ALLOW_PLAINTEXT: 'true' }).tls, false);
    assert.equal(parseRedisUrl('rediss://cache.internal:6380/2').db, 2);
    assert.equal(parseRedisUrl('redis://127.0.0.1').port, 6379);
    assert.throws(() => parseRedisUrl('http://x'));
    assert.throws(() => parseRedisUrl(undefined));
  });
});

describe('refused commands', () => {
  for (const name of ['CONFIG', 'MODULE', 'EVAL', 'EVALSHA', 'SCRIPT', 'FUNCTION', 'DEBUG', 'FLUSHALL', 'SHUTDOWN', 'MONITOR', 'HSET']) {
    it(name + ' is never sent', async () => {
      assert.ok(refusal(name));
      let connected = false;
      await assert.rejects(
        redisCall({ host: '127.0.0.1', port: 1, tls: false, db: 0 }, [[name, 'x']], {
          socket: () => {
            connected = true;
            throw new Error('must not connect');
          },
        }),
        new RegExp(name),
      );
      assert.equal(connected, false);
    });
  }
});

describe('the Redis tools against a fake server', () => {
  const fake = new FakeRedis();
  let env: Record<string, string>;
  before(async () => {
    await fake.start();
    env = { REDIS_URL: 'redis://:right-pass@127.0.0.1:' + fake.port + '/1' };
  });
  after(() => fake.stop());

  it('tags reads, writes and destructive tools', () => {
    assert.equal(TOOL_RISKS.redis_get, 'read');
    assert.equal(TOOL_RISKS.redis_set, 'write');
    assert.equal(TOOL_RISKS.redis_expire, 'write');
    assert.equal(TOOL_RISKS.redis_del, 'destructive');
    assert.equal(TOOL_RISKS.redis_flushdb, 'destructive');
  });

  it('authenticates and selects the database before the command', async () => {
    fake.received.length = 0;
    const result = await toolsFor(env).get('redis_dbsize')!.call({});
    assert.equal(result.isError, undefined, text(result));
    assert.deepEqual(fake.received.map((c) => c[0]), ['AUTH', 'SELECT', 'DBSIZE']);
    assert.deepEqual(fake.received[1], ['SELECT', '1']);
  });

  it('wrong credentials are reported without the password', async () => {
    const result = await toolsFor({ REDIS_URL: 'redis://:wrong-pass@127.0.0.1:' + fake.port }).get('redis_dbsize')!.call({});
    assert.equal(result.isError, true);
    assert.ok(text(result).includes('credentials'));
    assert.equal(text(result).includes('wrong-pass'), false);
  });

  it('reads INFO, scans and gets a small value', async () => {
    const tools = toolsFor(env);
    assert.ok(text(await tools.get('redis_info')!.call({ section: 'server' })).includes('7.2.4'));
    const scan = text(await tools.get('redis_scan')!.call({ match: 'a*' }));
    assert.ok(scan.includes('"c"') && scan.includes('"complete": true'), scan);
    assert.ok(text(await tools.get('redis_get')!.call({ key: 'greeting' })).includes('hello'));
  });

  it('refuses a value over the size limit', async () => {
    const result = await toolsFor(env).get('redis_get')!.call({ key: 'big' });
    assert.equal(result.isError, true);
  });

  it('KEYS only on a small database', async () => {
    const tools = toolsFor(env);
    fake.dbsize = 3;
    assert.equal((await tools.get('redis_keys')!.call({ pattern: '*' })).isError, undefined);
    fake.dbsize = KEYS_MAX_DBSIZE + 1;
    fake.received.length = 0;
    const big = await tools.get('redis_keys')!.call({ pattern: '*' });
    assert.equal(big.isError, true);
    assert.equal(fake.received.some((c) => c[0] === 'KEYS'), false);
    fake.dbsize = 3;
  });

  it('FLUSHDB needs the configured database number', async () => {
    const tools = toolsFor(env);
    fake.received.length = 0;
    const wrong = await tools.get('redis_flushdb')!.call({ confirm_db: 0 });
    assert.equal(wrong.isError, true);
    assert.equal(fake.received.some((c) => c[0] === 'FLUSHDB'), false);
    assert.equal((await tools.get('redis_flushdb')!.call({ confirm_db: 1 })).isError, undefined);
    assert.equal(fake.received.some((c) => c[0] === 'FLUSHALL'), false);
  });

  it('SET and DEL', async () => {
    const tools = toolsFor(env);
    assert.equal((await tools.get('redis_set')!.call({ key: 'k', value: 'v', ttl_seconds: 60 })).isError, undefined);
    assert.deepEqual(fake.received.at(-1), ['SET', 'k', 'v', 'EX', '60']);
    assert.ok(text(await tools.get('redis_del')!.call({ keys: ['k'] })).includes('"deleted": 1'));
  });
});
