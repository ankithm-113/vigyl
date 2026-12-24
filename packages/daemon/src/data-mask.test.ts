import * as assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { z } from 'zod';

import { cleanAlertString } from './alerts';
import { VigylConfigSchema } from './config';
import {
  DataMaskConfigSchema,
  DataMasker,
  UNMASKED_SCHEMAS,
  configureDataMask,
  luhn,
  maskText,
  maskToolResult,
  maskingProvider,
} from './data-mask';
import { OllamaProvider, type LlmProvider, type StructuredRequest } from './llm';
import { McpHub, type McpClientLike } from './mcp-guy';

/** Built at run time, so no token-shaped literal sits in the source. */
function jwt(): string {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return part({ alg: 'HS256', typ: 'JWT' }) + '.' + part({ sub: 'user-1', exp: 1 }) + '.' + 'c2lnbmF0dXJlLWJ5dGVz';
}

const CARD = ['4242', '4242', '4242', '4242'].join(' ');
const AMEX = '3782' + '822463' + '10005';

function masker(overrides: Record<string, unknown> = {}): DataMasker {
  return new DataMasker(DataMaskConfigSchema.parse(overrides));
}

afterEach(() => configureDataMask(undefined));

describe('the masker', () => {
  it('keeps an email domain and the first letter', () => {
    assert.equal(masker().mask('mail jane.doe+ops@mail.example.com now'), 'mail j***@mail.example.com now');
  });

  it('masks Luhn-valid card numbers and keeps the last four', () => {
    assert.equal(luhn('4242424242424242'), true);
    assert.equal(luhn('4242424242424241'), false);
    assert.equal(masker().mask('paid with ' + CARD), 'paid with [card ****4242]');
    assert.equal(masker().mask('amex ' + AMEX + '.'), 'amex [card ****0005].');
  });

  it('leaves numbers that are not cards: a bad checksum, a timestamp, an order id', () => {
    const m = masker();
    assert.equal(m.mask('order 4242424242424241'), 'order 4242424242424241');
    assert.equal(m.mask('at 1766659200000 ms'), 'at 1766659200000 ms');
    assert.equal(m.mask('id 12345'), 'id 12345');
  });

  it('masks JWTs', () => {
    const token = jwt();
    assert.equal(masker().mask('Authorization: Bearer ' + token), 'Authorization: Bearer [jwt]');
  });

  it('phones and IPs only when asked, keeping a little of each', () => {
    const text = 'call +1 415 555 0123 from 10.20.30.40';
    assert.equal(masker().mask(text), text);
    assert.equal(masker({ phones: true, ips: true }).mask(text), 'call [phone **23] from 10.x.x.x');
    assert.equal(masker({ phones: true }).mask('on 2026-12-25 at 10:15'), 'on 2026-12-25 at 10:15');
  });

  it('applies operator rules, built with new RegExp from strings', () => {
    const m = masker({ rules: [{ name: 'employee-id', pattern: 'EMP-[0-9]{6}', replacement: '[employee]' }, { name: 'ci', pattern: 'secret-[a-z]+', flags: 'i' }] });
    assert.equal(m.mask('EMP-123456 and SECRET-sauce'), '[employee] and [masked]');
  });

  it('refuses a rule that does not compile, has bad flags, a long pattern or a JSON-breaking replacement', () => {
    for (const rule of [
      { name: 'bad', pattern: '(' },
      { name: 'flags', pattern: 'a', flags: 'g' },
      { name: 'long', pattern: 'a'.repeat(501) },
      { name: 'quote', pattern: 'a', replacement: 'x"y' },
      { name: 'Upper', pattern: 'a' },
    ]) {
      assert.equal(DataMaskConfigSchema.safeParse({ rules: [rule] }).success, false, JSON.stringify(rule));
    }
  });

  it('never hides the structure the model needs: masked JSON still parses, keys and domains stay', () => {
    const row = { id: 7, email: 'ana@shop.example', card: CARD, token: jwt(), created_ms: 1766659200000, note: 'ok' };
    const masked = masker({ phones: true, ips: true }).mask(JSON.stringify(row, null, 2));
    const back = JSON.parse(masked) as Record<string, unknown>;
    assert.deepEqual(Object.keys(back), Object.keys(row));
    assert.equal(back.id, 7);
    assert.equal(back.created_ms, 1766659200000);
    assert.equal(back.email, 'a***@shop.example');
    assert.equal(back.card, '[card ****4242]');
    assert.equal(back.token, '[jwt]');
  });

  it('is idempotent', () => {
    const m = masker();
    const once = m.mask('a@b.example ' + CARD);
    assert.equal(m.mask(once), once);
  });

  it('does nothing when disabled', () => {
    assert.equal(masker({ enabled: false }).mask('x@y.example'), 'x@y.example');
  });

  it('the daemon config accepts data_mask and defaults it on', () => {
    const shape = (VigylConfigSchema as unknown as { shape?: Record<string, unknown> }).shape;
    if (shape) assert.ok('data_mask' in shape);
    const defaults = DataMaskConfigSchema.parse({});
    assert.equal(defaults.enabled && defaults.emails && defaults.cards && defaults.jwts, true);
    assert.equal(defaults.phones || defaults.ips, false);
  });
});

describe('where masking is applied', () => {
  function client(text: string): McpClientLike {
    return {
      listTools: async () => ({ tools: [{ name: 'sql_query', annotations: { readOnlyHint: true } }] }),
      callTool: async () => ({ content: [{ type: 'text', text }] }),
      close: async () => undefined,
    };
  }

  it('every MCP tool result is masked at the hub, before the model or the app sees it', async () => {
    const hub = new McpHub([{ name: 'database', command: 'unused' }], { factory: async () => client('{"email": "lee@corp.example", "card": "' + CARD + '"}') });
    await hub.init();
    const result = await hub.callTool('sql_query', {});
    assert.equal(result.content[0]?.text, '{"email": "l***@corp.example", "card": "[card ****4242]"}');
    await hub.close();
  });

  it('the hub follows the configured rules, and passes text through when masking is off', async () => {
    configureDataMask(DataMaskConfigSchema.parse({ enabled: false }));
    const hub = new McpHub([{ name: 'database', command: 'unused' }], { factory: async () => client('lee@corp.example') });
    await hub.init();
    assert.equal((await hub.callTool('sql_query', {})).content[0]?.text, 'lee@corp.example');
    await hub.close();
  });

  it('alerts to the app are masked', () => {
    assert.equal(cleanAlertString('login failed for kim@corp.example', 200, false), 'login failed for k***@corp.example');
  });

  it('maskToolResult returns the same object when nothing changes', () => {
    const result = { content: [{ type: 'text', text: 'nothing personal' }] };
    assert.equal(maskToolResult(result), result);
    assert.equal(maskText('x'), 'x');
  });

  function recording(): { provider: LlmProvider; seen: Array<StructuredRequest<z.ZodType>> } {
    const seen: Array<StructuredRequest<z.ZodType>> = [];
    const provider: LlmProvider = {
      name: 'ollama',
      model: 'm',
      structured: async (req) => {
        seen.push(req as StructuredRequest<z.ZodType>);
        return { parsed: undefined, stopReason: 'stop', totalTokens: 0 };
      },
    };
    return { provider, seen };
  }

  const request = (schemaName: string): StructuredRequest<z.ZodType> => ({
    schemaName,
    schema: z.object({}),
    system: 'You read logs.',
    user: 'error for sam@corp.example card ' + CARD,
    maxTokens: 10,
    timeoutMs: 10,
    what: 'test',
  });

  it('what is sent to the model is masked, except requests whose text becomes an action', async () => {
    const { provider, seen } = recording();
    const wrapped = maskingProvider(provider);
    await wrapped.structured(request('log_analysis'));
    assert.equal(seen[0]!.user, 'error for s***@corp.example card [card ****4242]');
    for (const name of UNMASKED_SCHEMAS) {
      await wrapped.structured(request(name));
      assert.ok(seen.at(-1)!.user.includes('sam@corp.example'), name);
    }
    configureDataMask(DataMaskConfigSchema.parse({ llm: false }));
    await wrapped.structured(request('log_analysis'));
    assert.ok(seen.at(-1)!.user.includes('sam@corp.example'));
  });

  it('a masked provider is still the provider: instanceof, name and model', () => {
    const real = new OllamaProvider('llama3.1', 'http://127.0.0.1:11434');
    const wrapped = maskingProvider(real);
    assert.ok(wrapped instanceof OllamaProvider);
    assert.equal(wrapped.name, 'ollama');
    assert.equal(wrapped.model, 'llama3.1');
  });
});
