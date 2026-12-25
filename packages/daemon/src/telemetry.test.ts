import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { z } from 'zod/v4';
import { configureObservability, observeCommand, observeToolCall, observedProvider, runObserved } from './agent-observe';
import type { ExecutionResult } from './executor';
import type { LlmProvider } from './llm';
import { addRedactedValue } from './logger';
import { TelemetryConfigSchema } from './observability-config';
import { VigylConfigSchema } from './config';
import { MemorySpanSink, OtlpHttpExporter, SPAN_KIND, STATUS_CODE, newSpanId, newTraceId, retryAfterMs, toOtlpJson, tracesUrl, unixNanos, type SpanRecord } from './telemetry';

const HEX = new RegExp('^[0-9a-f]+$');

function span(overrides: Partial<SpanRecord> = {}): SpanRecord {
  return { traceId: newTraceId(), spanId: newSpanId(), name: 'chat gpt-4o-mini', kind: SPAN_KIND.CLIENT, startMs: 1_700_000_000_123.5, endMs: 1_700_000_000_456, attributes: { 'gen_ai.operation.name': 'chat' }, ...overrides };
}

function fakeProvider(answer: unknown, extra: { inputTokens?: number; outputTokens?: number } = {}): LlmProvider {
  return {
    name: 'openai',
    model: 'gpt-4o-mini',
    async structured(req) {
      return { parsed: req.schema.parse(answer), stopReason: 'stop', totalTokens: 30, ...extra };
    },
  };
}

const request = (user: string) => ({ schemaName: 'parsed_command', schema: z.object({ command: z.string() }), system: 'You are the system prompt.', user, maxTokens: 100, timeoutMs: 1000, what: 'parse the command' });

interface Collector {
  url: string;
  bodies: unknown[];
  headers: http.IncomingHttpHeaders[];
  respond: Array<{ status: number; retryAfter?: string }>;
  close(): Promise<void>;
}

async function collector(): Promise<Collector> {
  const state: Omit<Collector, 'url' | 'close'> = { bodies: [], headers: [], respond: [] };
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      state.bodies.push(JSON.parse(data));
      state.headers.push(req.headers);
      const next = state.respond.shift() ?? { status: 200 };
      res.writeHead(next.status, next.retryAfter === undefined ? {} : { 'Retry-After': next.retryAfter });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { ...state, url: 'http://127.0.0.1:' + port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) } as Collector;
}

afterEach(() => configureObservability(undefined));

describe('OTLP/HTTP JSON payload', () => {
  it('has the ExportTraceServiceRequest shape: hex ids, int enums, nanos as strings, AnyValue attributes', () => {
    const s = span({ parentSpanId: newSpanId(), attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 12, ratio: 0.5, ok: true, reasons: ['stop'], nested: { a: 'b' } } });
    const body = toOtlpJson([s], { serviceName: 'vigyl-daemon', serviceVersion: '1.6.0' }) as { resourceSpans: Array<{ resource: { attributes: Array<{ key: string }> }; scopeSpans: Array<{ scope: { name: string }; spans: Array<Record<string, unknown>> }> }> };
    const resource = body.resourceSpans[0]!;
    assert.ok(resource.resource.attributes.some((kv) => kv.key === 'service.name'));
    const out = resource.scopeSpans[0]!.spans[0]!;
    assert.equal(resource.scopeSpans[0]!.scope.name, '@vigylx/daemon');
    assert.equal((out['traceId'] as string).length, 32);
    assert.ok(HEX.test(out['traceId'] as string));
    assert.equal((out['spanId'] as string).length, 16);
    assert.equal(out['kind'], 3);
    assert.equal(out['startTimeUnixNano'], '1700000000123500000');
    assert.equal(out['endTimeUnixNano'], '1700000000456000000');
    assert.deepEqual(out['status'], { code: STATUS_CODE.UNSET });
    const attrs = out['attributes'] as Array<{ key: string; value: Record<string, unknown> }>;
    const value = (key: string) => attrs.find((kv) => kv.key === key)?.value;
    assert.deepEqual(value('gen_ai.operation.name'), { stringValue: 'chat' });
    assert.deepEqual(value('gen_ai.usage.input_tokens'), { intValue: '12' });
    assert.deepEqual(value('ratio'), { doubleValue: 0.5 });
    assert.deepEqual(value('ok'), { boolValue: true });
    assert.deepEqual(value('reasons'), { arrayValue: { values: [{ stringValue: 'stop' }] } });
    assert.deepEqual(value('nested'), { kvlistValue: { values: [{ key: 'a', value: { stringValue: 'b' } }] } });
  });

  it('an error sets status ERROR and error.type', () => {
    const body = JSON.stringify(toOtlpJson([span({ error: 'timeout' })], { serviceName: 's', serviceVersion: 'v' }));
    assert.ok(body.includes('"code":2'));
    assert.ok(body.includes('"key":"error.type","value":{"stringValue":"timeout"}'));
  });

  it('appends /v1/traces only to a bare endpoint, and converts times and Retry-After', () => {
    assert.equal(tracesUrl('https://otel.example.com'), 'https://otel.example.com/v1/traces');
    assert.equal(tracesUrl('https://otel.example.com/'), 'https://otel.example.com/v1/traces');
    assert.equal(tracesUrl('https://otel.example.com/custom/traces'), 'https://otel.example.com/custom/traces');
    assert.equal(unixNanos(0), '0');
    assert.equal(unixNanos(1), '1000000');
    assert.equal(retryAfterMs('3', 0), 3000);
    assert.equal(retryAfterMs(null, 0), undefined);
    assert.equal(retryAfterMs('nonsense', 0), undefined);
  });
});

describe('the exporter', () => {
  it('is off by default and needs an endpoint when on', () => {
    assert.equal(TelemetryConfigSchema.parse({}).otlp.enabled, false);
    assert.equal(TelemetryConfigSchema.safeParse({ otlp: { enabled: true } }).success, false);
    assert.equal(TelemetryConfigSchema.safeParse({ otlp: { enabled: true, endpoint: 'http://collector.example.com:4318' } }).success, false, 'plain http off this machine is refused');
    assert.equal(TelemetryConfigSchema.safeParse({ otlp: { enabled: true, endpoint: 'http://127.0.0.1:4318' } }).success, true);
    assert.equal(TelemetryConfigSchema.safeParse({ otlp: { headers: { 'content-type': 'X_KEY' } } }).success, false);
    const base = { workspace_root: process.cwd(), telegram: { bot_token: 'x', allowed_chat_ids: [] }, provider: 'anthropic', anthropic: { api_key: 'k', model: 'm' } };
    assert.equal(VigylConfigSchema.parse(base).telemetry, undefined);
    assert.throws(() => new OtlpHttpExporter({ endpoint: 'http://10.0.0.5:4318', serviceName: 's', serviceVersion: 'v', flushIntervalMs: 0 }));
  });

  it('posts batches to a collector with the configured headers', async () => {
    const c = await collector();
    try {
      const exporter = new OtlpHttpExporter({ endpoint: c.url, headers: { 'x-collector-key': 'abc' }, serviceName: 'vigyl-daemon', serviceVersion: '1.6.0', batchSize: 2, flushIntervalMs: 0 });
      exporter.emit(span());
      exporter.emit(span());
      exporter.emit(span());
      await exporter.close();
      assert.equal(c.bodies.length, 2, 'two batches: 2 + 1');
      assert.equal(c.headers[0]!['x-collector-key'], 'abc');
      assert.equal(c.headers[0]!['content-type'], 'application/json');
      assert.equal(exporter.stats.sent, 3);
    } finally {
      await c.close();
    }
  });

  it('retries 503 honouring Retry-After, and never retries 400', async () => {
    const c = await collector();
    try {
      const waits: number[] = [];
      const exporter = new OtlpHttpExporter({ endpoint: c.url, serviceName: 's', serviceVersion: 'v', flushIntervalMs: 0, sleep: async (ms) => void waits.push(ms) });
      c.respond.push({ status: 503, retryAfter: '2' }, { status: 200 });
      exporter.emit(span());
      await exporter.flush();
      assert.deepEqual(waits, [2000]);
      assert.equal(exporter.stats.sent, 1);
      c.respond.push({ status: 400 });
      exporter.emit(span());
      await exporter.flush();
      assert.equal(c.bodies.length, 3, 'the 400 batch was sent once');
      assert.equal(exporter.stats.dropped, 1);
    } finally {
      await c.close();
    }
  });

  it('gives up after max_retries with capped backoff, and an unreachable collector never throws', async () => {
    const waits: number[] = [];
    const exporter = new OtlpHttpExporter({
      endpoint: 'https://otel.example.com',
      serviceName: 's',
      serviceVersion: 'v',
      flushIntervalMs: 0,
      maxRetries: 3,
      random: () => 1,
      sleep: async (ms) => void waits.push(ms),
      fetch: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
    });
    exporter.emit(span());
    await exporter.flush();
    assert.deepEqual(waits, [500, 1000, 2000]);
    assert.equal(exporter.stats.failedBatches, 1);
  });

  it('keeps a bounded queue: the oldest spans are dropped, emit never blocks', () => {
    const exporter = new OtlpHttpExporter({ endpoint: 'https://otel.example.com', serviceName: 's', serviceVersion: 'v', flushIntervalMs: 0, maxQueue: 10, batchSize: 512 });
    for (let i = 0; i < 25; i += 1) exporter.emit(span());
    assert.equal(exporter.stats.queued, 10);
    assert.equal(exporter.stats.dropped, 15);
  });
});

describe('spans from the agents', () => {
  it('a model call has the gen_ai attributes and no prompt or answer by default', async () => {
    const sink = new MemorySpanSink();
    configureObservability({ sink });
    const provider = observedProvider(fakeProvider({ command: 'ls' }, { inputTokens: 20, outputTokens: 10 }), 'supervisor');
    await provider.structured(request('please list the files'));
    const out = sink.spans[0]!;
    assert.equal(out.name, 'chat gpt-4o-mini');
    assert.equal(out.kind, SPAN_KIND.CLIENT);
    assert.equal(out.attributes['gen_ai.operation.name'], 'chat');
    assert.equal(out.attributes['gen_ai.provider.name'], 'openai');
    assert.equal(out.attributes['gen_ai.request.model'], 'gpt-4o-mini');
    assert.equal(out.attributes['gen_ai.usage.input_tokens'], 20);
    assert.equal(out.attributes['gen_ai.usage.output_tokens'], 10);
    assert.equal(out.attributes['vigyl.feature'], 'parsed_command');
    assert.equal(out.attributes['gen_ai.input.messages'], undefined);
    assert.equal(out.attributes['gen_ai.output.messages'], undefined);
    assert.equal(out.attributes['gen_ai.system_instructions'], undefined);
    assert.ok(!JSON.stringify(out).includes('please list the files'));
  });

  it('content capture is opt-in, and what it captures is scrubbed and masked', async () => {
    addRedactedValue('runtime-value-for-the-span-test');
    const sink = new MemorySpanSink();
    configureObservability({ sink, captureContent: true });
    const provider = observedProvider(fakeProvider({ command: 'mail ops@example.com' }), 'supervisor');
    await provider.structured(request('use runtime-value-for-the-span-test and write to ops@example.com'));
    const text = JSON.stringify(sink.spans[0]!.attributes);
    assert.ok(text.includes('gen_ai.input.messages'));
    assert.ok(!text.includes('runtime-value-for-the-span-test'));
    assert.ok(!text.includes('ops@example.com'));
  });

  it('tool and command spans carry name, risk, outcome, status and the approval wait, under the request span', async () => {
    const sink = new MemorySpanSink();
    configureObservability({ sink });
    await runObserved({ kind: 'command', request: 'check' }, async () => {
      await observeToolCall('github_list_prs', { risk: 'read', server: 'github' }, { repo: 'a/b' }, async () => ({ content: [{ text: 'none' }] }));
      await observeCommand('npm test', async () => ({ command: 'npm test', cwd: '/', exitCode: 1, output: 'x', cleanOutput: 'x', durationMs: 3, timedOut: false, truncated: false }) as ExecutionResult);
      return { status: 'failed' };
    });
    const tool = sink.spans.find((s) => s.name === 'execute_tool github_list_prs')!;
    const command = sink.spans.find((s) => s.name === 'execute_tool shell')!;
    const root = sink.spans.find((s) => s.name.startsWith('invoke_workflow'))!;
    assert.equal(tool.attributes['gen_ai.tool.name'], 'github_list_prs');
    assert.equal(tool.attributes['vigyl.tool.risk'], 'read');
    assert.equal(tool.attributes['vigyl.tool.outcome'], 'ok');
    assert.equal(command.attributes['vigyl.command.status'], 'failed');
    assert.equal(command.error, 'exit_code');
    assert.equal(command.attributes['vigyl.command.text'], undefined, 'no command text by default');
    assert.equal(tool.parentSpanId, root.spanId);
    assert.equal(command.traceId, root.traceId);
  });
});
