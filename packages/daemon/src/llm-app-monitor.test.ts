import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { LlmAppsConfigSchema, type LlmAppsConfig } from './ai-ops-config';
import { LlmAppMonitor, LlmAppReceiver, keyMatches, parseOtlpTraces, spanMillis } from './llm-app-monitor';

const HOUR = 3600_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const dirs: string[] = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function cfg(over: Partial<LlmAppsConfig> = {}): LlmAppsConfig {
  return { ...LlmAppsConfigSchema.parse({}), ...over };
}

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
const int = (key: string, value: number) => ({ key, value: { intValue: String(value) } });

function span(at: number, extra: { model?: string; error?: boolean; reason?: string; feedback?: string; content?: string; latencyMs?: number; input?: number; output?: number; provider?: string; noGenAi?: boolean } = {}) {
  const end = BigInt(at) * 1_000_000n;
  const start = end - BigInt(Math.round((extra.latencyMs ?? 200) * 1_000_000));
  const attributes = extra.noGenAi ? [str('http.method', 'GET')] : [
    str('gen_ai.operation.name', 'chat'),
    str('gen_ai.provider.name', extra.provider ?? 'openai'),
    str('gen_ai.request.model', extra.model ?? 'gpt-small'),
    int('gen_ai.usage.input_tokens', extra.input ?? 1000),
    int('gen_ai.usage.output_tokens', extra.output ?? 500),
    ...(extra.error ? [str('error.type', 'rate_limit')] : []),
    ...(extra.reason ? [{ key: 'gen_ai.response.finish_reasons', value: { arrayValue: { values: [{ stringValue: extra.reason }] } } }] : []),
    ...(extra.feedback ? [str('app.feedback', extra.feedback)] : []),
    ...(extra.content ? [str('gen_ai.input.messages', extra.content), str('gen_ai.output.messages', 'answer')] : []),
  ];
  return { name: 'chat', startTimeUnixNano: start.toString(), endTimeUnixNano: end.toString(), attributes, status: extra.error ? { code: 2 } : {} };
}

function batch(app: string, spans: unknown[]) {
  return { resourceSpans: [{ resource: { attributes: [str('service.name', app)] }, scopeSpans: [{ spans }] }] };
}

const PRICES = { 'gpt-small': { input: 1, output: 2 } };

describe('OTLP GenAI span parsing', () => {
  it('reads app, provider, model, tokens, latency, cost from prices, errors, refusals and thumbs', () => {
    const parsed = parseOtlpTraces(batch('support-bot', [span(T0, { latencyMs: 1500 }), span(T0, { error: true, reason: 'content_filter', feedback: 'down' }), span(T0, { noGenAi: true })]), { captureContent: false, prices: PRICES, now: T0 });
    assert.equal(parsed.calls.length, 2);
    assert.equal(parsed.skipped, 1);
    const [a, b] = parsed.calls;
    assert.equal(a!.app, 'support-bot');
    assert.equal(a!.model, 'gpt-small');
    assert.equal(a!.latencyMs, 1500);
    assert.equal(a!.costUsd, (1000 * 1 + 500 * 2) / 1_000_000);
    assert.equal(b!.error, true);
    assert.equal(b!.errorType, 'rate_limit');
    assert.equal(b!.refusal, true);
    assert.equal(b!.quality, 0);
  });

  it('keeps no content by default, and masked content only when capture is on', () => {
    const body = batch('a', [span(T0, { content: 'my card is 4111 1111 1111 1111' })]);
    assert.equal(parseOtlpTraces(body, { captureContent: false, prices: {}, now: T0 }).content.length, 0);
    const on = parseOtlpTraces(body, { captureContent: true, prices: {}, now: T0 });
    assert.equal(on.content.length, 1);
    assert.equal(on.content[0]!.input!.includes('4111 1111 1111 1111'), false);
    assert.equal(on.calls[0]!.costUsd, undefined, 'unpriced, never guessed');
  });

  it('reads nanosecond strings without losing precision', () => {
    assert.equal(spanMillis('1700000000000000000', '1700000000250000000'), 250);
    assert.equal(spanMillis('x', '1'), 0);
  });
});

describe('LLM app monitor', () => {
  it('the monitor holds no content unless capture is on', () => {
    const parsed = parseOtlpTraces(batch('a', [span(T0, { content: 'hello' })]), { captureContent: true, prices: {}, now: T0 });
    const off = new LlmAppMonitor(() => cfg({ capture_content: false }), undefined, () => T0);
    off.ingest(parsed);
    assert.equal(off.contentSamples().length, 0);
    const on = new LlmAppMonitor(() => cfg({ capture_content: true }), undefined, () => T0);
    on.ingest(parsed);
    assert.equal(on.contentSamples().length, 1);
  });

  it('alerts on a cost spike against the rolling baseline, once per cooldown', () => {
    let now = T0 + 24 * HOUR + 30 * 60_000;
    const m = new LlmAppMonitor(() => cfg({ prices: PRICES, min_hourly_usd: 0.01 }), undefined, () => now);
    // 24 quiet hours at about 0.002 USD an hour.
    for (let h = 0; h < 24; h += 1) m.ingest(parseOtlpTraces(batch('bot', [span(T0 + h * HOUR + 1000)]), { captureContent: false, prices: PRICES, now }));
    assert.equal(m.evaluate().length, 0);
    // This hour: 20 calls, 0.04 USD: 20x the baseline.
    m.ingest(parseOtlpTraces(batch('bot', new Array(20).fill(0).map(() => span(now - 1000))), { captureContent: false, prices: PRICES, now }));
    const alerts = m.evaluate();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!.title, /cost spike: bot/);
    assert.match(alerts[0]!.text, /20.0x/);
    assert.equal(m.evaluate().length, 0, 'throttled');
    now += 31 * 60_000;
    // Next hour: nothing spent yet, no alert.
    assert.equal(m.evaluate().length, 0);
  });

  it('does not alert on spend below the floor or without six hours of history', () => {
    const now = T0 + 2 * HOUR;
    const m = new LlmAppMonitor(() => cfg({ prices: PRICES, min_hourly_usd: 0.01 }), undefined, () => now);
    m.ingest(parseOtlpTraces(batch('new-app', new Array(50).fill(0).map(() => span(now - 1000))), { captureContent: false, prices: PRICES, now }));
    assert.equal(m.evaluate().length, 0);
  });

  it('alerts on a provider failure burst', () => {
    const now = T0;
    const m = new LlmAppMonitor(() => cfg(), undefined, () => now);
    const spans = [...new Array(12).fill(0).map(() => span(now - 1000, { error: true, provider: 'anthropic' })), ...new Array(3).fill(0).map(() => span(now - 1000, { provider: 'anthropic' }))];
    m.ingest(parseOtlpTraces(batch('bot', spans), { captureContent: false, prices: {}, now }));
    const alerts = m.evaluate();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.level, 'error');
    assert.match(alerts[0]!.text, /12 of 15 calls from bot to anthropic failed/);
  });

  it('stats per model: error rate, cost per request, p95 and quality', () => {
    const m = new LlmAppMonitor(() => cfg(), undefined, () => T0);
    m.ingest(parseOtlpTraces(batch('bot', [span(T0, { feedback: 'up', latencyMs: 100 }), span(T0, { feedback: 'down', latencyMs: 900, error: true }), span(T0, { model: 'other' })]), { captureContent: false, prices: PRICES, now: T0 }));
    const s = m.stats({ models: ['gpt-small'], since: T0 - HOUR });
    assert.equal(s.requests, 2);
    assert.equal(s.errorRate, 0.5);
    assert.equal(s.quality, 0.5);
    assert.equal(s.p95Ms, 900);
    assert.equal(s.costPerRequest, 0.002);
  });

  it('persists hourly buckets only (0600), and a new monitor keeps the baseline', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-llmapps-'));
    dirs.push(dir);
    const file = LlmAppMonitor.fileFor(dir);
    const m = new LlmAppMonitor(() => cfg({ capture_content: true }), file, () => T0);
    m.ingest(parseOtlpTraces(batch('bot', [span(T0 - 1000, { content: 'secret question' })]), { captureContent: true, prices: PRICES, now: T0 }));
    m.save();
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('secret question'), false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const again = new LlmAppMonitor(() => cfg(), file, () => T0 + HOUR);
    assert.equal(again.baseline('bot', T0).hours, 1);
  });

  it('compares keys in constant time and refuses empty ones', () => {
    assert.equal(keyMatches('abc', 'abc'), true);
    assert.equal(keyMatches('abd', 'abc'), false);
    assert.equal(keyMatches('', ''), false);
    assert.equal(keyMatches(undefined, 'abc'), false);
  });
});

describe('the OTLP receiver', () => {
  const KEY = ['receiver', String(process.pid), 'k'.repeat(10)].join('-');

  async function receiver(over: Partial<LlmAppsConfig> = {}) {
    const monitor = new LlmAppMonitor(() => cfg(over));
    const r = new LlmAppReceiver({ config: () => cfg({ key_value: KEY, ...over }), monitor, port: 0 });
    const port = await r.start();
    return { r, monitor, url: 'http://127.0.0.1:' + port + '/v1/traces' };
  }

  it('refuses to start without a key', async () => {
    const r = new LlmAppReceiver({ config: () => cfg(), monitor: new LlmAppMonitor(() => cfg()), port: 0 });
    await assert.rejects(() => r.start(), /VIGYL_LLM_APPS_KEY is not set/);
  });

  it('takes JSON with the key; refuses no key, a wrong path, protobuf and big bodies', async () => {
    const { r, monitor, url } = await receiver({ max_body_kb: 16 });
    try {
      const body = JSON.stringify(batch('bot', [span(Date.now())]));
      const ok = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }, body });
      assert.equal(ok.status, 200);
      assert.equal(monitor.stats({ since: 0 }).requests, 1);
      assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 401);
      assert.equal((await fetch(url, { method: 'POST', headers: { 'x-vigyl-key': 'wrong', 'content-type': 'application/json' }, body })).status, 401);
      assert.equal((await fetch(url.replace('/v1/traces', '/v1/metrics'), { method: 'POST', headers: { 'x-vigyl-key': KEY }, body })).status, 404);
      assert.equal((await fetch(url, { method: 'POST', headers: { 'x-vigyl-key': KEY, 'content-type': 'application/x-protobuf' }, body: 'x' })).status, 415);
      const big = await fetch(url, { method: 'POST', headers: { 'x-vigyl-key': KEY, 'content-type': 'application/json' }, body: 'x'.repeat(40_000) }).catch(() => ({ status: 413 }));
      assert.equal(big.status, 413);
      assert.equal((await fetch(url, { method: 'POST', headers: { 'x-vigyl-key': KEY, 'content-type': 'application/json' }, body: '{not json' })).status, 400);
      assert.equal(monitor.stats({ since: 0 }).requests, 1);
    } finally {
      await r.stop();
    }
  });
});

