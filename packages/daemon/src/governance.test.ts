/**
 * Data residency and the approved-model list (part 3 features 192-193).
 * The hard rules, each tested: refuse, never warn; refuse before any network
 * call (a fake fetch counts every request); every refusal audited; tool
 * servers refused the same way; and every provider the daemon builds is
 * wrapped (governance.coverage.test.ts).
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { z } from 'zod/v4';

import { AuditLog } from './audit-log';
import { configureDataMask } from './data-mask';
import {
  GovernanceRefusal,
  allowingRules,
  classifyRequest,
  configureGovernance,
  decideModelCall,
  decideToolCall,
  regionForHost,
  ruleMatches,
  withDataScope,
} from './governance';
import { GovernanceConfigSchema, ModelsConfigSchema, ResidencyConfigSchema } from './governance-config';
import { createProvider } from './llm';
import { addRedactedValue } from './logger';
import { McpHub, type McpClientLike } from './mcp-guy';

const Answer = z.object({ answer: z.string() });
let workspace: string;
let fetchCalls: string[] = [];
const realFetch = globalThis.fetch;

function installFakeFetch(): void {
  fetchCalls = [];
  globalThis.fetch = (async (input: unknown) => {
    fetchCalls.push(typeof input === 'string' ? input : String((input as { url?: string }).url ?? input));
    const body = { choices: [{ message: { role: 'assistant', content: JSON.stringify({ answer: 'ok' }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

function request(user: string, extra: Record<string, unknown> = {}) {
  return { schemaName: 'command_explanation', schema: Answer, system: 'Explain.', user, maxTokens: 50, timeoutMs: 5000, what: 'explain a command', ...extra };
}

function govern(raw: Record<string, unknown>): void {
  configureGovernance(GovernanceConfigSchema.parse(raw), { workspaceRoot: workspace });
}

function compatible(baseUrl: string, model = 'm1') {
  return createProvider({ provider: 'openai_compatible', api_key: '', model, base_url: baseUrl, schema_mode: 'json_object' }, 'analyzer');
}

function governanceEntries() {
  return new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).list({ type: 'governance_decision' });
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-gov-'));
  installFakeFetch();
  configureDataMask(undefined);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  configureGovernance(undefined);
  configureDataMask(undefined);
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('regions', () => {
  const residency = ResidencyConfigSchema.parse({ enabled: true, allowed_regions: ['eu'], endpoints: { 'eu.api.example.com': 'eu', '*.example.net': 'us', '*.west.example.net': 'eu' } });

  it('maps exact hosts, the longest wildcard, and this machine to local', () => {
    assert.equal(regionForHost('eu.api.example.com', residency), 'eu');
    assert.equal(regionForHost('a.example.net', residency), 'us');
    assert.equal(regionForHost('b.west.example.net', residency), 'eu');
    assert.equal(regionForHost('example.net', residency), undefined, 'a wildcard covers subdomains only');
    assert.equal(regionForHost('127.0.0.1', residency), 'local');
    assert.equal(regionForHost('localhost', residency), 'local');
    assert.equal(regionForHost('api.unknown.org', residency), undefined);
  });

  it('refuses an unknown region and a region not on the list', () => {
    const config = GovernanceConfigSchema.parse({ residency });
    const unknown = decideModelCall({ provider: 'openai', model: 'x', endpoint: 'https://api.unknown.org/v1' }, request('hi'), config);
    assert.equal(unknown.allowed, false);
    assert.equal(unknown.rule, 'residency');
    assert.match(unknown.reason, new RegExp('unknown'));
    const us = decideModelCall({ provider: 'openai', model: 'x', endpoint: 'https://a.example.net/v1' }, request('hi'), config);
    assert.equal(us.allowed, false);
    assert.equal(us.region, 'us');
    assert.equal(decideModelCall({ provider: 'openai', model: 'x', endpoint: 'https://eu.api.example.com/v1' }, request('hi'), config).allowed, true);
    assert.equal(decideModelCall({ provider: 'ollama', model: 'x', endpoint: 'http://127.0.0.1:11434' }, request('hi'), config).allowed, true);
  });

  it('refuses local too when allow_local is off and local is not listed', () => {
    const config = GovernanceConfigSchema.parse({ residency: { enabled: true, allowed_regions: ['eu'], allow_local: false } });
    assert.equal(decideModelCall({ provider: 'ollama', model: 'x', endpoint: 'http://127.0.0.1:11434' }, request('hi'), config).allowed, false);
  });

  it('allows everything when residency is off', () => {
    const config = GovernanceConfigSchema.parse({});
    assert.equal(decideModelCall({ provider: 'openai', model: 'x', endpoint: 'https://api.unknown.org/v1' }, request('hi'), config).allowed, true);
  });
});

describe('data classes', () => {
  const models = ModelsConfigSchema.parse({ enabled: true });

  it('is the default class with nothing to raise it', () => {
    assert.deepEqual(classifyRequest(request('restart nginx'), models).dataClass, 'internal');
  });

  it('a data-mask hit raises it, even with masking switched off', () => {
    configureDataMask({ enabled: false, emails: true, cards: true, jwts: true, phones: false, ips: false, llm: false, rules: [] });
    const result = classifyRequest(request('mail ops' + '@' + 'example.com about it'), models);
    assert.equal(result.dataClass, 'confidential');
    assert.ok(result.reasons.includes('mask_hit'));
  });

  it('a secret-shaped value raises it to secret', () => {
    const value = 'gov-runtime-value-' + 'x'.repeat(12);
    addRedactedValue(value);
    const result = classifyRequest(request('the value is ' + value), models);
    assert.equal(result.dataClass, 'secret');
  });

  it('a label raises the class and never lowers what was detected', () => {
    assert.equal(classifyRequest(request('hello', { dataClass: 'confidential' }), models).dataClass, 'confidential');
    assert.equal(classifyRequest(request('mail a' + '@' + 'example.com', { dataClass: 'public' }), models).dataClass, 'confidential');
    assert.equal(withDataScope({ label: 'secret' }, () => classifyRequest(request('hello'), models).dataClass), 'secret');
    // Nested scopes keep the more sensitive label.
    assert.equal(withDataScope({ label: 'secret' }, () => withDataScope({ label: 'public' }, () => classifyRequest(request('hello'), models).dataClass)), 'secret');
  });

  it('the catalog tier of the service sets it, and an unknown service is tier 1', () => {
    fs.mkdirSync(path.join(workspace, '.vigyl'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.vigyl', 'catalog.json'), JSON.stringify({ services: [{ name: 'billing', tier: 1 }, { name: 'docs', tier: 4 }] }));
    configureGovernance(GovernanceConfigSchema.parse({ models: { enabled: true, tier_classes: { '4': 'public' } } }), { workspaceRoot: workspace });
    const tiered = ModelsConfigSchema.parse({ enabled: true, default_class: 'public', tier_classes: { '4': 'public' } });
    assert.equal(withDataScope({ service: 'billing' }, () => classifyRequest(request('hello'), tiered).dataClass), 'confidential');
    assert.equal(withDataScope({ service: 'docs' }, () => classifyRequest(request('hello'), tiered).dataClass), 'public');
    assert.equal(withDataScope({ service: 'nowhere' }, () => classifyRequest(request('hello'), tiered).dataClass), 'confidential');
  });
});

describe('approved models', () => {
  it('matches provider:model, provider:* and a prefix', () => {
    assert.equal(ruleMatches('openai:gpt-4o-mini', 'openai', 'gpt-4o-mini'), true);
    assert.equal(ruleMatches('openai:gpt-4o-mini', 'openai', 'gpt-4o'), false);
    assert.equal(ruleMatches('ollama:*', 'ollama', 'llama3'), true);
    assert.equal(ruleMatches('ollama:llama*', 'ollama', 'llama3.1'), true);
    assert.equal(ruleMatches('ollama:llama*', 'ollama', 'qwen'), false);
    assert.equal(ruleMatches('*:*', 'gemini', 'anything'), true);
    assert.equal(ruleMatches('anthropic:*', 'openai', 'gpt'), false);
  });

  it('allows a model only for the classes it lists', () => {
    const models = ModelsConfigSchema.parse({ enabled: true, allow: [{ model: 'openai:*', classes: ['public', 'internal'] }, { model: 'ollama:*', classes: ['public', 'internal', 'confidential', 'secret'] }] });
    assert.deepEqual(allowingRules(models, 'openai', 'gpt-4o-mini', 'internal'), ['openai:*']);
    assert.deepEqual(allowingRules(models, 'openai', 'gpt-4o-mini', 'confidential'), []);
    assert.deepEqual(allowingRules(models, 'ollama', 'llama3', 'secret'), ['ollama:*']);
    assert.deepEqual(allowingRules(models, 'gemini', 'x', 'public'), []);
  });
});

describe('enforced before anything is sent', () => {
  it('the fake fetch sees an allowed call, so it would see a refused one', async () => {
    govern({ residency: { enabled: true, allowed_regions: ['eu'], endpoints: { 'llm.example.eu': 'eu' } } });
    const answer = await compatible('https://llm.example.eu/v1').structured(request('hello'));
    assert.deepEqual(answer.parsed, { answer: 'ok' });
    assert.equal(fetchCalls.length, 1);
  });

  it('residency refuses a model endpoint in another region: thrown, nothing sent, audited', async () => {
    govern({ residency: { enabled: true, allowed_regions: ['eu'], endpoints: { 'llm.example.us': 'us' } } });
    await assert.rejects(compatible('https://llm.example.us/v1').structured(request('hello')), (err: unknown) => {
      assert.ok(err instanceof GovernanceRefusal);
      assert.equal(err.kind, 'governance');
      assert.match(err.message, new RegExp('Nothing was sent'));
      return true;
    });
    assert.equal(fetchCalls.length, 0);
    const entries = governanceEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.outcome, 'denied');
    assert.equal(entries[0]?.detail['rule'], 'residency');
    assert.equal(entries[0]?.detail['region'], 'us');
    assert.equal(entries[0]?.target, 'openai_compatible:m1');
  });

  it('residency refuses an endpoint whose region is unknown', async () => {
    govern({ residency: { enabled: true, allowed_regions: ['eu'] } });
    await assert.rejects(compatible('https://llm.nowhere.org/v1').structured(request('hello')), GovernanceRefusal);
    assert.equal(fetchCalls.length, 0);
  });

  it('refuses an OpenAI and an Anthropic call before the SDK sends anything', async () => {
    govern({ residency: { enabled: true, allowed_regions: ['eu'] } });
    const openai = createProvider({ provider: 'openai', api_key: 'not-a-real-value', model: 'gpt-x' }, 'supervisor');
    const anthropic = createProvider({ provider: 'anthropic', api_key: 'not-a-real-value', model: 'claude-x' }, 'supervisor');
    await assert.rejects(openai.structured(request('hello')), GovernanceRefusal);
    await assert.rejects(anthropic.structured(request('hello')), GovernanceRefusal);
    assert.equal(fetchCalls.length, 0);
    // With the region allowed the SDK does send (to the fake): the refusal above was the policy, not a dead network.
    govern({ residency: { enabled: true, allowed_regions: ['us'], endpoints: { 'api.openai.com': 'us' } } });
    await createProvider({ provider: 'openai', api_key: 'not-a-real-value', model: 'gpt-x' }, 'supervisor').structured(request('hello')).catch(() => undefined);
    assert.ok(fetchCalls.length >= 1);
    assert.ok(fetchCalls.every((url) => url.startsWith('https://api.openai.com/')), 'the SDK sent to the endpoint residency checked');
  });

  it('the approved-model list refuses a model not on it, and one not approved for the class', async () => {
    govern({ models: { enabled: true, allow: [{ model: 'openai_compatible:m1', classes: ['public', 'internal'] }] } });
    await assert.rejects(compatible('https://llm.example.eu/v1', 'm2').structured(request('hello')), (err: unknown) => {
      assert.ok(err instanceof GovernanceRefusal);
      assert.equal(err.decision.rule, 'models');
      return true;
    });
    await assert.rejects(compatible('https://llm.example.eu/v1', 'm1').structured(request('write to a' + '@' + 'example.com')), (err: unknown) => {
      assert.ok(err instanceof GovernanceRefusal);
      assert.equal(err.decision.dataClass, 'confidential');
      return true;
    });
    await assert.rejects(compatible('https://llm.example.eu/v1', 'm1').structured(request('hello', { dataClass: 'secret' })), GovernanceRefusal);
    assert.equal(fetchCalls.length, 0);
    const answer = await compatible('https://llm.example.eu/v1', 'm1').structured(request('hello'));
    assert.deepEqual(answer.parsed, { answer: 'ok' });
    assert.equal(fetchCalls.length, 1);
    const entries = governanceEntries();
    assert.equal(entries.length, 3);
    assert.ok(entries.every((entry) => entry.detail['rule'] === 'models' && entry.outcome === 'denied'));
  });

  it('classifies before masking: a request with an email is refused even though the model would only see the mask', async () => {
    govern({ models: { enabled: true, allow: [{ model: 'openai_compatible:*', classes: ['internal'] }] } });
    await assert.rejects(compatible('https://llm.example.eu/v1').structured(request('ping b' + '@' + 'example.org')), GovernanceRefusal);
    assert.equal(fetchCalls.length, 0);
  });

  it('a provider built without an agent is governed too', async () => {
    govern({ residency: { enabled: true, allowed_regions: ['eu'] } });
    const bare = createProvider({ provider: 'openai_compatible', api_key: '', model: 'm', base_url: 'https://llm.nowhere.org/v1', schema_mode: 'json_object' });
    await assert.rejects(bare.structured(request('hello')), GovernanceRefusal);
    assert.equal(fetchCalls.length, 0);
  });
});

describe('tool servers', () => {
  const calls: string[] = [];
  const factory = async (): Promise<McpClientLike> => ({
    listTools: async () => ({ tools: [{ name: 'svc_read', annotations: { readOnlyHint: true } }] }),
    callTool: async ({ name }) => {
      calls.push(name);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
    close: async () => undefined,
  });

  async function hub(region?: string): Promise<McpHub> {
    calls.length = 0;
    const h = new McpHub([{ name: 'svc', command: 'unused', args: [], env: {}, ...(region === undefined ? {} : { region }) }], { factory });
    await h.init();
    return h;
  }

  it('refuses a server that declares no region, before it is called, and audits it', async () => {
    govern({ residency: { enabled: true, allowed_regions: ['eu'] } });
    const h = await hub();
    await assert.rejects(h.callTool('svc_read', {}), (err: unknown) => {
      assert.ok(err instanceof GovernanceRefusal);
      assert.match(err.message, new RegExp('declares no region'));
      return true;
    });
    assert.deepEqual(calls, []);
    const entries = governanceEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.detail['kind'], 'tool');
    assert.equal(entries[0]?.detail['server'], 'svc');
  });

  it('refuses a server in a region not allowed, and allows one that is', async () => {
    govern({ residency: { enabled: true, allowed_regions: ['eu'] } });
    await assert.rejects((await hub('us')).callTool('svc_read', {}), GovernanceRefusal);
    assert.deepEqual(calls, []);
    const allowed = await hub('eu');
    await allowed.callTool('svc_read', {});
    assert.deepEqual(calls, ['svc_read']);
  });

  it('tool_regions overrides what the server declares; tool_allowed_regions narrows the list', () => {
    const config = GovernanceConfigSchema.parse({ residency: { enabled: true, allowed_regions: ['eu', 'us'], tool_allowed_regions: ['eu'], tool_regions: { svc: 'us' } } });
    assert.equal(decideToolCall({ name: 'svc', region: 'eu' }, config).allowed, false);
    assert.equal(decideToolCall({ name: 'other', region: 'eu' }, config).allowed, true);
    assert.equal(decideToolCall({ name: 'remote', url: 'https://mcp.example.eu/mcp' }, GovernanceConfigSchema.parse({ residency: { enabled: true, allowed_regions: ['eu'], endpoints: { 'mcp.example.eu': 'eu' } } })).allowed, true);
    assert.equal(decideToolCall({ name: 'svc' }, GovernanceConfigSchema.parse({})).allowed, true, 'off allows');
  });
});
