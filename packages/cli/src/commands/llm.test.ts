import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LlmSpendLedger, VigylConfigSchema } from '@vigylx/daemon';
import { llmSpend } from './llm';

let workspace: string;

function config(budget?: object) {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'test-openai-key' },
    ...(budget === undefined ? {} : { llm: { budget } }),
  });
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-p2-llm-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl llm spend', () => {
  it('prints the month per agent against the budget, as text or JSON, and calls no model', () => {
    new LlmSpendLedger({ stateDir: path.join(workspace, '.vigyl') }).record('supervisor', 'openai', 'gpt-4o', 200_000);
    const lines: string[] = [];
    assert.equal(llmSpend({ loadConfig: () => config({ monthly_usd: 10 }), write: (text) => lines.push(text) }), 0);
    assert.match(lines[0]!, /estimates/);
    assert.match(lines[0]!, /USD 1[.]00 of USD 10[.]00 [(]10%[)]/);
    assert.match(lines[0]!, /supervisor: USD 1[.]00, 200000 tokens, 1 calls/);
    lines.length = 0;
    assert.equal(llmSpend({ loadConfig: () => config(), json: true, write: (text) => lines.push(text) }), 0);
    const parsed = JSON.parse(lines[0]!) as { estimate: boolean; totalUsd: number; capUsd?: number };
    assert.equal(parsed.estimate, true);
    assert.equal(parsed.capUsd, undefined);
    assert.ok(Math.abs(parsed.totalUsd - 1) < 1e-9);
  });
});
