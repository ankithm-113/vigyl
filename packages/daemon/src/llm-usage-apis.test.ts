import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LlmAppsConfigSchema, UsageApisConfigSchema, type UsageApisConfig } from './ai-ops-config';
import { LlmAppMonitor } from './llm-app-monitor';
import {
  ANTHROPIC_COST_URL,
  OPENAI_COSTS_URL,
  UsageApiPoller,
  fetchDailySpend,
  parseAnthropicCosts,
  parseOpenAiCosts,
  type FetchLike,
} from './llm-usage-apis';

// Feature 184 follow-up: the providers' own cost APIs, read-only, into the same baseline.

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-25T12:00:00Z');
const KEY = ['admin', 'test', 'value'].join('-');

interface Sent {
  url: string;
  init: Parameters<FetchLike>[1];
}

function fakeFetch(pages: unknown[], status = 200): { fetcher: FetchLike; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetcher: FetchLike = async (url, init) => {
    sent.push({ url, init });
    const body = pages.shift() ?? {};
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetcher, sent };
}

function config(overrides: Record<string, unknown> = {}): UsageApisConfig {
  return UsageApisConfigSchema.parse(overrides);
}

describe('parsing the cost pages', () => {
  it('OpenAI: amount.value in USD per daily bucket, other currencies skipped, next_page followed', () => {
    const page = {
      object: 'page',
      data: [
        { object: 'bucket', start_time: 1766448000, end_time: 1766534400, results: [
          { object: 'organization.costs.result', amount: { value: 1.25, currency: 'usd' }, line_item: null, project_id: null },
          { object: 'organization.costs.result', amount: { value: 0.75, currency: 'usd' }, line_item: null, project_id: null },
          { object: 'organization.costs.result', amount: { value: 99, currency: 'eur' }, line_item: null, project_id: null },
        ] },
      ],
      has_more: true,
      next_page: 'page_2',
    };
    const parsed = parseOpenAiCosts(page, 'openai (organization)');
    assert.deepEqual(parsed.days, [{ day: 1766448000 * 1000, app: 'openai (organization)', usd: 2 }]);
    assert.equal(parsed.next, 'page_2');
  });

  it('Anthropic: amount is a decimal string in cents', () => {
    const page = {
      data: [{ starting_at: '2026-12-23T00:00:00Z', ending_at: '2026-12-24T00:00:00Z', results: [
        { amount: '123.45', currency: 'USD', description: 'Claude', cost_type: 'tokens' },
        { amount: '76.55', currency: 'USD', description: 'Claude', cost_type: 'web_search' },
      ] }],
      has_more: false,
      next_page: null,
    };
    const parsed = parseAnthropicCosts(page, 'anthropic (organization)');
    assert.equal(parsed.days.length, 1);
    assert.ok(Math.abs(parsed.days[0]!.usd - 2) < 1e-9, '200 cents is two dollars');
    assert.equal(parsed.next, undefined);
  });
});

describe('the requests', () => {
  it('only GET with no body to the fixed host, with only the auth headers: no prompt ever leaves', async () => {
    for (const provider of ['openai', 'anthropic'] as const) {
      const { fetcher, sent } = fakeFetch([{ data: [], has_more: true, next_page: 'p2' }, { data: [], has_more: false }]);
      await fetchDailySpend(provider, KEY, 'x', fetcher, NOW);
      assert.equal(sent.length, 2, 'the next page was followed');
      for (const request of sent) {
        assert.equal(request.init.method, 'GET');
        assert.equal('body' in request.init, false);
        assert.equal(request.init.redirect, 'error', 'a redirect cannot carry the key elsewhere');
        const url = new URL(request.url);
        assert.equal(url.origin + url.pathname, provider === 'openai' ? OPENAI_COSTS_URL : ANTHROPIC_COST_URL);
        const allowed = provider === 'openai' ? ['start_time', 'bucket_width', 'limit', 'page'] : ['starting_at', 'bucket_width', 'limit', 'page'];
        for (const name of url.searchParams.keys()) assert.ok(allowed.includes(name), 'unexpected parameter ' + name);
        assert.equal(url.searchParams.get('bucket_width'), '1d');
        const headers = Object.keys(request.init.headers).sort();
        assert.deepEqual(headers, provider === 'openai' ? ['Authorization'] : ['anthropic-version', 'x-api-key']);
      }
      assert.equal(new URL(sent[1]!.url).searchParams.get('page'), 'p2');
    }
  });

  it('a refused key says what kind of key is needed and never repeats the key', async () => {
    const { fetcher } = fakeFetch([], 401);
    await assert.rejects(fetchDailySpend('openai', KEY, 'x', fetcher, NOW), (err: Error) => {
      assert.match(err.message, /HTTP 401: it needs an organization Admin key/);
      assert.equal(err.message.includes(KEY), false);
      return true;
    });
    await assert.rejects(fetchDailySpend('anthropic', '', 'x', fetcher, NOW), /no Admin key/);
  });
});

describe('the poller', () => {
  it('is off by default and then calls nothing', async () => {
    const { fetcher, sent } = fakeFetch([]);
    const poller = new UsageApiPoller({ config: () => config(), ingest: () => undefined, onError: () => undefined, fetcher, now: () => NOW });
    assert.deepEqual(poller.enabled(), []);
    poller.start();
    poller.stop();
    assert.equal(await poller.poll('openai'), 0);
    assert.equal(sent.length, 0);
    assert.equal(LlmAppsConfigSchema.parse({}).usage_apis.anthropic.enabled, false);
  });

  it('feeds the same monitor; a repeated poll replaces a day, never doubles it; a spike alerts once', async () => {
    const monitor = new LlmAppMonitor(() => LlmAppsConfigSchema.parse({ enabled: true }), undefined, () => NOW);
    const today = Math.floor(NOW / DAY) * DAY;
    const bucket = (daysAgo: number, cents: number) => ({ starting_at: new Date(today - daysAgo * DAY).toISOString(), results: [{ amount: String(cents), currency: 'USD' }] });
    const history = [bucket(8, 1000), bucket(7, 1000), bucket(6, 1000), bucket(5, 1000), bucket(4, 1000), bucket(3, 1000), bucket(2, 1000)];
    const errors: string[] = [];
    let pages: unknown[] = [{ data: [...history, bucket(1, 1000)], has_more: false }];
    const fetcher: FetchLike = async () => ({ ok: true, status: 200, json: async () => pages.shift() });
    const cfg = config({ anthropic: { enabled: true, admin_key_value: KEY } });
    const poller = new UsageApiPoller({ config: () => cfg, ingest: (days) => monitor.ingestDaily(days), onError: (m) => errors.push(m), fetcher, now: () => NOW });
    assert.equal(await poller.poll('anthropic'), 8);
    assert.equal(monitor.dailySpend('anthropic (organization)').reduce((s, d) => s + d.usd, 0), 80);
    assert.deepEqual(monitor.evaluate().filter((a) => a.key.startsWith('cost-day')), [], 'a flat week does not alert');

    // Yesterday is revised upward on the next poll: replaced, not added.
    pages = [{ data: [...history, bucket(1, 10_000)], has_more: false }];
    await poller.poll('anthropic');
    assert.equal(monitor.dailySpend('anthropic (organization)').at(-1)?.usd, 100);
    const spikes = monitor.evaluate().filter((a) => a.key.startsWith('cost-day'));
    assert.equal(spikes.length, 1);
    assert.match(spikes[0]!.title, /LLM cost spike: anthropic [(]organization[)]/);
    assert.deepEqual(monitor.evaluate().filter((a) => a.key.startsWith('cost-day')), [], 'once per day');
    assert.deepEqual(errors, []);
  });

  it('a failed poll is reported without the key and changes nothing', async () => {
    const monitor = new LlmAppMonitor(() => LlmAppsConfigSchema.parse({ enabled: true }), undefined, () => NOW);
    const errors: string[] = [];
    const fetcher: FetchLike = async () => {
      throw new Error('connect ECONNREFUSED with ' + KEY);
    };
    const poller = new UsageApiPoller({ config: () => config({ openai: { enabled: true, admin_key_value: KEY } }), ingest: (days) => monitor.ingestDaily(days), onError: (m) => errors.push(m), fetcher, now: () => NOW });
    assert.equal(await poller.poll('openai'), 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.includes(KEY), false);
    assert.deepEqual(monitor.dailySpend('openai (organization)'), []);
  });
});
