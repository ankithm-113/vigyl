import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { z } from 'zod';

import { configureObservability, observedProvider } from './agent-observe';
import { OllamaProvider, OpenAICompatibleProvider, LmStudioProvider, type LlmProvider, type StructuredRequest, type StructuredResponse } from './llm';
import { LlmSpendLedger, budgetedProvider, configureLlmBudget, priceFor, UNKNOWN_PRICE_PER_MILLION } from './llm-budget';
import { LlmUsageLedger, formatUsage, suggestCheaper } from './llm-usage';
import { limitedProvider } from './task-limits';

// Features 175-176 follow-up: a call to a model on this machine costs nothing,
// even through openai_compatible, whose name says nothing about where it runs.

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-local-cost-'));
});
afterEach(() => {
  configureObservability(undefined);
  configureLlmBudget(undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

const december = () => new Date('2026-12-20T10:00:00Z');

/** A provider that answers with a million tokens and says where it runs. */
function fake(local: boolean | undefined): LlmProvider {
  return {
    name: 'openai_compatible',
    model: 'qwen-local',
    ...(local === undefined ? {} : { local }),
    async structured<S extends z.ZodType>(_req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
      return { parsed: {} as z.infer<S>, totalTokens: 1_000_000 } as StructuredResponse<z.infer<S>>;
    },
  };
}

function request(): StructuredRequest<z.ZodType> {
  return { system: 's', user: 'u', schemaName: 'log_analysis', what: 'analyse a log' } as unknown as StructuredRequest<z.ZodType>;
}

describe('local model calls are priced at 0', () => {
  it('a provider knows whether its base URL is loopback', () => {
    assert.equal(new OpenAICompatibleProvider('m', 'http://127.0.0.1:8000/v1').local, true);
    assert.equal(new OpenAICompatibleProvider('m', 'http://localhost:8000/v1').local, true);
    assert.equal(new OpenAICompatibleProvider('m', 'https://models.example.com/v1').local, false);
    assert.equal(new LmStudioProvider('m', 'http://127.0.0.1:1234/v1').local, true);
    assert.equal(new OllamaProvider('llama3.1', 'http://127.0.0.1:11434').local, true);
    assert.equal(new OllamaProvider('llama3.1', 'https://ollama.example.com').local, false);
  });

  it('priceFor: local is 0, the same model elsewhere is not, and llm.budget.prices still wins', () => {
    assert.deepEqual(priceFor('openai_compatible', 'qwen-local', {}, true), { usdPerMillion: 0, source: 'local' });
    assert.deepEqual(priceFor('openai_compatible', 'qwen-local'), { usdPerMillion: UNKNOWN_PRICE_PER_MILLION, source: 'unknown' });
    assert.deepEqual(priceFor('openai_compatible', 'qwen-local', { 'qwen-local': 0.5 }, true), { usdPerMillion: 0.5, source: 'config' });
  });

  it('the spend ledger, the usage ledger and the task limits price a local call at 0 through the real wrappers', async () => {
    const spend = new LlmSpendLedger({ stateDir: dir, now: december });
    const usage = new LlmUsageLedger({ stateDir: dir, now: december });
    configureLlmBudget({ ledger: spend });
    configureObservability({ usage, now: () => december().getTime() });
    const local = limitedProvider(observedProvider(budgetedProvider(fake(true), 'analyzer'), 'analyzer'));
    const remote = limitedProvider(observedProvider(budgetedProvider(fake(undefined), 'analyzer'), 'analyzer'));
    assert.equal(local.local, true, 'the wrappers pass it through');
    await local.structured(request());
    await remote.structured(request());

    const report = usage.report();
    const localRow = report.rows.find((row) => row.local === true);
    const remoteRow = report.rows.find((row) => row.local !== true);
    assert.ok(localRow && remoteRow, 'a local call keeps its own row');
    assert.equal(localRow.usd, 0);
    assert.equal(remoteRow.usd, UNKNOWN_PRICE_PER_MILLION, 'the same model name off this machine is priced as unknown');
    assert.ok(formatUsage(report).includes('openai_compatible:qwen-local (local): USD 0.00'));
    assert.equal(spend.report().totalUsd, UNKNOWN_PRICE_PER_MILLION, 'only the remote call is spend');
  });

  it('suggests nothing cheaper for a local row', () => {
    const configured = [{ provider: 'ollama' as const, model: 'llama3.1' }];
    const row = { agent: 'analyzer', feature: 'log_analysis', model: 'qwen-local', provider: 'openai_compatible' as const, calls: 500, errors: 0, tokens: 1, usd: 0, p50Ms: 1, p95Ms: 1 };
    assert.equal(suggestCheaper([row], configured).length, 1, 'a remote row with an unknown price gets one');
    assert.deepEqual(suggestCheaper([{ ...row, local: true }], configured), []);
  });
});
