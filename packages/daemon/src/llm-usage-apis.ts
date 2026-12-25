/**
 * Provider cost APIs for LLM app monitoring (part 3 feature 184 follow-up).
 *
 * OTLP shows the calls an app reports. These pollers read what the provider
 * itself bills the organization, a day at a time, and feed it to the same
 * monitor (llm-app-monitor.ts ingestDaily) so the same spike rule and alert
 * path apply:
 *
 *   - OpenAI:    GET https://api.openai.com/v1/organization/costs
 *                (Authorization: Bearer <Admin key>; start_time in Unix
 *                seconds; bucket_width 1d; results[].amount = { value, currency }).
 *   - Anthropic: GET https://api.anthropic.com/v1/organizations/cost_report
 *                (x-api-key: <Admin key>, anthropic-version; starting_at in
 *                RFC 3339; bucket_width 1d; results[].amount is a decimal
 *                STRING in cents, currency "USD").
 *
 * docs/AI-OPS-STATUS.md records what was read in the vendors' docs and what
 * is not verified.
 *
 * What this does not do, on purpose:
 *   - It only ever sends GET with no body to those two fixed hosts. No prompt,
 *     completion or model call ever leaves here; the responses carry only
 *     spend, and only spend is kept.
 *   - The Admin keys come from .env (config.ts fills admin_key_value and
 *     refuses one in the config file). They are never logged: an error says
 *     the status code, never the request.
 *   - Off by default, per provider.
 */
import type { UsageApisConfig } from './ai-ops-config';
import type { DailySpend } from './llm-app-monitor';

export const OPENAI_COSTS_URL = 'https://api.openai.com/v1/organization/costs';
export const ANTHROPIC_COST_URL = 'https://api.anthropic.com/v1/organizations/cost_report';
/** The version the Anthropic docs' examples send (checked 2026-12-25). */
export const ANTHROPIC_VERSION = '2026-10-21';
/** Days read back on every poll: a late or corrected day is picked up. */
export const LOOKBACK_DAYS = 8;
/** Pages followed per poll, at most. */
export const MAX_PAGES = 10;
const DAY = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 20_000;

export type UsageProvider = 'openai' | 'anthropic';

export type FetchLike = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal?: AbortSignal; redirect: 'error' }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Obj;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export class UsageApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageApiError';
  }
}

/** One page of OpenAI costs as daily spend (USD only; other currencies are skipped). */
export function parseOpenAiCosts(body: unknown, app: string): { days: DailySpend[]; next?: string } {
  const page = obj(body);
  const days: DailySpend[] = [];
  for (const raw of arr(page.data)) {
    const bucket = obj(raw);
    if (typeof bucket.start_time !== 'number' || !Number.isFinite(bucket.start_time)) continue;
    let usd = 0;
    for (const r of arr(bucket.results)) {
      const amount = obj(obj(r).amount);
      if (typeof amount.value !== 'number' || !Number.isFinite(amount.value)) continue;
      if (String(amount.currency ?? 'usd').toLowerCase() !== 'usd') continue;
      usd += amount.value;
    }
    days.push({ day: bucket.start_time * 1000, app, usd: Math.max(0, usd) });
  }
  const next = page.has_more === true && typeof page.next_page === 'string' && page.next_page !== '' ? page.next_page : undefined;
  return next === undefined ? { days } : { days, next };
}

/** One page of the Anthropic cost report as daily spend: amounts are decimal strings in cents. */
export function parseAnthropicCosts(body: unknown, app: string): { days: DailySpend[]; next?: string } {
  const page = obj(body);
  const days: DailySpend[] = [];
  for (const raw of arr(page.data)) {
    const bucket = obj(raw);
    const start = typeof bucket.starting_at === 'string' ? Date.parse(bucket.starting_at) : Number.NaN;
    if (!Number.isFinite(start)) continue;
    let cents = 0;
    for (const r of arr(bucket.results)) {
      const result = obj(r);
      if (String(result.currency ?? 'USD').toUpperCase() !== 'USD') continue;
      const value = typeof result.amount === 'string' ? Number(result.amount) : Number.NaN;
      if (Number.isFinite(value)) cents += value;
    }
    days.push({ day: start, app, usd: Math.max(0, cents / 100) });
  }
  const next = page.has_more === true && typeof page.next_page === 'string' && page.next_page !== '' ? page.next_page : undefined;
  return next === undefined ? { days } : { days, next };
}

/** The request for one page. GET, no body; only the auth headers. */
export function costRequest(provider: UsageProvider, key: string, now: number, page?: string): { url: string; headers: Record<string, string> } {
  const startDay = Math.floor(now / DAY) * DAY - LOOKBACK_DAYS * DAY;
  if (provider === 'openai') {
    const params = new URLSearchParams({ start_time: String(Math.floor(startDay / 1000)), bucket_width: '1d', limit: String(LOOKBACK_DAYS + 1) });
    if (page !== undefined) params.set('page', page);
    return { url: OPENAI_COSTS_URL + '?' + params.toString(), headers: { Authorization: 'Bearer ' + key } };
  }
  const params = new URLSearchParams({ starting_at: new Date(startDay).toISOString(), bucket_width: '1d', limit: String(LOOKBACK_DAYS + 1) });
  if (page !== undefined) params.set('page', page);
  return { url: ANTHROPIC_COST_URL + '?' + params.toString(), headers: { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION } };
}

/** Read the last LOOKBACK_DAYS of one provider's daily spend. Throws UsageApiError, never with the key in it. */
export async function fetchDailySpend(provider: UsageProvider, key: string, app: string, fetcher: FetchLike, now: number): Promise<DailySpend[]> {
  if (key === '') throw new UsageApiError(provider + ' cost API: no Admin key (set the admin_key_env variable in .env)');
  const all: DailySpend[] = [];
  let page: string | undefined;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const request = costRequest(provider, key, now, page);
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetcher(request.url, { method: 'GET', headers: request.headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    } catch (err) {
      throw new UsageApiError(provider + ' cost API did not answer (' + (err instanceof Error ? err.name : 'error') + ')');
    }
    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403 ? ': it needs an organization Admin key' : '';
      throw new UsageApiError(provider + ' cost API answered HTTP ' + response.status + hint);
    }
    const parsed = provider === 'openai' ? parseOpenAiCosts(await response.json(), app) : parseAnthropicCosts(await response.json(), app);
    all.push(...parsed.days);
    if (parsed.next === undefined) break;
    page = parsed.next;
  }
  return all;
}

export interface UsagePollerOptions {
  config: () => UsageApisConfig;
  ingest: (days: readonly DailySpend[]) => void;
  onError: (message: string) => void;
  fetcher?: FetchLike;
  now?: () => number;
}

/** Polls each enabled provider on its interval. Nothing awaits the timers: each poll is self-contained. */
export class UsageApiPoller {
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly fetcher: FetchLike;
  private readonly now: () => number;

  constructor(private readonly options: UsagePollerOptions) {
    this.fetcher = options.fetcher ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
  }

  /** The providers turned on. */
  enabled(): UsageProvider[] {
    const config = this.options.config();
    return (['openai', 'anthropic'] as const).filter((p) => config[p].enabled);
  }

  /** One poll of one provider. Resolves either way; a failure goes to onError. */
  async poll(provider: UsageProvider): Promise<number> {
    const block = this.options.config()[provider];
    if (!block.enabled) return 0;
    try {
      const days = await fetchDailySpend(provider, block.admin_key_value, block.app, this.fetcher, this.now());
      this.options.ingest(days);
      return days.length;
    } catch (err) {
      this.options.onError(err instanceof UsageApiError ? err.message : provider + ' cost API poll failed');
      return 0;
    }
  }

  start(): void {
    for (const provider of this.enabled()) {
      void this.poll(provider);
      const timer = setInterval(() => void this.poll(provider), this.options.config()[provider].interval_minutes * 60_000);
      timer.unref?.();
      this.timers.push(timer);
    }
  }

  stop(): void {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
  }
}
