import * as assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';

import { logger } from './logger';
import {
  MAX_ERROR_TAIL_BYTES,
  MAX_SUMMARY_CHARS,
  PAGERDUTY_EVENTS_URL,
  PagerDutyEscalation,
  buildTrigger,
  dedupKey,
  escalationSummary,
  tailBytes,
} from './pagerduty-escalation';

const SERVER_ID = 'srv_0123456789abcdef';

// Built at run time, so no token-shaped literal sits in the source.
const routingKey = (): string => randomBytes(16).toString('hex');
const openAiKey = (): string => 'sk-' + 'proj-' + randomBytes(16).toString('hex');

interface Received {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

let server: Server | undefined;
let received: Received[] = [];
let status = 202;
let hang = false;

async function startFake(): Promise<string> {
  received = [];
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      });
      if (hang) return; // never answers: the client's timeout must fire
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'success', message: 'Event processed', dedup_key: 'x' }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return 'http://127.0.0.1:' + port + '/v2/enqueue';
}

function captureLogs(t: TestContext): () => string {
  const lines: string[] = [];
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    t.mock.method(logger, level, (...args: unknown[]) => {
      lines.push(JSON.stringify(args));
      return logger;
    });
  }
  return () => lines.join(String.fromCharCode(10));
}

beforeEach(() => {
  status = 202;
  hang = false;
});
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe('the PagerDuty trigger', () => {
  it('has the Events API v2 shape, dedup key, redaction and caps', () => {
    const key = routingKey();
    const secret = openAiKey();
    const command = 'OPENAI_API_KEY=' + secret + ' npm run deploy';
    const error = 'x'.repeat(5000) + ' failed with ' + secret;
    const body = buildTrigger({ command, lastError: error, attempts: 4 }, { routingKey: key, serverId: SERVER_ID, hostname: 'box-1' });

    assert.equal(body['routing_key'], key);
    assert.equal(body['event_action'], 'trigger');
    const expected = 'vigyl-' + SERVER_ID + '-' + createHash('sha256').update(command).digest('hex').slice(0, 16);
    assert.equal(body['dedup_key'], expected);
    assert.equal(dedupKey(SERVER_ID, command), expected);

    const payload = body['payload'] as Record<string, unknown>;
    assert.equal(payload['severity'], 'error');
    assert.equal(payload['source'], 'box-1');
    assert.ok(String(payload['summary']).startsWith('Vigyl could not fix: '));
    const details = payload['custom_details'] as Record<string, unknown>;
    assert.deepEqual(Object.keys(details).sort(), ['attempts', 'command', 'last_error_tail', 'server_id']);
    assert.equal(details['attempts'], 4);
    assert.equal(details['server_id'], SERVER_ID);

    const sent = JSON.stringify(payload);
    assert.equal(sent.includes(secret), false, 'the key in the command and the error is redacted');
    assert.ok(sent.includes('sk-[REDACTED]'));
    assert.ok(Buffer.byteLength(String(details['last_error_tail'])) <= MAX_ERROR_TAIL_BYTES);
    assert.ok(String(details['last_error_tail']).endsWith('failed with sk-[REDACTED]'), 'the tail, not the head');
  });

  it('keeps the summary to one line of at most 1024 characters', () => {
    const summary = escalationSummary('echo a' + String.fromCharCode(10) + 'echo b ' + 'y'.repeat(3000));
    assert.ok([...summary].length <= MAX_SUMMARY_CHARS);
    assert.equal(summary.includes(String.fromCharCode(10)), false);
  });

  it('cuts a tail on a character boundary', () => {
    const tail = tailBytes('aé'.repeat(10), 5);
    assert.ok(Buffer.byteLength(tail) <= 5);
    assert.equal(tail, 'aéaé'.slice(-3));
  });
});

describe('PagerDutyEscalation', () => {
  it('posts to the fixed events host by default', () => {
    const escalation = new PagerDutyEscalation({ routingKey: routingKey(), maxPerHour: 10, serverId: () => SERVER_ID });
    assert.equal(escalation.endpoint, PAGERDUTY_EVENTS_URL);
    assert.equal(PAGERDUTY_EVENTS_URL, 'https://events.pagerduty.com/v2/enqueue');
  });

  it('ignores a test endpoint that is not a loopback http URL', (t) => {
    captureLogs(t);
    for (const testEndpoint of ['https://evil.example/v2/enqueue', 'http://10.0.0.5/x', 'not a url']) {
      const escalation = new PagerDutyEscalation({ routingKey: routingKey(), maxPerHour: 10, serverId: () => SERVER_ID, testEndpoint });
      assert.equal(escalation.endpoint, PAGERDUTY_EVENTS_URL);
    }
  });

  it('sends one trigger to a real HTTP server and never logs the routing key', async (t) => {
    const logs = captureLogs(t);
    const url = await startFake();
    const key = routingKey();
    const escalation = new PagerDutyEscalation({ routingKey: key, maxPerHour: 10, serverId: () => SERVER_ID, hostname: () => 'box-1', testEndpoint: url });
    const outcome = await escalation.escalate({ command: 'npm test', lastError: 'boom', attempts: 3 });
    assert.equal(outcome, 'sent');
    assert.equal(received.length, 1);
    assert.equal(received[0]?.method, 'POST');
    assert.equal(received[0]?.url, '/v2/enqueue');
    assert.equal(received[0]?.headers['content-type'], 'application/json');
    assert.equal(received[0]?.body['routing_key'], key);
    assert.equal(logs().includes(key), false);
  });

  it('allows at most max_per_hour an hour, then again after the hour', async (t) => {
    captureLogs(t);
    const url = await startFake();
    let now = Date.parse('2026-12-24T00:00:00Z');
    const escalation = new PagerDutyEscalation({ routingKey: routingKey(), maxPerHour: 2, serverId: () => SERVER_ID, testEndpoint: url, now: () => now });
    const event = { command: 'npm test', lastError: 'boom', attempts: 2 };
    assert.equal(await escalation.escalate(event), 'sent');
    assert.equal(await escalation.escalate(event), 'sent');
    assert.equal(await escalation.escalate(event), 'rate_limited');
    assert.equal(received.length, 2);
    now += 60 * 60 * 1000;
    assert.equal(await escalation.escalate(event), 'sent');
    assert.equal(received.length, 3);
  });

  it('swallows a refusal, a timeout and an unreachable host, and logs none of the key', async (t) => {
    const logs = captureLogs(t);
    const url = await startFake();
    const key = routingKey();
    const event = { command: 'npm test', lastError: 'boom', attempts: 2 };

    status = 400;
    const refused = new PagerDutyEscalation({ routingKey: key, maxPerHour: 10, serverId: () => SERVER_ID, testEndpoint: url });
    assert.equal(await refused.escalate(event), 'failed');

    status = 202;
    hang = true;
    const slow = new PagerDutyEscalation({ routingKey: key, maxPerHour: 10, serverId: () => SERVER_ID, testEndpoint: url, timeoutMs: 100 });
    assert.equal(await slow.escalate(event), 'failed');
    hang = false;

    const port = (server!.address() as { port: number }).port;
    server!.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    const gone = new PagerDutyEscalation({ routingKey: key, maxPerHour: 10, serverId: () => SERVER_ID, testEndpoint: 'http://127.0.0.1:' + port + '/v2/enqueue' });
    assert.equal(await gone.escalate(event), 'failed');

    const thrower = new PagerDutyEscalation({
      routingKey: key,
      maxPerHour: 10,
      serverId: () => SERVER_ID,
      fetch: (async () => {
        throw new Error('network said ' + key);
      }) as typeof fetch,
    });
    assert.equal(await thrower.escalate(event), 'failed');
    assert.equal(logs().includes(key), false);
  });
});
