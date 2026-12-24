/**
 * Month 16 (feature 53): per-agent models, the new provider blocks, keys that
 * live in .env only, and offline mode at config load.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  CONFIG_FILENAME,
  ConfigError,
  VigylConfigSchema,
  loadConfig,
  parseModelSpec,
  resetConfig,
  resolveAllLlms,
  resolveLlm,
} from './config';
import { setLogLevel } from './logger';

const ENV_KEYS = [
  'VIGYL_CONFIG',
  'VIGYL_WORKSPACE',
  'TELEGRAM_BOT_TOKEN',
  'VIGYL_ALLOWED_CHAT_IDS',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'VIGYL_PROVIDER',
  'VIGYL_MODEL',
  'M16_TEST_LLM_KEY',
] as const;

let tmpDir: string;
let configPath: string;
let savedEnv: Record<string, string | undefined>;

function base(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspace_root: tmpDir,
    telegram: { bot_token: 'test-bot-token', allowed_chat_ids: [42] },
    openai: { api_key: 'test-openai-key' },
    ...extra,
  };
}

function parse(config: Record<string, unknown>) {
  return VigylConfigSchema.safeParse(config);
}

function messages(config: Record<string, unknown>): string[] {
  const result = parse(config);
  assert.equal(result.success, false, 'expected the config to be refused');
  return result.error!.issues.map((issue) => issue.path.join('.') + ': ' + issue.message);
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m16-models-'));
  configPath = path.join(tmpDir, CONFIG_FILENAME);
  resetConfig();
  setLogLevel('error');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  resetConfig();
  setLogLevel('info');
});

describe('parseModelSpec', () => {
  it('splits at the first colon only', () => {
    assert.deepEqual(parseModelSpec('ollama:llama3.1:8b'), { provider: 'ollama', model: 'llama3.1:8b' });
    assert.deepEqual(parseModelSpec('anthropic:claude-haiku-4-5'), { provider: 'anthropic', model: 'claude-haiku-4-5' });
    assert.deepEqual(parseModelSpec('gemini'), { provider: 'gemini' });
  });

  it('refuses unknown providers, an empty model and control characters', () => {
    assert.equal(parseModelSpec('local:phi3'), undefined);
    assert.equal(parseModelSpec('ollama:'), undefined);
    assert.equal(parseModelSpec('ollama:llama' + String.fromCharCode(10) + 'x'), undefined);
  });
});

describe('per-agent resolution', () => {
  it('falls back to the default provider for every agent left out', () => {
    const config = parse(base()).data!;
    for (const { agent, settings, explicit } of resolveAllLlms(config)) {
      assert.equal(settings.provider, 'openai', agent);
      assert.equal(settings.model, 'gpt-4o-mini', agent);
      assert.equal(explicit, false);
    }
    assert.deepEqual(resolveLlm(config, 'supervisor'), resolveLlm(config));
  });

  it('picks each agent its own model and keeps the rest on the default', () => {
    const config = parse(
      base({
        anthropic: { api_key: 'test-anthropic-key' },
        llm: { agents: { analyzer: 'ollama:llama3.1:8b', investigate: 'anthropic:claude-sonnet-4-5' } },
      }),
    ).data!;
    const analyzer = resolveLlm(config, 'analyzer');
    assert.equal(analyzer.provider, 'ollama');
    assert.equal(analyzer.model, 'llama3.1:8b');
    assert.equal(analyzer.base_url, 'http://127.0.0.1:11434');
    assert.equal(resolveLlm(config, 'investigate').model, 'claude-sonnet-4-5');
    assert.equal(resolveLlm(config, 'investigate').api_key, 'test-anthropic-key');
    assert.equal(resolveLlm(config, 'supervisor').provider, 'openai');
    assert.equal(resolveLlm(config, 'monitor').provider, 'openai');
  });

  it('"provider" alone uses that block\'s model', () => {
    const config = parse(base({ ollama: { model: 'qwen2.5:7b' }, llm: { agents: { supervisor: 'ollama' } } })).data!;
    assert.equal(resolveLlm(config, 'supervisor').model, 'qwen2.5:7b');
  });

  it('a local default needs no cloud block at all', () => {
    const config = parse({ workspace_root: tmpDir, telegram: { bot_token: 'test-bot-token' }, provider: 'ollama' }).data!;
    assert.equal(resolveLlm(config).provider, 'ollama');
    assert.equal(resolveLlm(config).model, 'llama3.1');
  });

  it('an agent naming a provider with no block is refused at load, naming the agent', () => {
    const problems = messages(base({ llm: { agents: { analyzer: 'anthropic:claude-haiku-4-5' } } }));
    assert.ok(problems.some((p) => p.startsWith('anthropic.api_key') && p.includes('llm.agents.analyzer')), problems.join(' | '));
  });

  it('refuses a malformed agent value and an unknown agent', () => {
    assert.ok(messages(base({ llm: { agents: { supervisor: 'local:phi3' } } })).some((p) => p.startsWith('llm.agents.supervisor')));
    assert.ok(messages(base({ llm: { agents: { embeddings: 'ollama:bge' } } })).length > 0);
  });

  it('LM Studio needs a model, from its block or the agent value', () => {
    assert.ok(messages(base({ provider: 'lmstudio' })).some((p) => p.startsWith('lmstudio.model')));
    const config = parse(base({ llm: { agents: { monitor: 'lmstudio:qwen2.5-7b-instruct' } } })).data!;
    assert.equal(resolveLlm(config, 'monitor').base_url, 'http://127.0.0.1:1234/v1');
  });

  it('a hand-built config with a bad agent value throws ConfigError', () => {
    const config = { provider: 'openai' as const, openai: { api_key: 'k', model: 'm' }, llm: { offline: false, agents: { analyzer: 'nope' } } };
    assert.throws(() => resolveLlm(config, 'analyzer'), ConfigError);
  });
});

describe('model URLs', () => {
  it('refuses plain http to another machine and credentials in the URL', () => {
    assert.ok(messages(base({ ollama: { base_url: 'http://10.0.0.5:11434' } })).some((p) => p.startsWith('ollama.base_url')));
    assert.ok(
      messages(base({ openai_compatible: { base_url: 'https://user:pw@llm.example.com/v1', model: 'm' } })).some((p) =>
        p.startsWith('openai_compatible.base_url'),
      ),
    );
  });

  it('allows https anywhere and http on loopback', () => {
    assert.equal(parse(base({ ollama: { base_url: 'http://localhost:11434' } })).success, true);
    assert.equal(parse(base({ openai_compatible: { base_url: 'https://llm.example.com/v1', model: 'm' } })).success, true);
  });
});

describe('offline mode at load', () => {
  it('refuses a cloud default', () => {
    const problems = messages(base({ llm: { offline: true } }));
    assert.ok(problems.some((p) => p.startsWith('llm.offline') && p.includes('provider uses openai')), problems.join(' | '));
  });

  it('refuses a cloud agent even when the default is local', () => {
    const problems = messages(
      base({ provider: 'ollama', anthropic: { api_key: 'k' }, llm: { offline: true, agents: { investigate: 'anthropic' } } }),
    );
    assert.ok(problems.some((p) => p.includes('llm.agents.investigate uses anthropic')), problems.join(' | '));
  });

  it('refuses a local provider pointed at another machine, and Gemini on any URL', () => {
    assert.ok(
      messages({
        workspace_root: tmpDir,
        telegram: { bot_token: 't' },
        provider: 'openai_compatible',
        openai_compatible: { base_url: 'https://llm.example.com/v1', model: 'm' },
        llm: { offline: true },
      }).some((p) => p.startsWith('llm.offline')),
    );
    assert.ok(
      messages({
        workspace_root: tmpDir,
        telegram: { bot_token: 't' },
        provider: 'gemini',
        gemini: { api_key: 'k', base_url: 'http://127.0.0.1:9000' },
        llm: { offline: true },
      }).some((p) => p.startsWith('llm.offline')),
    );
  });

  it('accepts Ollama, LM Studio and a loopback OpenAI-compatible server, and marks them offline', () => {
    const result = parse({
      workspace_root: tmpDir,
      telegram: { bot_token: 't' },
      provider: 'ollama',
      lmstudio: { model: 'm' },
      openai_compatible: { base_url: 'http://127.0.0.1:8080/v1', model: 'llama' },
      llm: { offline: true, agents: { analyzer: 'lmstudio', investigate: 'openai_compatible' } },
    });
    assert.equal(result.success, true, JSON.stringify(result.error?.issues));
    for (const { settings } of resolveAllLlms(result.data!)) assert.equal(settings.offline, true);
  });

  it('resolveLlm refuses a hand-built offline config that names a cloud provider', () => {
    const config = { provider: 'openai' as const, openai: { api_key: 'k', model: 'm' }, llm: { offline: true } };
    assert.throws(() => resolveLlm(config), /Offline mode/);
  });
});

describe('keys from .env only', () => {
  function write(config: unknown): void {
    fs.writeFileSync(configPath, JSON.stringify(config), 'utf-8');
  }

  it('GEMINI_API_KEY comes from the environment', () => {
    write(base({ provider: 'gemini' }));
    process.env['GEMINI_API_KEY'] = 'test-gemini-key';
    const config = loadConfig(configPath);
    const settings = resolveLlm(config);
    assert.equal(settings.provider, 'gemini');
    assert.equal(settings.api_key, 'test-gemini-key');
  });

  it('a Gemini default without the variable is refused with its name', () => {
    write(base({ provider: 'gemini' }));
    assert.throws(() => loadConfig(configPath), /GEMINI_API_KEY/);
  });

  it('a Gemini key in the config file is refused', () => {
    write(base({ provider: 'gemini', gemini: { api_key: 'in-the-file' } }));
    process.env['GEMINI_API_KEY'] = 'test-gemini-key';
    assert.throws(() => loadConfig(configPath), /gemini.api_key must not be in/);
  });

  it('openai_compatible reads the variable api_key_env names', () => {
    write(base({ openai_compatible: { base_url: 'https://llm.example.com/v1', model: 'm', api_key_env: 'M16_TEST_LLM_KEY' } }));
    process.env['M16_TEST_LLM_KEY'] = 'test-compatible-key';
    const config = loadConfig(configPath);
    const settings = resolveLlm({ ...config, llm: { offline: false, agents: { analyzer: 'openai_compatible' } } }, 'analyzer');
    assert.equal(settings.api_key, 'test-compatible-key');
    assert.equal(settings.api_key_env, 'M16_TEST_LLM_KEY');
  });

  it('openai_compatible refuses a key in the file, a missing variable and another service\'s variable', () => {
    write(base({ openai_compatible: { base_url: 'https://x.example.com/v1', model: 'm', api_key: 'in-the-file' } }));
    assert.throws(() => loadConfig(configPath), /openai_compatible.api_key must not be in/);
    resetConfig();
    write(
      base({
        provider: 'openai_compatible',
        openai_compatible: { base_url: 'https://x.example.com/v1', model: 'm', api_key_env: 'M16_TEST_LLM_KEY' },
      }),
    );
    assert.throws(() => loadConfig(configPath), /M16_TEST_LLM_KEY is not set/);
    resetConfig();
    write(base({ openai_compatible: { base_url: 'https://x.example.com/v1', model: 'm', api_key_env: 'TELEGRAM_BOT_TOKEN' } }));
    assert.throws(() => loadConfig(configPath), /must not be TELEGRAM_BOT_TOKEN/);
  });

  it('VIGYL_MODEL sets the model of a new default provider', () => {
    write(base({ provider: 'ollama' }));
    process.env['VIGYL_MODEL'] = 'mistral:7b';
    assert.equal(resolveLlm(loadConfig(configPath)).model, 'mistral:7b');
  });
});
