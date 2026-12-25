import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { AnthropicProvider, OpenAIProvider, anthropicSystem, configurePromptCache, type LlmProvider } from './llm';
import { LlmSpendLedger, budgetedProvider, configureLlmBudget, formatSpend } from './llm-budget';
import { ParsedCommandSchema } from './supervisor';

const ANSWER = {
  action: 'logs' as const,
  target: 'app',
  command: 'tail -n 20 logs/app.log',
  isDestructive: false,
  description: 'Show the last 20 log lines.',
  requiresApproval: false,
};

const REQUEST = {
  schemaName: 'parsed_command',
  schema: ParsedCommandSchema,
  system: 'You are the stable system prompt.',
  user: 'show the logs',
  maxTokens: 256,
  timeoutMs: 1_000,
  what: 'parse the command',
};

function fakeAnthropic(captured: Array<Record<string, unknown>>, usage: Record<string, number>): Anthropic {
  return {
    messages: {
      parse: async (body: Record<string, unknown>) => {
        captured.push(body);
        return { parsed_output: ANSWER, stop_reason: 'end_turn', usage };
      },
    },
  } as unknown as Anthropic;
}

test('the Anthropic system prompt is one cached block with the same text', async () => {
  configurePromptCache(true);
  const captured: Array<Record<string, unknown>> = [];
  const provider = new AnthropicProvider('k', 'claude-sonnet-4-6', fakeAnthropic(captured, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1200, cache_creation_input_tokens: 0 }));
  const result = await provider.structured(REQUEST);
  assert.deepEqual(captured[0]?.['system'], [{ type: 'text', text: REQUEST.system, cache_control: { type: 'ephemeral' } }]);
  // The request (the part that changes) stays after the breakpoint, untouched.
  assert.deepEqual(captured[0]?.['messages'], [{ role: 'user', content: REQUEST.user }]);
  assert.equal(captured[0]?.['cache_control'], undefined, 'no top-level auto marker as well');
  assert.equal(result.cacheReadTokens, 1200);
  assert.equal(result.cacheWriteTokens, undefined);
  assert.equal(result.totalTokens, 10 + 1200 + 5, 'cached input still counts toward the total');
});

test('with llm.prompt_cache off the system prompt goes as the plain string it always was', async () => {
  configurePromptCache(false);
  try {
    const captured: Array<Record<string, unknown>> = [];
    const provider = new AnthropicProvider('k', 'claude-sonnet-4-6', fakeAnthropic(captured, { input_tokens: 10, output_tokens: 5 }));
    const result = await provider.structured(REQUEST);
    assert.equal(captured[0]?.['system'], REQUEST.system);
    assert.equal(result.totalTokens, 15);
    assert.equal(result.cacheReadTokens, undefined);
  } finally {
    configurePromptCache(true);
  }
  assert.equal(anthropicSystem('', true), '', 'an empty system prompt is never marked');
});

test('OpenAI: messages keep their order and cached prompt tokens are recorded', async () => {
  const captured: Array<Record<string, unknown>> = [];
  const client = {
    chat: {
      completions: {
        parse: async (body: Record<string, unknown>) => {
          captured.push(body);
          return {
            choices: [{ message: { parsed: ANSWER, refusal: null }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1500, completion_tokens: 40, total_tokens: 1540, prompt_tokens_details: { cached_tokens: 1024 } },
          };
        },
      },
    },
  } as unknown as OpenAI;
  const result = await new OpenAIProvider('k', 'gpt-4o-mini', client).structured(REQUEST);
  const messages = captured[0]?.['messages'] as Array<{ role: string; content: string }>;
  assert.deepEqual(messages.map((message) => message.role), ['system', 'user']);
  assert.equal(messages[0]?.content, REQUEST.system);
  assert.equal(result.cacheReadTokens, 1024);
});

test('cache read and write tokens are recorded in the spend ledger and shown', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cache-'));
  const ledger = new LlmSpendLedger({ stateDir });
  configureLlmBudget({ ledger });
  try {
    const inner: LlmProvider = {
      name: 'anthropic',
      model: 'claude-sonnet-4-6',
      structured: async () => ({ parsed: ANSWER, stopReason: 'end_turn', totalTokens: 2000, cacheReadTokens: 1500, cacheWriteTokens: 300 }),
    } as LlmProvider;
    const wrapped = budgetedProvider(inner, 'supervisor');
    await wrapped.structured(REQUEST);
    await wrapped.structured(REQUEST);
    const report = ledger.report();
    const entry = report.agents.find((agent) => agent.agent === 'supervisor');
    assert.equal(entry?.cacheRead, 3000);
    assert.equal(entry?.cacheWrite, 600);
    assert.match(formatSpend(report), new RegExp('prompt cache: 3000 read, 600 written'));
  } finally {
    configureLlmBudget(undefined);
  }
});
