import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LlmUsageLedger, SUGGEST_MIN_CALLS, formatUsage, percentile, suggestCheaper, type UsageRow } from './llm-usage';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-usage-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const december = () => new Date('2026-12-20T10:00:00Z');

describe('per-agent cost and latency', () => {
  it('percentiles are nearest-rank', () => {
    assert.equal(percentile([], 50), 0);
    assert.equal(percentile([10], 95), 10);
    const hundred = Array.from({ length: 100 }, (_v, i) => i + 1);
    assert.equal(percentile(hundred, 50), 50);
    assert.equal(percentile(hundred, 95), 95);
    assert.equal(percentile([300, 100, 200], 50), 200);
  });

  it('counts tokens, estimated dollars and latency per agent and feature', () => {
    const ledger = new LlmUsageLedger({ stateDir: dir, now: december, prices: { 'test-model': 2 } });
    ledger.record({ agent: 'supervisor', feature: 'parsed_command', provider: 'openai', model: 'test-model', tokens: 500_000, durationMs: 100 });
    ledger.record({ agent: 'supervisor', feature: 'parsed_command', provider: 'openai', model: 'test-model', tokens: 500_000, durationMs: 300 });
    ledger.record({ agent: 'supervisor', feature: 'confidence', provider: 'openai', model: 'test-model', tokens: 100_000, durationMs: 50, error: 'timeout' });
    ledger.record({ agent: 'investigate', feature: 'investigation_hypotheses', provider: 'ollama', model: 'llama3.1', tokens: 9_000, durationMs: 2000 });
    const report = ledger.report();
    assert.equal(report.calls, 4);
    assert.equal(report.tokens, 1_109_000);
    const parse = report.rows.find((row) => row.feature === 'parsed_command')!;
    assert.equal(parse.usd, 2, '1M tokens at USD 2 per million');
    assert.equal(parse.p50Ms, 100);
    assert.equal(parse.p95Ms, 300);
    assert.equal(report.rows.find((row) => row.feature === 'confidence')!.errors, 1);
    assert.equal(report.rows.find((row) => row.provider === 'ollama')!.usd, 0, 'local models cost nothing');
    assert.equal(report.mostCostly!.feature, 'parsed_command');
    assert.equal(report.byAgent[0]!.name, 'supervisor');
    assert.ok(Math.abs(report.byAgent[0]!.usd - 2.2) < 1e-9);
    assert.ok(formatUsage(report).includes('Most costly: parsed_command by supervisor'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(ledger.file).mode & 0o777, 0o600);
  });

  it('keeps A/B variants apart and starts each month at zero', () => {
    let now = december();
    const ledger = new LlmUsageLedger({ stateDir: dir, now: () => now });
    ledger.record({ agent: 'analyzer', feature: 'log_analysis', provider: 'openai', model: 'gpt-4o-mini', tokens: 10, durationMs: 1 });
    ledger.record({ agent: 'analyzer', feature: 'log_analysis', provider: 'openai', model: 'gpt-4.1-nano', variant: 'ab:openai:gpt-4.1-nano', tokens: 10, durationMs: 1 });
    assert.equal(ledger.report().rows.length, 2);
    now = new Date('2027-01-02T00:00:00Z');
    assert.equal(ledger.report().rows.length, 0);
  });

  it('suggests a cheaper configured model only for a busy, low-risk feature', () => {
    const row = (feature: string, calls: number): UsageRow => ({ agent: 'analyzer', feature, model: 'gpt-4o', provider: 'openai', calls, errors: 0, tokens: 1, usd: 1, p50Ms: 1, p95Ms: 1 });
    const configured = [{ provider: 'openai' as const, model: 'gpt-4o' }, { provider: 'openai' as const, model: 'gpt-4o-mini' }];
    const busy = suggestCheaper([row('log_analysis', SUGGEST_MIN_CALLS)], configured);
    assert.equal(busy.length, 1);
    assert.ok(busy[0]!.includes('openai:gpt-4o-mini'));
    assert.deepEqual(suggestCheaper([row('log_analysis', SUGGEST_MIN_CALLS - 1)], configured), [], 'not busy enough');
    assert.deepEqual(suggestCheaper([row('parsed_command', 500)], configured), [], 'a command decision is never a candidate');
    assert.deepEqual(suggestCheaper([row('log_analysis', 500)], [configured[0]!]), [], 'only a model that is configured');
  });
});
