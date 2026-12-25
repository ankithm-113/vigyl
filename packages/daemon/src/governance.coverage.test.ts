/**
 * Part 3 feature 193: every model provider path is wrapped.
 *
 * 1. A daemon with every model feature on (per-agent fallback chains on every
 *    vendor, the reviewer, sensitivity routing, A/B, cost routing with a cheap
 *    model, the ops model, the budget's local fallback): every provider object
 *    built while it is constructed went through governedProvider, and each of
 *    the daemon's model entry points is refused with nothing sent.
 * 2. No source file outside llm.ts builds a provider or a vendor SDK client,
 *    except the Supervisor's test seam, which wraps it on the same line.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { z } from 'zod/v4';

import { VigylConfigSchema, type VigylConfig } from './config';
import { VigylDaemon } from './daemon';
import { GovernanceRefusal, configureGovernance, isGoverned } from './governance';
import { GovernanceConfigSchema } from './governance-config';
import { trackProviders, trackedProviders, type LlmProvider } from './llm';

const Answer = z.object({ answer: z.string() });
const NL = String.fromCharCode(10);
let workspace: string;
let fetchCalls = 0;
const realFetch = globalThis.fetch;

function everything(): VigylConfig {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: 'unused-in-tests', allowed_chat_ids: [42] },
    provider: 'openai',
    openai: { api_key: 'not-a-real-value', model: 'gpt-main' },
    anthropic: { api_key: 'not-a-real-value', model: 'claude-main' },
    gemini: { api_key: 'not-a-real-value', model: 'gem-main' },
    lmstudio: { model: 'lm-main' },
    openai_compatible: { base_url: 'https://llm.example.net/v1', model: 'compat-main' },
    mcp_servers: [],
    self_heal: { enabled: false },
    monitor: { enabled: false },
    llm: {
      agents: {
        supervisor: ['anthropic:claude-a', 'openai:gpt-b'],
        monitor: 'ollama:llama3',
        analyzer: ['gemini:gem-a', 'lmstudio:lm-a'],
        investigate: 'openai_compatible:compat-a',
        reviewer: 'anthropic:claude-r',
      },
      routing: {
        sensitive: 'prefer_local',
        cost: { enabled: true, cheap: 'ollama:small' },
        ab: [{ agent: 'default', candidate: 'openai:gpt-c', percent: 10 }],
      },
      ops_model: { base_url: 'http://127.0.0.1:8000/v1', model: 'ops-small' },
      budget: { monthly_usd: 10, on_cap: 'local', local: 'ollama:tiny' },
    },
    governance: { residency: { enabled: true, allowed_regions: ['eu'], allow_local: false } },
    images: { enabled: true },
    panels: { enabled: true },
  });
}

function billing() {
  return { init: async () => undefined, checkCommandAllowed: () => ({ allowed: true as const }), recordCommand: () => undefined, refundCommand: () => undefined };
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-govcov-'));
  fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  trackProviders(false);
  configureGovernance(undefined);
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('every model provider path is governed', () => {
  it('a daemon with every model feature on builds no provider that is not wrapped', async () => {
    trackProviders(true);
    const config = everything();
    const daemon = new VigylDaemon(config, { billing: billing(), stateDir: path.join(workspace, '.vigyl') });
    const built = trackedProviders();
    // Supervisor chain (2), reviewer, default + its routes (cost cheap, A/B, local), analyzer chain, investigate...
    assert.ok(built.length >= 8, 'the test must actually see the providers: ' + built.length);
    const names = new Set(built.map((provider) => provider.name + ':' + provider.model));
    for (const expected of ['anthropic:claude-a', 'openai:gpt-b', 'anthropic:claude-r', 'gemini:gem-a', 'lmstudio:lm-a', 'openai_compatible:compat-a', 'ollama:small']) {
      assert.ok(names.has(expected), expected + ' was built: ' + [...names].join(', '));
    }
    const ungoverned = built.filter((provider) => !isGoverned(provider));
    assert.deepEqual(ungoverned.map((provider) => provider.name + ':' + provider.model), []);

    // And each entry point refuses with nothing sent: no allowed region at all.
    const inner = daemon as unknown as { llm: LlmProvider; analyzerLlm: LlmProvider; investigateLlm: LlmProvider; reviewerLlm: LlmProvider; supervisor: { llmProvider: LlmProvider } };
    const entryPoints: Array<[string, LlmProvider]> = [
      ['default', inner.llm],
      ['analyzer', inner.analyzerLlm],
      ['investigate', inner.investigateLlm],
      ['reviewer', inner.reviewerLlm],
      ['supervisor', inner.supervisor.llmProvider],
    ];
    for (const [label, provider] of entryPoints) {
      assert.ok(provider !== undefined, label + ' exists');
      for (const feature of ['command_explanation', 'parsed_command']) {
        await assert.rejects(
          provider.structured({ schemaName: feature, schema: Answer, system: 'x', user: 'hello', maxTokens: 10, timeoutMs: 1000, what: 'answer' }),
          (err: unknown) => err instanceof GovernanceRefusal,
          label + ' ' + feature,
        );
      }
    }
    assert.equal(fetchCalls, 0);
  });

  it('a provider built by hand around createProvider would be caught', () => {
    trackProviders(true);
    configureGovernance(GovernanceConfigSchema.parse({}));
    // The tracker sees raw providers; one that skipped governedProvider shows up as not governed.
    const { OllamaProvider } = require('./llm') as typeof import('./llm');
    const bypass = new OllamaProvider('m');
    assert.equal(isGoverned(bypass), false);
    assert.ok(trackedProviders().includes(bypass));
  });
});

describe('no provider is built outside llm.ts', () => {
  const PROVIDER = new RegExp('new (OpenAI|Anthropic|Ollama|LmStudio|OpenAICompatible|Gemini)Provider[(]');
  const SDK = new RegExp('new (OpenAI|Anthropic)[(]');

  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...sources(file));
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) out.push(file);
    }
    return out;
  }

  it('finds no direct construction in the daemon or the CLI', () => {
    // test-dist/src/<this>.js -> packages/daemon/src and packages/cli/src.
    const daemonSrc = path.join(__dirname, '..', '..', 'src');
    const cliSrc = path.join(__dirname, '..', '..', '..', 'cli', 'src');
    const files = [...sources(daemonSrc), ...(fs.existsSync(cliSrc) ? sources(cliSrc) : [])];
    assert.ok(files.length > 100, 'scanned the sources: ' + files.length);
    const problems: string[] = [];
    for (const file of files) {
      if (path.basename(file) === 'llm.ts') continue;
      const lines = fs.readFileSync(file, 'utf8').split(NL);
      lines.forEach((line, index) => {
        // vigyl doctor's key checks list models (no request data) and check residency first, with the endpoint pinned.
        const doctorCheck = path.basename(file) === 'preflight.ts' && line.includes('baseURL: DEFAULT_') && lines.join(NL).includes('endpointResidencyProblem(');
        if (SDK.test(line) && !doctorCheck) problems.push(path.basename(file) + ':' + (index + 1) + ' builds a vendor SDK client');
        if (PROVIDER.test(line) && !line.includes('governedProvider(')) problems.push(path.basename(file) + ':' + (index + 1) + ' builds a provider without governedProvider');
      });
    }
    assert.deepEqual(problems, []);
  });
});
