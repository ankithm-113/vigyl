/**
 * Month 16 (feature 53): Ollama, LM Studio, Gemini and OpenAI-compatible
 * providers against a fake HTTP server on 127.0.0.1, plus the validation and
 * offline rules every provider shares.
 */
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import type OpenAI from 'openai';
import type Anthropic from '@anthropic-ai/sdk';

import { SupervisorError } from './errors';
import {
  AnthropicProvider,
  GeminiProvider,
  LmStudioProvider,
  OllamaProvider,
  OpenAICompatibleProvider,
  OpenAIProvider,
  createProvider,
  toGeminiSchema,
  type LlmProvider,
} from './llm';
import { ParsedCommandSchema } from './supervisor';

const VALID = {
  action: 'logs',
  target: 'app',
  command: 'tail -n 20 logs/app.log',
  isDestructive: false,
  description: 'Show the last 20 log lines.',
  requiresApproval: false,
};
/** Parses as JSON, but misses required fields. */
const WRONG_SHAPE = { action: 'logs', target: 'app' };
const KEY = 'test-model-key-value';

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
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string>; hang?: boolean };

const seen: Seen[] = [];
let replies: Reply[] = [];
let server: http.Server;
let base = '';
const hanging: http.ServerResponse[] = [];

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
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      const reply = replies.shift() ?? { status: 500, body: { error: 'no reply queued' } };
      if (reply.hang === true) {
        hanging.push(res);
        return;
      }
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
      res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});

after(async () => {
  for (const res of hanging) res.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  replies = [];
});

// Each provider's wire format, so the same three cases run against all four.
interface Wire {
  name: string;
  make: () => LlmProvider;
  answer: (text: string) => Reply;
  path: string;
}

const ollamaAnswer = (text: string): Reply => ({
  body: { message: { role: 'assistant', content: text }, done: true, done_reason: 'stop', prompt_eval_count: 30, eval_count: 10 },
});
const openAiAnswer = (text: string): Reply => ({
  body: { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { total_tokens: 40 } },
});
const geminiAnswer = (text: string): Reply => ({
  body: { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 40 } },
});

const WIRES: Wire[] = [
  { name: 'Ollama', make: () => new OllamaProvider('llama3.1', base), answer: ollamaAnswer, path: '/api/chat' },
  { name: 'LM Studio', make: () => new LmStudioProvider('qwen2.5-7b', base + '/v1'), answer: openAiAnswer, path: '/v1/chat/completions' },
  {
    name: 'OpenAI-compatible',
    make: () => new OpenAICompatibleProvider('my-model', base + '/v1', KEY),
    answer: openAiAnswer,
    path: '/v1/chat/completions',
  },
  {
    name: 'Gemini',
    make: () => new GeminiProvider(KEY, 'gemini-2.5-flash', base + '/v1beta'),
    answer: geminiAnswer,
    path: '/v1beta/models/gemini-2.5-flash:generateContent',
  },
];

for (const wire of WIRES) {
  describe(wire.name + ' provider', () => {
    it('returns a schema-valid answer from one request', async () => {
      replies = [wire.answer(JSON.stringify(VALID))];
      const result = await wire.make().structured(REQUEST);
      assert.deepEqual(result.parsed, VALID);
      assert.equal(result.totalTokens, 40);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.method, 'POST');
      assert.equal(seen[0]!.url, wire.path);
    });

    it('asks once more when the first answer does not match the schema', async () => {
      replies = [wire.answer(JSON.stringify(WRONG_SHAPE)), wire.answer(JSON.stringify(VALID))];
      const result = await wire.make().structured(REQUEST);
      assert.deepEqual(result.parsed, VALID);
      assert.equal(seen.length, 2);
      assert.equal(result.totalTokens, 80, 'tokens of both asks are counted');
    });

    it('asks once more when the first answer is not JSON', async () => {
      replies = [wire.answer('Sure! Here is the command you wanted.'), wire.answer(JSON.stringify(VALID))];
      const result = await wire.make().structured(REQUEST);
      assert.deepEqual(result.parsed, VALID);
      assert.equal(seen.length, 2);
    });

    it('fails clearly after two invalid answers, and asks no third time', async () => {
      replies = [wire.answer(JSON.stringify(WRONG_SHAPE)), wire.answer('not json'), wire.answer(JSON.stringify(VALID))];
      await assert.rejects(wire.make().structured(REQUEST), (err: unknown) => {
        assert.ok(err instanceof SupervisorError);
        assert.equal(err.kind, 'invalid_output');
        assert.match(err.message, /2 times/);
        assert.match(err.message, /parse the command/);
        return true;
      });
      assert.equal(seen.length, 2);
    });
  });
}

describe('request shapes', () => {
  it('Ollama sends the JSON schema as format, temperature 0 and no stream', async () => {
    replies = [ollamaAnswer(JSON.stringify(VALID))];
    await new OllamaProvider('llama3.1', base).structured(REQUEST);
    const body = seen[0]!.body;
    assert.equal(body['model'], 'llama3.1');
    assert.equal(body['stream'], false);
    const format = body['format'] as Record<string, unknown>;
    assert.equal(format['type'], 'object');
    assert.ok(Array.isArray(format['required']) && (format['required'] as string[]).includes('command'));
    assert.deepEqual(body['options'], { temperature: 0, num_predict: 256 });
    const messages = body['messages'] as Array<Record<string, unknown>>;
    assert.deepEqual(messages.map((m) => m['role']), ['system', 'user']);
  });

  it('OpenAI-compatible sends a strict json_schema and the bearer key; LM Studio sends no key', async () => {
    replies = [openAiAnswer(JSON.stringify(VALID)), openAiAnswer(JSON.stringify(VALID))];
    await new OpenAICompatibleProvider('my-model', base + '/v1', KEY).structured(REQUEST);
    await new LmStudioProvider('qwen2.5-7b', base + '/v1').structured(REQUEST);
    const format = seen[0]!.body['response_format'] as Record<string, unknown>;
    assert.equal(format['type'], 'json_schema');
    const jsonSchema = format['json_schema'] as Record<string, unknown>;
    assert.equal(jsonSchema['name'], 'parsed_command');
    assert.equal(jsonSchema['strict'], true);
    assert.equal(Object.keys(format).length, 2, 'only the wire fields, not the helper internals');
    assert.equal(seen[0]!.headers['authorization'], 'Bearer ' + KEY);
    assert.equal(seen[1]!.headers['authorization'], undefined);
  });

  it('Gemini puts the key in a header, never the URL, and sends a responseSchema', async () => {
    replies = [geminiAnswer(JSON.stringify(VALID))];
    await new GeminiProvider(KEY, 'gemini-2.5-flash', base + '/v1beta').structured(REQUEST);
    assert.equal(seen[0]!.headers['x-goog-api-key'], KEY);
    assert.ok(!seen[0]!.url.includes(KEY));
    const config = seen[0]!.body['generationConfig'] as Record<string, unknown>;
    assert.equal(config['responseMimeType'], 'application/json');
    const schema = config['responseSchema'] as Record<string, unknown>;
    assert.equal(schema['type'], 'OBJECT');
    assert.ok(!('additionalProperties' in schema));
    assert.equal((schema['properties'] as Record<string, Record<string, unknown>>)['isDestructive']!['type'], 'BOOLEAN');
  });

  it('Gemini without GEMINI_API_KEY fails before any request', async () => {
    await assert.rejects(new GeminiProvider('', 'gemini-2.5-flash', base).structured(REQUEST), /GEMINI_API_KEY/);
    assert.equal(seen.length, 0);
  });
});

describe('answers that are not a retry', () => {
  it('a truncated Ollama answer is no result, asked once', async () => {
    replies = [{ body: { message: { content: '{"act' }, done_reason: 'length' } }];
    const result = await new OllamaProvider('llama3.1', base).structured(REQUEST);
    assert.equal(result.parsed, undefined);
    assert.equal(result.stopReason, 'length');
    assert.equal(seen.length, 1);
  });

  it('an OpenAI-compatible refusal is no result, asked once', async () => {
    replies = [{ body: { choices: [{ message: { content: null, refusal: 'I cannot help with that.' }, finish_reason: 'stop' }] } }];
    const result = await new LmStudioProvider('m', base + '/v1').structured(REQUEST);
    assert.equal(result.parsed, undefined);
    assert.equal(result.stopReason, 'refusal');
    assert.equal(seen.length, 1);
  });

  it('a Gemini safety block is a refusal', async () => {
    replies = [{ body: { candidates: [{ finishReason: 'SAFETY' }] } }];
    const result = await new GeminiProvider(KEY, 'g', base).structured(REQUEST);
    assert.equal(result.stopReason, 'refusal');
    assert.equal(seen.length, 1);
  });

  it('a markdown-fenced JSON answer is accepted', async () => {
    const fence = String.fromCharCode(96).repeat(3);
    const nl = String.fromCharCode(10);
    replies = [ollamaAnswer(fence + 'json' + nl + JSON.stringify(VALID) + nl + fence)];
    const result = await new OllamaProvider('llama3.1', base).structured(REQUEST);
    assert.deepEqual(result.parsed, VALID);
  });
});

describe('HTTP failures', () => {
  it('maps 401 to auth without echoing the key', async () => {
    replies = [{ status: 401, body: { error: { message: 'bad key ' + KEY } } }];
    await assert.rejects(new GeminiProvider(KEY, 'g', base).structured(REQUEST), (err: unknown) => {
      assert.ok(err instanceof SupervisorError);
      assert.equal(err.kind, 'auth');
      assert.ok(!err.message.includes(KEY));
      return true;
    });
  });

  it('relays the server explanation for other errors, redacted and short', async () => {
    replies = [{ status: 404, body: { error: "model 'nope' not found, key " + KEY } }];
    await assert.rejects(new OpenAICompatibleProvider('nope', base + '/v1', KEY).structured(REQUEST), (err: unknown) => {
      assert.ok(err instanceof SupervisorError);
      assert.equal(err.kind, 'api');
      assert.match(err.message, /HTTP 404/);
      assert.match(err.message, /not found/);
      assert.ok(!err.message.includes(KEY));
      return true;
    });
  });

  it('maps 429 to rate_limit', async () => {
    replies = [{ status: 429, body: {} }];
    await assert.rejects(new LmStudioProvider('m', base + '/v1').structured(REQUEST), (err: unknown) => {
      assert.ok(err instanceof SupervisorError && err.kind === 'rate_limit');
      return true;
    });
  });

  it('does not follow a redirect', async () => {
    replies = [{ status: 302, headers: { location: 'https://example.com/steal' }, body: {} }];
    await assert.rejects(new OllamaProvider('llama3.1', base).structured(REQUEST), SupervisorError);
    assert.equal(seen.length, 1);
  });

  it('times out a server that never answers', async () => {
    replies = [{ hang: true }];
    await assert.rejects(
      new OllamaProvider('llama3.1', base).structured({ ...REQUEST, timeoutMs: 100 }),
      (err: unknown) => err instanceof SupervisorError && err.kind === 'timeout',
    );
  });

  it('reports a server that is not running as a connection failure', async () => {
    await assert.rejects(
      new OllamaProvider('llama3.1', 'http://127.0.0.1:1').structured(REQUEST),
      (err: unknown) => err instanceof SupervisorError && err.kind === 'connection',
    );
  });

  it('refuses plain http to another machine before sending anything', async () => {
    await assert.rejects(new OllamaProvider('llama3.1', 'http://192.168.1.20:11434').structured(REQUEST), /must use https/);
    await assert.rejects(new OpenAICompatibleProvider('m', 'http://llm.example.com/v1', KEY).structured(REQUEST), /must use https/);
  });
});

describe('offline mode at call time', () => {
  const offline = { offline: true };
  const refused = (err: unknown): boolean => err instanceof SupervisorError && err.kind === 'offline';

  it('lets a loopback Ollama run', async () => {
    replies = [ollamaAnswer(JSON.stringify(VALID))];
    const result = await new OllamaProvider('llama3.1', base, offline).structured(REQUEST);
    assert.deepEqual(result.parsed, VALID);
  });

  it('refuses an OpenAI-compatible server that is not on this machine, without a request', async () => {
    await assert.rejects(new OpenAICompatibleProvider('m', 'https://llm.example.com/v1', KEY, offline).structured(REQUEST), refused);
    await assert.rejects(new OllamaProvider('llama3.1', 'https://ollama.example.com', offline).structured(REQUEST), refused);
  });

  it('refuses Gemini even with a loopback base_url', async () => {
    await assert.rejects(new GeminiProvider(KEY, 'g', base, offline).structured(REQUEST), refused);
    assert.equal(seen.length, 0);
  });

  it('refuses OpenAI and Anthropic', async () => {
    const neverOpenAI = { chat: { completions: { parse: async () => assert.fail('called') } } } as unknown as OpenAI;
    const neverAnthropic = { messages: { parse: async () => assert.fail('called') } } as unknown as Anthropic;
    await assert.rejects(new OpenAIProvider('k', 'gpt-4o-mini', neverOpenAI, offline).structured(REQUEST), refused);
    await assert.rejects(new AnthropicProvider('k', 'claude-haiku-4-5', neverAnthropic, offline).structured(REQUEST), refused);
  });

  it('createProvider passes offline on', async () => {
    const provider = createProvider({ provider: 'openai_compatible', api_key: '', model: 'm', base_url: 'https://x.example.com/v1', offline: true });
    await assert.rejects(provider.structured(REQUEST), refused);
  });
});

describe('OpenAI and Anthropic are validated too', () => {
  function openai(answers: unknown[]): { client: OpenAI; calls: () => number } {
    let calls = 0;
    const client = {
      chat: {
        completions: {
          parse: async () => {
            const next = answers[calls];
            calls += 1;
            if (next instanceof Error) throw next;
            return { choices: [{ message: { parsed: next, refusal: null }, finish_reason: 'stop' }], usage: { total_tokens: 10 } };
          },
        },
      },
    } as unknown as OpenAI;
    return { client, calls: () => calls };
  }

  it('an object that slipped past the SDK is checked and asked again', async () => {
    const fake = openai([WRONG_SHAPE, VALID]);
    const result = await new OpenAIProvider('k', 'gpt-4o-mini', fake.client).structured(REQUEST);
    assert.deepEqual(result.parsed, VALID);
    assert.equal(fake.calls(), 2);
  });

  it('an SDK parse error is retried once, then fails as invalid_output', async () => {
    const fake = openai([new SyntaxError('Unexpected token'), new SyntaxError('Unexpected token'), VALID]);
    await assert.rejects(
      new OpenAIProvider('k', 'gpt-4o-mini', fake.client).structured(REQUEST),
      (err: unknown) => err instanceof SupervisorError && err.kind === 'invalid_output',
    );
    assert.equal(fake.calls(), 2);
  });

  it('Anthropic output is checked against the schema', async () => {
    let calls = 0;
    const client = {
      messages: {
        parse: async () => {
          calls += 1;
          return { parsed_output: WRONG_SHAPE, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
        },
      },
    } as unknown as Anthropic;
    await assert.rejects(
      new AnthropicProvider('k', 'claude-haiku-4-5', client).structured(REQUEST),
      (err: unknown) => err instanceof SupervisorError && err.kind === 'invalid_output',
    );
    assert.equal(calls, 2);
  });
});

describe('createProvider', () => {
  it('builds each new provider with its settings', () => {
    assert.ok(createProvider({ provider: 'ollama', api_key: '', model: 'llama3.1' }) instanceof OllamaProvider);
    assert.ok(createProvider({ provider: 'lmstudio', api_key: '', model: 'm' }) instanceof LmStudioProvider);
    assert.ok(createProvider({ provider: 'gemini', api_key: KEY, model: 'g' }) instanceof GeminiProvider);
    const compatible = createProvider({ provider: 'openai_compatible', api_key: '', model: 'm', base_url: 'https://x.example.com/v1' });
    assert.equal(compatible.name, 'openai_compatible');
    assert.equal(createProvider({ provider: 'lmstudio', api_key: '', model: 'm' }).name, 'lmstudio');
  });
});

describe('toGeminiSchema', () => {
  it('turns nullable unions, enums, refs and arrays into Gemini types', () => {
    const converted = toGeminiSchema({
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['a', 'b'] },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        items: { type: 'array', items: { $ref: '#/$defs/item' }, maxItems: 3 },
      },
      required: ['kind', 'note', 'missing'],
      $defs: { item: { type: 'integer' } },
    });
    assert.deepEqual(converted, {
      type: 'OBJECT',
      properties: {
        kind: { type: 'STRING', enum: ['a', 'b'] },
        note: { type: 'STRING', nullable: true },
        items: { type: 'ARRAY', items: { type: 'INTEGER' }, maxItems: 3 },
      },
      required: ['kind', 'note'],
      propertyOrdering: ['kind', 'note', 'items'],
    });
  });
});
