/**
 * LLM application monitoring (part 3 feature 184).
 *
 * Vigyl's own model calls are counted in llm-usage.ts. This watches the
 * operator's APPS that call models. An app (or its OpenTelemetry collector)
 * sends OTLP/HTTP JSON traces to a receiver on 127.0.0.1 with a key; every
 * span carrying the OpenTelemetry GenAI attributes becomes one call record:
 * app (service.name), provider, model, tokens, cost, latency, error, refusal
 * and a quality signal when the span has one.
 *
 *   - Content: prompts and completions are NOT kept, unless the app put them
 *     on the span (gen_ai.input.messages / gen_ai.output.messages) AND
 *     llm_apps.capture_content is on. Then they are masked (data-mask.ts and
 *     the logger's secret redaction), capped, and only the last 50 are kept,
 *     in memory. Nothing with content is ever written to disk.
 *   - Cost: the span's own cost attribute if it has one, else the operator's
 *     llm_apps.prices for that model; unpriced calls count tokens only and
 *     are reported as unpriced, never guessed.
 *   - Baselines: hourly buckets per app (spend, requests, errors) are kept in
 *     <workspace>/.vigyl/llm-apps.json (0600), eight days, so a restart keeps
 *     the baseline. A cost spike is this hour's spend at least spike_ratio
 *     times the mean of the previous baseline_hours AND at least
 *     min_hourly_usd, with six hours of history. A failure burst is, in the
 *     last window, at least min_errors failed calls to one provider and at
 *     least error_ratio of its calls.
 *   - Alerts go through the daemon's existing alert path (the app feed and
 *     /monitor chats), once per app or provider per cooldown.
 *
 * The receiver accepts only POST /v1/traces, application/json, a body under
 * max_body_kb, and the key (Authorization: Bearer, or x-vigyl-key), compared
 * in constant time. It binds 127.0.0.1 only and refuses to start without a key.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

import type { LlmAppsConfig } from './ai-ops-config';
import { maskText } from './data-mask';
import { writeFileAtomic } from './incidents';
import { redactSecrets } from './logger';

export const LLM_APPS_FILENAME = 'llm-apps.json';
export const MAX_CALLS = 20_000;
export const MAX_CONTENT_SAMPLES = 50;
export const MAX_CONTENT_CHARS = 2000;
export const BUCKET_DAYS = 8;
/** Hours of history a cost spike needs before it alerts. */
export const MIN_BASELINE_HOURS = 6;
const HOUR = 60 * 60 * 1000;
const MAX_NAME = 120;

export interface LlmCall {
  at: number;
  app: string;
  provider: string;
  model: string;
  operation: string;
  inputTokens: number;
  outputTokens: number;
  /** USD; undefined when neither the span nor llm_apps.prices gives a price. */
  costUsd?: number;
  latencyMs: number;
  error: boolean;
  errorType?: string;
  refusal: boolean;
  /** 0 to 1, from an evaluation score or thumbs up/down on the span. */
  quality?: number;
}

export interface ContentSample {
  at: number;
  app: string;
  model: string;
  input?: string;
  output?: string;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Obj;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** An OTLP JSON AnyValue as a plain value (intValue arrives as a decimal string). */
export function anyValue(raw: unknown): unknown {
  const v = obj(raw);
  if (typeof v.stringValue === 'string') return v.stringValue;
  if (typeof v.boolValue === 'boolean') return v.boolValue;
  if (typeof v.doubleValue === 'number') return v.doubleValue;
  if (typeof v.intValue === 'string' || typeof v.intValue === 'number') {
    const n = Number(v.intValue);
    return Number.isFinite(n) ? n : undefined;
  }
  if ('arrayValue' in v) return arr(obj(v.arrayValue).values).slice(0, 50).map(anyValue);
  return undefined;
}

export function attributes(list: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const kv of arr(list).slice(0, 256)) {
    const o = obj(kv);
    if (typeof o.key === 'string') out.set(o.key, anyValue(o.value));
  }
  return out;
}

function clean(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || value === '') return fallback;
  let out = '';
  for (const ch of value.slice(0, MAX_NAME)) out += ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch;
  return out.trim() || fallback;
}

const numberOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Nanoseconds as decimal strings: the difference in milliseconds, or 0 when unreadable. */
export function spanMillis(start: unknown, end: unknown): number {
  try {
    const s = BigInt(String(start));
    const e = BigInt(String(end));
    if (e < s) return 0;
    return Number((e - s) / 1000n) / 1000;
  } catch {
    return 0;
  }
}

/** Thumbs or an evaluation score as 0 to 1; anything else is no signal. */
export function qualityOf(attrs: Map<string, unknown>): number | undefined {
  for (const key of ['gen_ai.evaluation.score.value', 'vigyl.quality.score', 'app.quality.score']) {
    const v = numberOf(attrs.get(key));
    if (v !== undefined && v >= 0 && v <= 1) return v;
  }
  for (const key of ['app.feedback', 'user.feedback', 'vigyl.feedback']) {
    const v = attrs.get(key);
    if (v === 'up' || v === 'positive' || v === 'thumbs_up' || v === 1 || v === true) return 1;
    if (v === 'down' || v === 'negative' || v === 'thumbs_down' || v === -1 || v === 0 || v === false) return 0;
  }
  return undefined;
}

function contentText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const masked = maskText(String(redactSecrets(text)));
  return masked.length > MAX_CONTENT_CHARS ? masked.slice(0, MAX_CONTENT_CHARS) + ' [cut]' : masked;
}

export interface ParseOptions {
  captureContent: boolean;
  prices: LlmAppsConfig['prices'];
  now?: number;
}

export interface ParsedTraces {
  calls: LlmCall[];
  content: ContentSample[];
  /** Spans that were not GenAI spans. */
  skipped: number;
}

/** The GenAI spans in one OTLP/HTTP JSON ExportTraceServiceRequest. */
export function parseOtlpTraces(body: unknown, options: ParseOptions): ParsedTraces {
  const calls: LlmCall[] = [];
  const content: ContentSample[] = [];
  let skipped = 0;
  const now = options.now ?? Date.now();
  for (const rs of arr(obj(body).resourceSpans).slice(0, 100)) {
    const resource = attributes(obj(obj(rs).resource).attributes);
    const app = clean(resource.get('service.name'), 'unknown');
    for (const ss of arr(obj(rs).scopeSpans).slice(0, 100)) {
      for (const rawSpan of arr(obj(ss).spans).slice(0, 2000)) {
        const span = obj(rawSpan);
        const a = attributes(span.attributes);
        const model = a.get('gen_ai.response.model') ?? a.get('gen_ai.request.model');
        if (typeof model !== 'string' && !a.has('gen_ai.operation.name')) {
          skipped += 1;
          continue;
        }
        const modelName = clean(model, 'unknown');
        const inputTokens = numberOf(a.get('gen_ai.usage.input_tokens')) ?? numberOf(a.get('gen_ai.usage.prompt_tokens')) ?? 0;
        const outputTokens = numberOf(a.get('gen_ai.usage.output_tokens')) ?? numberOf(a.get('gen_ai.usage.completion_tokens')) ?? 0;
        const reasons = arr(a.get('gen_ai.response.finish_reasons')).filter((r): r is string => typeof r === 'string');
        const errorType = a.get('error.type');
        const statusCode = obj(span.status).code;
        const price = options.prices[modelName];
        const spanCost = numberOf(a.get('gen_ai.usage.cost'));
        const cost = spanCost !== undefined && spanCost >= 0 ? spanCost : price === undefined ? undefined : (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
        let end = 0;
        try {
          end = Number(BigInt(String(span.endTimeUnixNano)) / 1_000_000n);
        } catch {
          end = 0;
        }
        const quality = qualityOf(a);
        const call: LlmCall = {
          // A span from the future or far past is counted now, so it cannot pin a bucket.
          at: end > now - BUCKET_DAYS * 24 * HOUR && end <= now + 60_000 ? end : now,
          app,
          provider: clean(a.get('gen_ai.provider.name') ?? a.get('gen_ai.system'), 'unknown'),
          model: modelName,
          operation: clean(a.get('gen_ai.operation.name'), 'unknown'),
          inputTokens: Math.max(0, Math.floor(inputTokens)),
          outputTokens: Math.max(0, Math.floor(outputTokens)),
          ...(cost === undefined ? {} : { costUsd: cost }),
          latencyMs: spanMillis(span.startTimeUnixNano, span.endTimeUnixNano),
          error: statusCode === 2 || statusCode === 'STATUS_CODE_ERROR' || typeof errorType === 'string',
          ...(typeof errorType === 'string' ? { errorType: clean(errorType, 'error') } : {}),
          refusal: reasons.includes('content_filter') || reasons.includes('refusal'),
          ...(quality === undefined ? {} : { quality }),
        };
        calls.push(call);
        if (options.captureContent && (a.has('gen_ai.input.messages') || a.has('gen_ai.output.messages'))) {
          const input = contentText(a.get('gen_ai.input.messages'));
          const output = contentText(a.get('gen_ai.output.messages'));
          content.push({ at: call.at, app, model: modelName, ...(input === undefined ? {} : { input }), ...(output === undefined ? {} : { output }) });
        }
      }
    }
  }
  return { calls, content, skipped };
}

export interface Bucket {
  hour: number;
  app: string;
  spend: number;
  requests: number;
  errors: number;
  unpriced: number;
}

export interface LlmStatsFilter {
  app?: string;
  /** Exact model name, or names; a call matches any. */
  models?: readonly string[];
  since: number;
  until?: number;
}

export interface LlmStats {
  requests: number;
  errors: number;
  errorRate: number;
  refusals: number;
  refusalRate: number;
  p50Ms: number;
  p95Ms: number;
  spendUsd: number;
  /** Calls with no price; their spend is not in spendUsd. */
  unpriced: number;
  costPerRequest?: number;
  quality?: number;
  qualitySamples: number;
}

/** Feature 184 follow-up: one UTC day of an organization's spend, as its provider's cost API reports it. */
export interface DailySpend {
  /** Start of the UTC day, ms. */
  day: number;
  app: string;
  usd: number;
}

/** Days of daily spend kept, and the history a daily spike needs. */
export const DAILY_KEEP_DAYS = 35;
export const DAILY_BASELINE_DAYS = 7;
export const MIN_DAILY_HISTORY = 3;

export interface LlmAppAlert {
  key: string;
  level: 'warning' | 'error';
  title: string;
  text: string;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

const usd = (n: number): string => '$' + (n >= 100 ? n.toFixed(0) : n.toFixed(2));

export class LlmAppMonitor {
  private calls: LlmCall[] = [];
  private samples: ContentSample[] = [];
  private buckets = new Map<string, Bucket>();
  private daily = new Map<string, DailySpend>();
  private lastAlert = new Map<string, number>();
  private dirty = false;

  constructor(
    private readonly config: () => LlmAppsConfig,
    private readonly file?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  static fileFor(workspaceRoot: string): string {
    return path.join(workspaceRoot, '.vigyl', LLM_APPS_FILENAME);
  }

  private load(): void {
    if (this.file === undefined) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { buckets?: unknown; daily?: unknown };
      for (const d of arr(raw.daily)) {
        const o = obj(d);
        const spend = numberOf(o.usd);
        if (typeof o.day !== 'number' || typeof o.app !== 'string' || spend === undefined || spend < 0) continue;
        const entry: DailySpend = { day: o.day, app: clean(o.app, 'unknown'), usd: spend };
        this.daily.set(entry.day + '|' + entry.app, entry);
      }
      for (const b of arr(raw.buckets)) {
        const o = obj(b);
        if (typeof o.hour !== 'number' || typeof o.app !== 'string') continue;
        const bucket: Bucket = { hour: o.hour, app: clean(o.app, 'unknown'), spend: numberOf(o.spend) ?? 0, requests: numberOf(o.requests) ?? 0, errors: numberOf(o.errors) ?? 0, unpriced: numberOf(o.unpriced) ?? 0 };
        this.buckets.set(bucket.hour + '|' + bucket.app, bucket);
      }
    } catch {
      // No file yet, or an unreadable one: start fresh.
    }
  }

  /** Write the hourly buckets (never content, never single calls). */
  save(): void {
    if (this.file === undefined || !this.dirty) return;
    const cutoff = this.now() - BUCKET_DAYS * 24 * HOUR;
    for (const [key, b] of this.buckets) if (b.hour < cutoff) this.buckets.delete(key);
    const dailyCutoff = this.now() - DAILY_KEEP_DAYS * 24 * HOUR;
    for (const [key, d] of this.daily) if (d.day < dailyCutoff) this.daily.delete(key);
    writeFileAtomic(this.file, JSON.stringify({ version: 1, buckets: [...this.buckets.values()], daily: [...this.daily.values()] }));
    this.dirty = false;
  }

  ingest(parsed: ParsedTraces): number {
    for (const call of parsed.calls) {
      this.calls.push(call);
      const hour = Math.floor(call.at / HOUR) * HOUR;
      const key = hour + '|' + call.app;
      const b = this.buckets.get(key) ?? { hour, app: call.app, spend: 0, requests: 0, errors: 0, unpriced: 0 };
      b.requests += 1;
      if (call.error) b.errors += 1;
      if (call.costUsd === undefined) b.unpriced += 1;
      else b.spend += call.costUsd;
      this.buckets.set(key, b);
      this.dirty = true;
    }
    if (this.calls.length > MAX_CALLS) this.calls = this.calls.slice(-MAX_CALLS);
    if (this.config().capture_content) {
      this.samples.push(...parsed.content);
      if (this.samples.length > MAX_CONTENT_SAMPLES) this.samples = this.samples.slice(-MAX_CONTENT_SAMPLES);
    }
    return parsed.calls.length;
  }

  /**
   * Feature 184 follow-up: daily spend from a provider's cost API. Each poll
   * reads the same days again, so a day's figure REPLACES the stored one
   * (never adds): polling twice cannot double the spend. Only spend: the
   * cost APIs carry no prompts, and none are asked for.
   */
  ingestDaily(entries: readonly DailySpend[]): number {
    let n = 0;
    for (const entry of entries) {
      if (!Number.isFinite(entry.day) || !Number.isFinite(entry.usd) || entry.usd < 0) continue;
      const day = Math.floor(entry.day / (24 * HOUR)) * 24 * HOUR;
      const app = clean(entry.app, 'unknown');
      this.daily.set(day + '|' + app, { day, app, usd: entry.usd });
      this.dirty = true;
      n += 1;
    }
    return n;
  }

  dailySpend(app: string): DailySpend[] {
    return [...this.daily.values()].filter((d) => d.app === app).sort((a, b) => a.day - b.day);
  }

  /** The masked content samples, newest last; empty unless capture is on. */
  contentSamples(): readonly ContentSample[] {
    return this.config().capture_content ? this.samples : [];
  }

  stats(filter: LlmStatsFilter): LlmStats {
    const until = filter.until ?? this.now();
    const models = filter.models === undefined ? undefined : new Set(filter.models);
    const picked = this.calls.filter((c) => c.at >= filter.since && c.at <= until && (filter.app === undefined || c.app === filter.app) && (models === undefined || models.has(c.model)));
    const latencies = picked.map((c) => c.latencyMs).sort((x, y) => x - y);
    const priced = picked.filter((c) => c.costUsd !== undefined);
    const spend = priced.reduce((s, c) => s + c.costUsd!, 0);
    const rated = picked.filter((c) => c.quality !== undefined);
    const errors = picked.filter((c) => c.error).length;
    const refusals = picked.filter((c) => c.refusal).length;
    const n = picked.length;
    return {
      requests: n,
      errors,
      errorRate: n === 0 ? 0 : errors / n,
      refusals,
      refusalRate: n === 0 ? 0 : refusals / n,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      spendUsd: spend,
      unpriced: n - priced.length,
      ...(priced.length === 0 ? {} : { costPerRequest: spend / priced.length }),
      ...(rated.length === 0 ? {} : { quality: rated.reduce((s, c) => s + c.quality!, 0) / rated.length }),
      qualitySamples: rated.length,
    };
  }

  /** Mean hourly spend of `app` over the baseline window before `hour`, and how many hours had data. */
  baseline(app: string, hour: number): { mean: number; hours: number } {
    const window = this.config().baseline_hours;
    let total = 0;
    let hours = 0;
    for (let i = 1; i <= window; i += 1) {
      const b = this.buckets.get(hour - i * HOUR + '|' + app);
      if (b === undefined) continue;
      total += b.spend;
      hours += 1;
    }
    // Hours with no calls count as zero spend: an app that is quiet at night has a low baseline then.
    return { mean: total / window, hours };
  }

  private due(key: string, now: number): boolean {
    const last = this.lastAlert.get(key);
    if (last !== undefined && now - last < this.config().cooldown_minutes * 60_000) return false;
    this.lastAlert.set(key, now);
    return true;
  }

  /** Cost spikes and provider failure bursts; each once per cooldown. Changes nothing. */
  evaluate(): LlmAppAlert[] {
    const cfg = this.config();
    const now = this.now();
    const hour = Math.floor(now / HOUR) * HOUR;
    const alerts: LlmAppAlert[] = [];
    for (const b of this.buckets.values()) {
      if (b.hour !== hour) continue;
      const base = this.baseline(b.app, hour);
      if (base.hours < MIN_BASELINE_HOURS || b.spend < cfg.min_hourly_usd) continue;
      if (b.spend < cfg.spike_ratio * base.mean) continue;
      const key = 'cost:' + b.app;
      if (!this.due(key, now)) continue;
      const ratio = base.mean > 0 ? (b.spend / base.mean).toFixed(1) + 'x' : 'new spend';
      alerts.push({
        key, level: 'warning', title: 'LLM cost spike: ' + b.app,
        text: b.app + ' has spent ' + usd(b.spend) + ' on model calls this hour, ' + ratio + ' its ' + cfg.baseline_hours + '-hour average of ' + usd(base.mean) + ' an hour (' + b.requests + ' calls' + (b.unpriced > 0 ? ', ' + b.unpriced + ' unpriced' : '') + '). Nothing was changed. The runaway-cost runbook has the next steps.',
      });
    }
    alerts.push(...this.dailySpikes(cfg, now));
    const since = now - cfg.burst.window_minutes * 60_000;
    const groups = new Map<string, { app: string; provider: string; n: number; errors: number; types: Map<string, number> }>();
    for (let i = this.calls.length - 1; i >= 0; i -= 1) {
      const c = this.calls[i]!;
      if (c.at < since) continue;
      const key = c.app + '|' + c.provider;
      const g = groups.get(key) ?? { app: c.app, provider: c.provider, n: 0, errors: 0, types: new Map<string, number>() };
      g.n += 1;
      if (c.error) {
        g.errors += 1;
        const t = c.errorType ?? 'error';
        g.types.set(t, (g.types.get(t) ?? 0) + 1);
      }
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      if (g.errors < cfg.burst.min_errors || g.errors / g.n < cfg.burst.error_ratio) continue;
      const key = 'burst:' + g.app + '|' + g.provider;
      if (!this.due(key, now)) continue;
      const top = [...g.types.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([t, n]) => t + ' x' + n).join(', ');
      alerts.push({
        key, level: 'error', title: 'LLM provider failing: ' + g.provider,
        text: g.errors + ' of ' + g.n + ' calls from ' + g.app + ' to ' + g.provider + ' failed in the last ' + cfg.burst.window_minutes + ' minutes (' + top + '). Check the provider status page and the gateway failover order (aigateway_failover).',
      });
    }
    return alerts;
  }

  /**
   * The same spike rule on the cost APIs' daily figures: the latest finished
   * UTC day at least spike_ratio times the mean of the DAILY_BASELINE_DAYS
   * before it (missing days count as zero), with MIN_DAILY_HISTORY days of
   * history, and at least 24 x min_hourly_usd.
   */
  private dailySpikes(cfg: LlmAppsConfig, now: number): LlmAppAlert[] {
    const DAY = 24 * HOUR;
    const latest = Math.floor(now / DAY) * DAY - DAY;
    const out: LlmAppAlert[] = [];
    for (const app of new Set([...this.daily.values()].map((d) => d.app))) {
      const today = this.daily.get(latest + '|' + app);
      if (today === undefined || today.usd < 24 * cfg.min_hourly_usd) continue;
      let total = 0;
      let days = 0;
      for (let i = 1; i <= DAILY_BASELINE_DAYS; i += 1) {
        const d = this.daily.get(latest - i * DAY + '|' + app);
        if (d !== undefined) {
          total += d.usd;
          days += 1;
        }
      }
      if (days < MIN_DAILY_HISTORY) continue;
      const mean = total / DAILY_BASELINE_DAYS;
      if (today.usd < cfg.spike_ratio * mean) continue;
      // Once per app and day: the figure does not change hour to hour.
      const key = 'cost-day:' + app + ':' + latest;
      if (this.lastAlert.has(key)) continue;
      this.lastAlert.set(key, now);
      const ratio = mean > 0 ? (today.usd / mean).toFixed(1) + 'x' : 'new spend';
      out.push({
        key, level: 'warning', title: 'LLM cost spike: ' + app,
        text: app + ' spent ' + usd(today.usd) + ' on ' + new Date(latest).toISOString().slice(0, 10) + ' (UTC), ' + ratio + ' its ' + DAILY_BASELINE_DAYS +
          '-day average of ' + usd(mean) + ' a day, by the provider cost API. Nothing was changed. The runaway-cost runbook has the next steps.',
      });
    }
    return out;
  }

  /** "/llmapps": one line per app for the last hour and the day. */
  summary(): string {
    const now = this.now();
    const apps = [...new Set(this.calls.filter((c) => c.at >= now - 24 * HOUR).map((c) => c.app))].sort().slice(0, 20);
    if (apps.length === 0) return 'No model calls from your apps in the last 24 hours. Point an app OpenTelemetry exporter at the llm_apps receiver (docs/LLM-APP-MONITORING.md).';
    const lines = ['Apps calling models (last hour; last 24 hours):'];
    for (const app of apps) {
      const h = this.stats({ app, since: now - HOUR });
      const d = this.stats({ app, since: now - 24 * HOUR });
      lines.push('- ' + app + ': ' + h.requests + ' calls, ' + usd(h.spendUsd) + ', errors ' + (h.errorRate * 100).toFixed(1) + '%, p95 ' + Math.round(h.p95Ms) + ' ms' +
        (h.quality === undefined ? '' : ', quality ' + h.quality.toFixed(2)) + '; ' + d.requests + ' calls, ' + usd(d.spendUsd) + ', refusals ' + d.refusals + (d.unpriced > 0 ? ', ' + d.unpriced + ' unpriced' : ''));
    }
    return lines.join(String.fromCharCode(10));
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time key check on the two digests (equal length always). */
export function keyMatches(given: string | undefined, key: string): boolean {
  if (key === '' || given === undefined || given === '') return false;
  return timingSafeEqual(digest(given), digest(key));
}

export interface ReceiverOptions {
  config: () => LlmAppsConfig;
  monitor: LlmAppMonitor;
  /** Tests: port 0 picks a free one. */
  port?: number;
  onError?: (message: string) => void;
}

/** The OTLP/HTTP JSON receiver. 127.0.0.1 only; refuses to start without a key. */
export class LlmAppReceiver {
  private server: http.Server | undefined;

  constructor(private readonly options: ReceiverOptions) {}

  async start(): Promise<number> {
    const cfg = this.options.config();
    if (cfg.key_value === '') throw new Error('llm_apps is on but ' + cfg.key_env + ' is not set in .env; the receiver did not start.');
    const server = http.createServer((req, res) => this.handle(req, res));
    server.requestTimeout = 10_000;
    server.headersTimeout = 5_000;
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port ?? cfg.port, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    return typeof address === 'object' && address !== null ? address.port : 0;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private reply(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const cfg = this.options.config();
    const url = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST' || url !== '/v1/traces') return this.reply(res, 404, { message: 'POST /v1/traces only' });
    const auth = req.headers.authorization;
    const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
    const header = req.headers['x-vigyl-key'];
    const given = bearer ?? (typeof header === 'string' ? header : undefined);
    if (!keyMatches(given, cfg.key_value)) {
      req.resume();
      return this.reply(res, 401, { message: 'missing or wrong key' });
    }
    const type = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!type.startsWith('application/json')) {
      req.resume();
      return this.reply(res, 415, { message: 'OTLP/HTTP JSON only (application/json); protobuf is not accepted' });
    }
    const max = cfg.max_body_kb * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > max) {
        refused = true;
        this.reply(res, 413, { message: 'body over llm_apps.max_body_kb' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (refused) return;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return this.reply(res, 400, { message: 'not JSON' });
      }
      try {
        const parsed = parseOtlpTraces(body, { captureContent: cfg.capture_content, prices: cfg.prices });
        this.options.monitor.ingest(parsed);
        this.reply(res, 200, { partialSuccess: {} });
      } catch {
        this.options.onError?.('An OTLP batch could not be read.');
        this.reply(res, 400, { message: 'could not read the batch' });
      }
    });
  }
}
