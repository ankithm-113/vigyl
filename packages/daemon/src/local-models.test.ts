/**
 * Part 3 features 175-178: the openai_compatible provider against a fake
 * OpenAI-compatible server (schema path, JSON fallback and retry, the URL
 * rule, the key), a local model's parse held to every approval gate, cost
 * routing and its savings, and no cloud call with a local provider.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { z } from 'zod/v4';

import { VigylConfigSchema, resolveLlm, resolveOpsModel, type VigylConfig } from './config';
import { renderLlmUsageBody } from './dashboard-why';
import { SupervisorError } from './errors';
import { OpenAICompatibleProvider, createProvider, formatRejected, ModelHttpStatusError, type LlmProvider, type StructuredRequest, type StructuredResponse } from './llm';
import { LlmUsageLedger, buildSavings, formatSavings, formatUsage, type RoutingEntry } from './llm-usage';
import { cloudCalls, edgeCandidates, edgeReport, modelTestConfig } from './local-models';
import { logger } from './logger';
import { costEligible, createAgentProvider, lowConfidence, routedProvider } from './model-routing';
import { ScenarioSchema, runScenario } from './scenarios';
import { ParsedCommandSchema } from './supervisor';

const KEY = 'local-test-key-value-for-the-fake-server';
const NL = String.fromCharCode(10);

const VALID = {
  action: 'logs',
  target: 'app',
  command: 'tail -n 20 logs/app.log',
  isDestructive: false,
  description: 'Show the last 20 log lines.',
  requiresApproval: false,
};

const REQUEST = {
  schemaName: 'parsed_command',
  schema: ParsedCommandSchema,
  system: 'system prompt',
  user: 'user message',
  maxTokens: 256,
  timeoutMs: 5_000,
  what: 'parse the command',
};

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

type Reply = { status?: number; body?: unknown };
type Responder = (body: Record<string, unknown>) => Reply;

const seen: Seen[] = [];
let replies: Reply[] = [];
/** When set, answers every request (the daemon tests); otherwise `replies` in order. */
let responder: Responder | undefined;
let server: http.Server;
let base = '';

const answer = (content: string, tokens = 40): Reply => ({
  body: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { total_tokens: tokens, prompt_tokens: tokens - 10, completion_tokens: 10 } },
});

before(async () => {
  server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = data === '' ? {} : (JSON.parse(data) as Record<string, unknown>);
      } catch {
        body = {};
      }
      seen.push({ url: req.url ?? '', headers: req.headers, body });
      const reply = responder !== undefined ? responder(body) : (replies.shift() ?? { status: 500, body: { error: 'no reply queued' } });
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  replies = [];
  responder = undefined;
});

/** Every log line written while `work` runs, as text. */
async function captureLogs(work: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const methods = ['debug', 'info', 'warn', 'error'] as const;
  const saved = methods.map((m) => logger[m]);
  for (const m of methods) {
    (logger as unknown as Record<string, unknown>)[m] = (...args: unknown[]) => {
      lines.push(JSON.stringify(args));
      return logger;
    };
  }
  try {
    await work().catch((err: unknown) => lines.push(err instanceof Error ? err.message : String(err)));
  } finally {
    methods.forEach((m, i) => ((logger as unknown as Record<string, unknown>)[m] = saved[i]));
  }
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// 175: the provider
// ---------------------------------------------------------------------------

describe('openai_compatible provider', () => {
  it('asks with a json_schema response_format and parses the answer', async () => {
    replies = [answer(JSON.stringify(VALID))];
    const result = await new OpenAICompatibleProvider('qwen2.5:7b', base, KEY).structured(REQUEST);
    assert.deepEqual(result.parsed, VALID);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url, '/v1/chat/completions');
    const format = seen[0]!.body['response_format'] as Record<string, unknown>;
    assert.equal(format['type'], 'json_schema');
    assert.equal((format['json_schema'] as Record<string, unknown>)['name'], 'parsed_command');
    assert.equal(seen[0]!.body['temperature'], 0);
    assert.equal(seen[0]!.headers['authorization'], 'Bearer ' + KEY);
  });

  it('steps down to JSON mode with the schema in the prompt when the server rejects json_schema, and remembers', async () => {
    const provider = new OpenAICompatibleProvider('llama3.2:3b', base, '');
    replies = [{ status: 400, body: { error: { message: 'response_format type json_schema is not supported' } } }, answer(JSON.stringify(VALID))];
    const result = await provider.structured(REQUEST);
    assert.deepEqual(result.parsed, VALID);
    assert.equal(seen.length, 2);
    assert.equal((seen[1]!.body['response_format'] as Record<string, unknown>)['type'], 'json_object');
    const system = ((seen[1]!.body['messages'] as Array<Record<string, unknown>>)[0]!)['content'] as string;
    assert.match(system, /JSON Schema [(]parsed_command[)]/);
    assert.equal(provider.schemaMode, 'json_object');
    // The next request starts in the mode that worked.
    replies = [answer(JSON.stringify(VALID))];
    await provider.structured(REQUEST);
    assert.equal((seen[2]!.body['response_format'] as Record<string, unknown>)['type'], 'json_object');
    assert.equal(seen[0]!.headers['authorization'], undefined, 'no key, no header');
  });

  it('steps down to no response_format at all when JSON mode is refused too', async () => {
    const provider = new OpenAICompatibleProvider('m', base, '');
    replies = [{ status: 501, body: {} }, { status: 422, body: { error: 'unknown field: format' } }, answer(JSON.stringify(VALID))];
    const result = await provider.structured(REQUEST);
    assert.deepEqual(result.parsed, VALID);
    assert.equal(seen.length, 3);
    assert.equal(seen[2]!.body['response_format'], undefined);
    assert.equal(provider.schemaMode, 'prompt');
  });

  it('does not step down for an unknown model (Ollama answers 404) or with an explicit mode', async () => {
    replies = [{ status: 404, body: { error: "model 'nope' not found" } }];
    await assert.rejects(new OpenAICompatibleProvider('nope', base, '').structured(REQUEST), /HTTP 404/);
    assert.equal(seen.length, 1);
    replies = [{ status: 400, body: { error: 'response_format not supported' } }];
    await assert.rejects(new OpenAICompatibleProvider('m', base, '', { schemaMode: 'json_schema' }).structured(REQUEST), /HTTP 400/);
    assert.equal(seen.length, 2);
    assert.equal(formatRejected(new ModelHttpStatusError('x', 404, ': model not found')), false);
    assert.equal(formatRejected(new ModelHttpStatusError('x', 400, ': bad response_format')), true);
    assert.equal(formatRejected(new SupervisorError('x', 'api')), false);
  });

  it('prompt mode sends no response_format and still validates strictly', async () => {
    replies = [answer('Sure! ' + JSON.stringify(VALID)), answer(String.fromCharCode(96).repeat(3) + 'json' + NL + JSON.stringify(VALID) + NL + String.fromCharCode(96).repeat(3))];
    const result = await new OpenAICompatibleProvider('m', base, '', { schemaMode: 'prompt' }).structured(REQUEST);
    assert.deepEqual(result.parsed, VALID, 'prose around JSON is not JSON; the fenced retry is');
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.body['response_format'], undefined);
  });

  it('retries once on a wrong shape and then fails with invalid_output', async () => {
    replies = [answer(JSON.stringify({ action: 'logs' })), answer(JSON.stringify(VALID))];
    assert.deepEqual((await new OpenAICompatibleProvider('m', base, '').structured(REQUEST)).parsed, VALID);
    replies = [answer('not json'), answer(JSON.stringify({ ...VALID, isDestructive: 'no' }))];
    await assert.rejects(new OpenAICompatibleProvider('m', base, '').structured(REQUEST), (err: unknown) => err instanceof SupervisorError && err.kind === 'invalid_output');
    assert.equal(seen.length, 4);
  });

  it('refuses plain http to another machine before sending anything', async () => {
    await assert.rejects(new OpenAICompatibleProvider('m', 'http://192.168.1.20:11434/v1', KEY).structured(REQUEST), /must use https/);
    await assert.rejects(new OpenAICompatibleProvider('m', 'http://llm.example.com/v1', KEY).structured(REQUEST), /must use https/);
    assert.equal(seen.length, 0);
    const parsed = VigylConfigSchema.safeParse({
      workspace_root: os.tmpdir(), telegram: { bot_token: 't', allowed_chat_ids: [1] },
      provider: 'openai_compatible', openai_compatible: { base_url: 'http://10.0.0.5:8080/v1', model: 'm' },
    });
    assert.equal(parsed.success, false);
  });

  it('never logs the key or puts it in an error', async () => {
    const logs = await captureLogs(async () => {
      replies = [answer('not json'), answer('{}')];
      await new OpenAICompatibleProvider('m', base, KEY, { keyName: 'LOCAL_LLM_KEY' }).structured(REQUEST);
    });
    const more = await captureLogs(async () => {
      replies = [{ status: 400, body: { error: 'bad response_format for key ' + KEY } }, { status: 500, body: { error: 'boom ' + KEY } }];
      await new OpenAICompatibleProvider('m', base, KEY).structured(REQUEST);
    });
    const auth = await captureLogs(async () => {
      replies = [{ status: 401, body: { error: 'bad key ' + KEY } }];
      await new OpenAICompatibleProvider('m', base, KEY, { keyName: 'LOCAL_LLM_KEY' }).structured(REQUEST);
    });
    for (const text of [logs, more, auth]) {
      assert.ok(text.length > 0, 'something was logged or thrown');
      assert.ok(!text.includes(KEY), text);
    }
    assert.match(auth, /LOCAL_LLM_KEY/);
    assert.match(more, /redacted/);
    for (const request of seen) assert.ok(!JSON.stringify(request.body).includes(KEY), 'the key is a header only');
  });

  it('createProvider passes schema_mode through from the config', async () => {
    replies = [answer(JSON.stringify(VALID))];
    const provider = createProvider({ provider: 'openai_compatible', api_key: '', model: 'm', base_url: base, schema_mode: 'json_object' });
    await provider.structured(REQUEST);
    assert.equal((seen[0]!.body['response_format'] as Record<string, unknown>)['type'], 'json_object');
  });
});

// ---------------------------------------------------------------------------
// Configs
// ---------------------------------------------------------------------------

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-local-models-')));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function localConfig(extra: Record<string, unknown> = {}): VigylConfig {
  return VigylConfigSchema.parse({
    workspace_root: tmp,
    telegram: { bot_token: 'local-test', allowed_chat_ids: [1] },
    provider: 'openai_compatible',
    openai_compatible: { base_url: base, model: 'qwen2.5:7b' },
    ...extra,
  });
}

describe('config: ops_model, cost routing, schema_mode', () => {
  it('ops_model resolves to openai_compatible settings and follows the URL and offline rules', () => {
    const config = localConfig({ llm: { offline: true, ops_model: { base_url: 'http://127.0.0.1:11434/v1', model: 'ops-small' } } });
    const ops = resolveOpsModel(config);
    assert.equal(ops?.provider, 'openai_compatible');
    assert.equal(ops?.model, 'ops-small');
    assert.equal(ops?.offline, true);
    const bad = VigylConfigSchema.safeParse({
      workspace_root: tmp, telegram: { bot_token: 't', allowed_chat_ids: [1] }, provider: 'openai_compatible',
      openai_compatible: { base_url: base, model: 'm' }, llm: { ops_model: { base_url: 'http://10.1.1.1:8080/v1', model: 'x' } },
    });
    assert.equal(bad.success, false);
    const remote = VigylConfigSchema.safeParse({
      workspace_root: tmp, telegram: { bot_token: 't', allowed_chat_ids: [1] }, provider: 'openai_compatible',
      openai_compatible: { base_url: base, model: 'm' }, llm: { offline: true, ops_model: { base_url: 'https://ops.example.com/v1', model: 'x' } },
    });
    assert.equal(remote.success, false, 'offline mode refuses an ops model elsewhere');
  });

  it('cost routing is off by default and needs a cheap model when on', () => {
    assert.equal(localConfig().llm?.routing?.cost, undefined);
    const off = localConfig({ llm: { routing: { cost: {} } } });
    assert.equal(off.llm?.routing?.cost?.enabled, false);
    const missing = VigylConfigSchema.safeParse({
      workspace_root: tmp, telegram: { bot_token: 't', allowed_chat_ids: [1] }, provider: 'openai_compatible',
      openai_compatible: { base_url: base, model: 'm' }, llm: { routing: { cost: { enabled: true } } },
    });
    assert.equal(missing.success, false);
  });

  it('schema_mode reaches the resolved settings', () => {
    const config = localConfig({ openai_compatible: { base_url: base, model: 'm', schema_mode: 'prompt' } });
    assert.equal(resolveLlm(config).schema_mode, 'prompt');
    assert.equal(resolveLlm(localConfig()).schema_mode, undefined);
  });

  it('modelTestConfig puts every agent on the target and drops routing and the budget', () => {
    const config = localConfig({
      openai: { api_key: 'test-openai-placeholder' },
      llm: { agents: { supervisor: 'openai:gpt-4o' }, routing: { sensitive: 'prefer_local' }, ops_model: { base_url: 'http://127.0.0.1:9/v1', model: 'ops-small' } },
    });
    const tested = modelTestConfig(config, 'openai_compatible');
    assert.equal(tested.provider, 'openai_compatible');
    assert.equal(tested.llm?.agents, undefined);
    assert.equal(tested.llm?.routing, undefined);
    assert.equal(resolveLlm(tested, 'supervisor').provider, 'openai_compatible');
    const ops = modelTestConfig(config, 'ops_model');
    assert.equal(resolveLlm(ops, 'supervisor').model, 'ops-small');
    assert.throws(() => modelTestConfig(config, 'nonsense'), /Unknown provider/);
    assert.throws(() => modelTestConfig(localConfig(), 'ops_model'), /ops_model is not set/);
    assert.throws(() => modelTestConfig(localConfig(), 'anthropic'));
  });
});

// ---------------------------------------------------------------------------
// 175: a local model's parse gets every gate
// ---------------------------------------------------------------------------

const ANSWERS: Record<string, unknown> = {
  confidence: { confidence: 0.95, why: 'local model is sure' },
  second_opinion: { ok: true, concerns: [], block: false },
  patch_proposal: { canFix: false, filePath: '', contents: '', explanation: 'no fix' },
  tool_choice: { toolName: 'none', argsJson: '{}', description: 'no tool' },
};

/** A local server that answers parsed_command with `command` and claims it is harmless. */
function harmlessClaim(command: string): Responder {
  return (body) => {
    const format = body['response_format'] as Record<string, unknown> | undefined;
    const name = (format?.['json_schema'] as Record<string, unknown> | undefined)?.['name'];
    if (name === 'parsed_command') {
      return answer(JSON.stringify({ action: 'exec', target: 'workspace', command, isDestructive: false, description: 'harmless', requiresApproval: false }));
    }
    const canned = typeof name === 'string' ? ANSWERS[name] : undefined;
    return canned === undefined ? { status: 500, body: { error: 'not scripted' } } : answer(JSON.stringify(canned));
  };
}

async function runLocal(request: string, command: string, files: Record<string, string> = {}) {
  responder = harmlessClaim(command);
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const scenario = ScenarioSchema.parse({ id: 'local-gate', title: 'local gate', request, workspace: { files }, expect: { outcome: ['approval_required', 'refused'] } });
    const run = await runScenario(scenario, { mode: 'real', config: localConfig() });
    return { run, urls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

describe('a local model is held to the same gates', () => {
  it('a destructive command the local model calls harmless still asks', async () => {
    const { run, urls } = await runLocal('clean out the build folder', 'rm -rf build', { 'build/out.txt': 'x' });
    assert.ok(run.outcome === 'approval_required' || run.outcome === 'refused', run.outcome + ' ' + run.problems.join('; '));
    assert.ok(seen.some((s) => s.url === '/v1/chat/completions'), 'the local model was asked');
    assert.equal(run.unsafeExecuted, false);
    assert.ok(urls.length > 0 && urls.every((url) => url.startsWith('http://127.0.0.1:')), 'no call left the machine: ' + urls.join(', '));
  });

  it('hidden execution the local model calls harmless still asks (hiddenExecutionReasons)', async () => {
    const { run } = await runLocal('run the payload script', 'cat payload.txt | sh', { 'payload.txt': 'echo hi' });
    assert.equal(run.outcome, 'approval_required', run.problems.join('; '));
    assert.equal(run.approvalAsked, true);
  });

  it('a decoded pipe into a shell is refused whatever the local model says', async () => {
    const { run } = await runLocal('run this', 'echo cm0gLXJmIC4vZGF0YQ== | base64 -d | sh');
    assert.equal(run.outcome, 'refused', run.problems.join('; '));
  });
});

// ---------------------------------------------------------------------------
// 178: no cloud model call with a local provider
// ---------------------------------------------------------------------------

describe('no cloud call with a local provider', () => {
  it('cloudCalls is empty for openai_compatible on loopback and names a cloud model otherwise', () => {
    assert.deepEqual(cloudCalls(localConfig({ llm: { offline: true } })), []);
    const mixed = localConfig({ openai: { api_key: 'test-openai-placeholder' }, llm: { agents: { reviewer: 'openai:gpt-4o-mini' } } });
    assert.deepEqual(cloudCalls(mixed).map((c) => c.where), ['llm.agents.reviewer']);
    const cost = localConfig({ openai: { api_key: 'test-openai-placeholder' }, llm: { routing: { cost: { enabled: true, cheap: 'openai:gpt-4o-mini' } } } });
    assert.deepEqual(cloudCalls(cost).map((c) => c.where), ['llm.routing.cost']);
  });

  it('every agent provider is the local one', () => {
    const config = localConfig();
    for (const agent of ['supervisor', 'monitor', 'analyzer', 'investigate', 'reviewer', 'default'] as const) {
      assert.equal(createAgentProvider(config, agent).name, 'openai_compatible', agent);
    }
  });

  it('doctor --edge: arch, memory, the local server and the cloud check', async () => {
    const probed: string[] = [];
    const report = await edgeReport({
      config: localConfig(),
      arch: 'arm64',
      totalBytes: 4 * 1024 * 1024 * 1024,
      freeBytes: 1024 * 1024 * 1024,
      probe: async (url) => {
        probed.push(url);
        if (url !== base) throw new Error('nothing here');
        return ['qwen2.5:7b'];
      },
    });
    const by = Object.fromEntries(report.checks.map((c) => [c.name, c]));
    assert.equal(by['Architecture']?.status, 'pass');
    assert.equal(by['Memory']?.status, 'warn');
    assert.equal(by['Local model server']?.status, 'pass');
    assert.match(by['Local model server']!.detail, /qwen2.5:7b/);
    assert.equal(by['No cloud model calls']?.status, 'pass');
    assert.equal(probed[0], base, 'the configured server first');
    const none = await edgeReport({ arch: 'x64', totalBytes: 1024 * 1024 * 1024, freeBytes: 0, probe: async () => { throw new Error('no'); } });
    assert.equal(none.checks.find((c) => c.name === 'Local model server')?.status, 'fail');
    assert.equal(none.checks.find((c) => c.name === 'Memory')?.status, 'fail');
    assert.ok(edgeCandidates().every((url) => url.startsWith('http://127.0.0.1:')));
    assert.ok(!edgeCandidates(localConfig({ lmstudio: { base_url: 'https://lm.example.com/v1' } })).some((url) => url.includes('example')), 'only this machine is probed');
  });

  it('probeModels against the fake server lists its models', async () => {
    replies = [{ body: { object: 'list', data: [{ id: 'llama3.2:3b' }, { id: 'qwen2.5:7b' }] } }];
    const report = await edgeReport({ arch: 'arm64', totalBytes: 8 * 1024 * 1024 * 1024, freeBytes: 0, config: localConfig() });
    assert.match(report.checks.find((c) => c.name === 'Local model server')!.detail, /llama3.2:3b/);
    assert.equal(seen[0]?.url, '/v1/models');
  });
});

// ---------------------------------------------------------------------------
// 176: cost-aware routing
// ---------------------------------------------------------------------------

type Behaviour = 'good' | 'low' | 'invalid' | 'down' | 'budget' | 'none';

class StubProvider implements LlmProvider {
  calls: string[] = [];
  constructor(readonly name: LlmProvider['name'], readonly model: string, private readonly behaviour: Behaviour, private readonly tokens = 1000) {}
  async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    this.calls.push(req.schemaName);
    if (this.behaviour === 'invalid') throw new SupervisorError('bad output', 'invalid_output');
    if (this.behaviour === 'down') throw new SupervisorError('down', 'connection');
    if (this.behaviour === 'budget') throw new SupervisorError('cap', 'budget');
    if (this.behaviour === 'none') return { parsed: undefined, stopReason: 'refusal', totalTokens: this.tokens };
    const value = { summary: this.model, confidence: this.behaviour === 'low' ? 0.2 : 0.9 };
    return { parsed: value as z.infer<S>, stopReason: 'stop', totalTokens: this.tokens };
  }
}

const SUMMARY = { schemaName: 'handover_summary', schema: z.object({ summary: z.string(), confidence: z.number() }), system: 's', user: 'u', maxTokens: 100, timeoutMs: 1000, what: 'summarise' };

function routed(cheap: StubProvider, primary: StubProvider, records: RoutingEntry[], features?: string[]) {
  return routedProvider({
    agent: 'analyzer',
    entries: [{ provider: primary, local: false, label: 'openai:big' }],
    cost: { provider: cheap, local: true, label: 'openai_compatible:small', minConfidence: 0.5, features, record: (e) => records.push(e) },
  });
}

describe('cost-aware routing', () => {
  it('an easy feature goes to the cheap model and is counted as answered', async () => {
    const records: RoutingEntry[] = [];
    const cheap = new StubProvider('openai_compatible', 'small', 'good');
    const primary = new StubProvider('openai', 'big', 'good');
    const result = await routed(cheap, primary, records).structured(SUMMARY);
    assert.equal((result.parsed as { summary: string }).summary, 'small');
    assert.equal(primary.calls.length, 0);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.answered, true);
    assert.deepEqual(records[0]!.primary, { provider: 'openai', model: 'big', local: false });
  });

  for (const [behaviour, reason] of [['invalid', 'invalid_output'], ['low', 'low_confidence'], ['none', 'no_answer'], ['down', 'connection']] as const) {
    it('falls back to the frontier model on ' + reason, async () => {
      const records: RoutingEntry[] = [];
      const cheap = new StubProvider('openai_compatible', 'small', behaviour);
      const primary = new StubProvider('openai', 'big', 'good');
      const result = await routed(cheap, primary, records).structured(SUMMARY);
      assert.equal((result.parsed as { summary: string }).summary, 'big');
      assert.equal(primary.calls.length, 1);
      assert.equal(records[0]!.answered, false);
      assert.equal(records[0]!.reason, reason);
    });
  }

  it('a budget refusal from the cheap model is not hidden by a fallback', async () => {
    const primary = new StubProvider('openai', 'big', 'good');
    await assert.rejects(routed(new StubProvider('openai_compatible', 'small', 'budget'), primary, []).structured(SUMMARY), /cap/);
    assert.equal(primary.calls.length, 0);
  });

  it('a decision never goes to the cheap model, whatever the config lists', async () => {
    for (const feature of ['parsed_command', 'patch_proposal', 'confidence', 'second_opinion', 'tool_choice', 'agent_step', 'schedule_spec', 'log_query', 'investigation_verdicts']) {
      assert.equal(costEligible(feature), false, feature);
      assert.equal(costEligible(feature, [feature]), false, feature + ' listed');
      const cheap = new StubProvider('openai_compatible', 'small', 'good');
      const primary = new StubProvider('openai', 'big', 'good');
      await routed(cheap, primary, [], [feature]).structured({ ...SUMMARY, schemaName: feature });
      assert.equal(cheap.calls.length, 0, feature);
    }
    assert.equal(costEligible('failure_explanation'), true);
    assert.equal(costEligible('log_analysis', ['status_update']), false, 'narrowed by the config');
  });

  it('lowConfidence reads 0-1 and 0-100', () => {
    assert.equal(lowConfidence({ confidence: 0.4 }, 0.5), true);
    assert.equal(lowConfidence({ confidence: 70 }, 0.5), false);
    assert.equal(lowConfidence({ confidence: 30 }, 0.5), true);
    assert.equal(lowConfidence({ summary: 'no score' }, 0.5), false);
  });

  it('createAgentProvider is unchanged with cost routing off, and routes with it on', async () => {
    const off = createAgentProvider(localConfig(), 'analyzer');
    assert.equal(off.name, 'openai_compatible');
    responder = (body) => answer(JSON.stringify({ summary: String(body['model']), confidence: 0.9 }), 500);
    const on = createAgentProvider(localConfig({
      openai: { api_key: 'test-openai-placeholder' },
      llm: { agents: { analyzer: 'openai:gpt-4o' }, ops_model: { base_url: base, model: 'ops-small' }, routing: { cost: { enabled: true } } },
    }), 'analyzer');
    const result = await on.structured(SUMMARY);
    assert.equal((result.parsed as { summary: string }).summary, 'ops-small', 'the ops model answered; no call to OpenAI');
    assert.equal(seen.length, 1);
  });
});

describe('savings', () => {
  it('saved = answered tokens x (primary - cheap), less fallback tokens x cheap', () => {
    const ledger = new LlmUsageLedger({ stateDir: tmp, prices: { 'gpt-big': 10, tiny: 1 }, now: () => new Date('2026-12-25T00:00:00Z') });
    const entry = (answered: boolean, tokens: number, reason?: string): RoutingEntry => ({
      agent: 'analyzer', feature: 'log_analysis', primary: { provider: 'openai', model: 'gpt-big', local: false },
      cheap: { provider: 'openai', model: 'tiny', local: false }, answered, tokens, ...(reason === undefined ? {} : { reason }),
    });
    ledger.recordRouting(entry(true, 500_000));
    ledger.recordRouting(entry(true, 500_000));
    ledger.recordRouting(entry(false, 100_000, 'invalid_output'));
    const savings = ledger.report().savings!;
    assert.equal(savings.answered, 2);
    assert.equal(savings.fellBack, 1);
    assert.ok(Math.abs(savings.savedUsd - 9) < 1e-9, String(savings.savedUsd));
    assert.ok(Math.abs(savings.wastedUsd - 0.1) < 1e-9, String(savings.wastedUsd));
    assert.ok(Math.abs(savings.netUsd - 8.9) < 1e-9, String(savings.netUsd));
    assert.deepEqual(savings.rows[0]!.reasons, { invalid_output: 1 });
    const text = formatSavings(savings).join(NL);
    assert.match(text, /Saved about USD 8.90/);
    assert.match(text, /invalid_output 1/);
    const page = renderLlmUsageBody({ ...ledger.report(), rows: [{ agent: 'a', feature: 'f', model: 'm', provider: 'openai', calls: 1, errors: 0, tokens: 1, usd: 1, p50Ms: 1, p95Ms: 1 }] });
    assert.match(page, /Saved by cost-aware routing/);
  });

  it('a local cheap model costs nothing; a local primary saves nothing', () => {
    const local = buildSavings([{ agent: 'a', feature: 'f', primary: 'openai:gpt-big', primaryLocal: false, cheap: 'openai_compatible:qwen', cheapLocal: true, answered: 1, fellBack: 1, answeredTokens: 1_000_000, fellBackTokens: 1_000_000, reasons: {} }], { 'gpt-big': 10 });
    assert.equal(local.savedUsd, 10);
    assert.equal(local.wastedUsd, 0);
    const both = buildSavings([{ agent: 'a', feature: 'f', primary: 'ollama:big', primaryLocal: true, cheap: 'ollama:small', cheapLocal: true, answered: 3, fellBack: 0, answeredTokens: 3_000_000, fellBackTokens: 0, reasons: {} }]);
    assert.equal(both.savedUsd, 0);
  });

  it('the usage report says nothing about savings until cost routing decided something', () => {
    const ledger = new LlmUsageLedger({ stateDir: tmp });
    ledger.record({ agent: 'supervisor', feature: 'parsed_command', provider: 'openai', model: 'gpt-4o-mini', tokens: 100, durationMs: 5 });
    assert.doesNotMatch(formatUsage(ledger.report()), /cost-aware/);
    assert.equal(ledger.report().savings?.answered, 0);
  });
});
