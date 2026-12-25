import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod/v4';
import { VigylConfigSchema, modelChainSpecs, resolveLlm } from './config';
import { SupervisorError } from './errors';
import type { LlmProvider } from './llm';
import { abEligible, createAgentProvider, routedProvider, shouldFallBack, type RouteEntry } from './model-routing';

const schema = z.object({ text: z.string() });
const req = (schemaName: string, user = 'hello') => ({ schemaName, schema, system: 'sys', user, maxTokens: 10, timeoutMs: 1000, what: 'answer' });

function provider(label: string, calls: string[], fail?: SupervisorError['kind']): LlmProvider {
  return {
    name: 'openai',
    model: label,
    async structured(r) {
      calls.push(label);
      if (fail !== undefined) throw new SupervisorError(label + ' failed', fail);
      return { parsed: r.schema.parse({ text: label }), stopReason: 'stop', totalTokens: 1 };
    },
  };
}

const entry = (p: LlmProvider, local = false): RouteEntry => ({ provider: p, local, label: p.model });

describe('model routing and fallback', () => {
  it('falls back in order on provider errors', async () => {
    const calls: string[] = [];
    const routed = routedProvider({ agent: 'supervisor', entries: [entry(provider('a', calls, 'timeout')), entry(provider('b', calls, 'rate_limit')), entry(provider('c', calls))] });
    const answer = await routed.structured(req('parsed_command'));
    assert.deepEqual(calls, ['a', 'b', 'c']);
    assert.equal(answer.parsed?.text, 'c');
  });

  it('never falls back on output that failed validation, the budget or offline mode', async () => {
    for (const kind of ['invalid_output', 'budget', 'offline'] as const) {
      const calls: string[] = [];
      const routed = routedProvider({ agent: 'supervisor', entries: [entry(provider('a', calls, kind)), entry(provider('b', calls))] });
      await assert.rejects(routed.structured(req('parsed_command')), (err: unknown) => err instanceof SupervisorError && err.kind === kind);
      assert.deepEqual(calls, ['a'], kind + ' must not reach the next model');
    }
    assert.equal(shouldFallBack(new Error('plain')), false);
  });

  it('the last model failing rethrows its error', async () => {
    const calls: string[] = [];
    const routed = routedProvider({ agent: 'x', entries: [entry(provider('a', calls, 'connection')), entry(provider('b', calls, 'api'))] });
    await assert.rejects(routed.structured(req('log_analysis')), (err: unknown) => err instanceof SupervisorError && err.kind === 'api');
  });

  it('A/B never takes a destructive decision, whatever the percentage', async () => {
    for (const feature of ['parsed_command', 'patch_proposal', 'tool_choice', 'second_opinion', 'confidence', 'agent_step', 'schedule_spec', 'something_new']) {
      assert.equal(abEligible(feature), false, feature);
      const calls: string[] = [];
      const routed = routedProvider({ agent: 'supervisor', entries: [entry(provider('primary', calls))], ab: { provider: provider('candidate', calls), percent: 50, label: 'candidate' }, random: () => 0 });
      await routed.structured(req(feature));
      assert.deepEqual(calls, ['primary'], feature + ' went to the candidate');
    }
  });

  it('A/B sends an eligible share to the candidate, which falls back to the primary on a provider error', async () => {
    const calls: string[] = [];
    const routed = routedProvider({ agent: 'analyzer', entries: [entry(provider('primary', calls))], ab: { provider: provider('candidate', calls), percent: 10, label: 'candidate' }, random: () => 0.05 });
    assert.equal((await routed.structured(req('log_analysis'))).parsed?.text, 'candidate');
    const notChosen = routedProvider({ agent: 'analyzer', entries: [entry(provider('primary', calls))], ab: { provider: provider('candidate', calls), percent: 10, label: 'candidate' }, random: () => 0.5 });
    assert.equal((await notChosen.structured(req('log_analysis'))).parsed?.text, 'primary');
    const failing = routedProvider({ agent: 'analyzer', entries: [entry(provider('primary', calls))], ab: { provider: provider('candidate', calls, 'timeout'), percent: 10, label: 'candidate' }, random: () => 0 });
    assert.equal((await failing.structured(req('log_analysis'))).parsed?.text, 'primary');
    const narrowed = routedProvider({ agent: 'analyzer', entries: [entry(provider('primary', calls))], ab: { provider: provider('candidate', calls), percent: 50, features: ['status_update'], label: 'candidate' }, random: () => 0 });
    assert.equal((await narrowed.structured(req('log_analysis'))).parsed?.text, 'primary');
  });

  it('sensitive data goes to local models only, or is refused when there is none', async () => {
    const calls: string[] = [];
    const isSensitive = (text: string) => text.includes('@example.com');
    const entries = [entry(provider('cloud', calls)), entry(provider('local', calls), true)];
    const only = routedProvider({ agent: 'investigate', entries, sensitive: 'local_only', isSensitive });
    assert.equal((await only.structured(req('investigation_hypotheses', 'mail ops@example.com'))).parsed?.text, 'local');
    assert.equal((await only.structured(req('investigation_hypotheses', 'nothing private'))).parsed?.text, 'cloud');
    const none = routedProvider({ agent: 'investigate', entries: [entry(provider('cloud', calls))], sensitive: 'local_only', isSensitive });
    await assert.rejects(none.structured(req('investigation_hypotheses', 'ops@example.com')), (err: unknown) => err instanceof SupervisorError && err.kind === 'offline');
    const prefer = routedProvider({ agent: 'investigate', entries: [entry(provider('cloud', calls)), entry(provider('local', calls, 'connection'), true)], sensitive: 'prefer_local', isSensitive });
    assert.equal((await prefer.structured(req('investigation_hypotheses', 'ops@example.com'))).parsed?.text, 'cloud', 'prefer_local falls back to the list');
  });

  it('config: an agent takes a list, its first entry is the primary, and nothing changes without routing', () => {
    const base = {
      workspace_root: process.cwd(),
      telegram: { bot_token: 'x', allowed_chat_ids: [] },
      provider: 'anthropic',
      anthropic: { api_key: 'k', model: 'claude-haiku-4-5' },
      ollama: { base_url: 'http://127.0.0.1:11434', model: 'llama3.1' },
    };
    const config = VigylConfigSchema.parse({ ...base, llm: { agents: { supervisor: ['anthropic:claude-sonnet-4-5', 'ollama:llama3.1'] }, routing: { ab: [{ agent: 'analyzer', candidate: 'ollama:llama3.1', percent: 10 }] } } });
    assert.deepEqual(modelChainSpecs(config.llm?.agents?.supervisor), ['anthropic:claude-sonnet-4-5', 'ollama:llama3.1']);
    assert.equal(resolveLlm(config, 'supervisor').model, 'claude-sonnet-4-5');
    assert.equal(createAgentProvider(config, 'supervisor').model, 'claude-sonnet-4-5');
    assert.equal(VigylConfigSchema.safeParse({ ...base, llm: { agents: { supervisor: [] } } }).success, false);
    assert.equal(VigylConfigSchema.safeParse({ ...base, llm: { routing: { ab: [{ agent: 'analyzer', candidate: 'ollama:x', percent: 80 }] } } }).success, false, 'A/B is capped at 50%');
    const plain = VigylConfigSchema.parse(base);
    assert.equal(createAgentProvider(plain, 'analyzer').model, 'claude-haiku-4-5');
  });
});
