/**
 * OpenTelemetry export (part 3 feature 141): spans as OTLP/HTTP JSON.
 *
 * No OpenTelemetry SDK: one fetch per batch to <endpoint>/v1/traces with an
 * ExportTraceServiceRequest. The GenAI semantic conventions are still marked
 * Development (docs/OTEL-STATUS.md), so everything that knows their names is
 * in agent-observe.ts and the wire format is here; a different exporter only
 * has to implement SpanSink.
 *
 * Rules the daemon depends on:
 *   - emit() is synchronous and cheap. It never waits on the network and
 *     never throws; a full queue drops the oldest span and counts it.
 *   - The queue is bounded (max_queue spans); a batch is at most batch_size.
 *   - Retries only on what OTLP calls retryable (408, 429, 502, 503, 504, a
 *     network error), honouring Retry-After, with capped exponential backoff
 *     and jitter; anything else drops the batch. One send at a time.
 *   - No redirects: one would carry the spans and the collector key elsewhere.
 */
import { randomBytes } from 'node:crypto';
import { modelEndpointProblem, trimBase } from './llm-endpoints';
import { logger } from './logger';

export const OTLP_TRACES_PATH = '/v1/traces';
export const TELEMETRY_SCOPE = '@vigylx/daemon';

/** OTLP SpanKind (opentelemetry-proto trace.proto). */
export const SPAN_KIND = { INTERNAL: 1, SERVER: 2, CLIENT: 3 } as const;
/** OTLP Status.StatusCode. */
export const STATUS_CODE = { UNSET: 0, OK: 1, ERROR: 2 } as const;
/** OTLP/HTTP: the only statuses a client may retry. */
export const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

/** A span attribute: OTLP AnyValue, as plain data. */
export type AttrValue = string | number | boolean | readonly AttrValue[] | { readonly [key: string]: AttrValue };

export interface SpanRecord {
  /** 32 lowercase hex digits. */
  traceId: string;
  /** 16 lowercase hex digits. */
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startMs: number;
  endMs: number;
  attributes: Record<string, AttrValue>;
  /** Set when the operation failed; the span's status becomes ERROR. */
  error?: string;
}

/** The swappable seam. */
export interface SpanSink {
  emit(span: SpanRecord): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

export function isTraceId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 32) return false;
  for (const char of value) if (!'0123456789abcdef'.includes(char)) return false;
  return value !== '0'.repeat(32);
}

/** Milliseconds to OTLP's fixed64 nanoseconds, as the decimal string JSON wants. */
export function unixNanos(ms: number): string {
  const whole = Math.max(0, Math.floor(ms));
  const fraction = Math.max(0, Math.round((ms - whole) * 1_000_000));
  if (whole === 0) return String(fraction);
  return String(whole) + String(Math.min(fraction, 999_999)).padStart(6, '0');
}

const MAX_DEPTH = 6;

/** OTLP JSON AnyValue. int64 goes as a decimal string. */
export function anyValue(value: AttrValue, depth = 0): Record<string, unknown> {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { stringValue: String(value) };
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (depth >= MAX_DEPTH) return { stringValue: '[truncated]' };
  if (Array.isArray(value)) return { arrayValue: { values: value.map((item: AttrValue) => anyValue(item, depth + 1)) } };
  const object = value as { readonly [key: string]: AttrValue };
  return { kvlistValue: { values: Object.entries(object).map(([key, item]) => ({ key, value: anyValue(item, depth + 1) })) } };
}

export function keyValues(attributes: Record<string, AttrValue>): Array<{ key: string; value: Record<string, unknown> }> {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: anyValue(value) }));
}

export interface ResourceInfo {
  serviceName: string;
  serviceVersion: string;
}

/** One ExportTraceServiceRequest (opentelemetry-proto, JSON mapping). */
export function toOtlpJson(spans: readonly SpanRecord[], resource: ResourceInfo): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: keyValues({
            'service.name': resource.serviceName,
            'service.version': resource.serviceVersion,
            'telemetry.sdk.name': 'vigyl-otlp-json',
            'telemetry.sdk.language': 'nodejs',
          }),
        },
        scopeSpans: [
          {
            scope: { name: TELEMETRY_SCOPE, version: resource.serviceVersion },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: unixNanos(span.startMs),
              endTimeUnixNano: unixNanos(Math.max(span.endMs, span.startMs)),
              attributes: keyValues(span.error === undefined ? span.attributes : { ...span.attributes, 'error.type': span.error }),
              status: span.error === undefined ? { code: STATUS_CODE.UNSET } : { code: STATUS_CODE.ERROR, message: span.error },
            })),
          },
        ],
      },
    ],
  };
}

/** <endpoint>/v1/traces, unless the endpoint already names a path. */
export function tracesUrl(endpoint: string): string {
  const base = trimBase(endpoint);
  try {
    const url = new URL(base);
    if (url.pathname === '' || url.pathname === '/') return base + OTLP_TRACES_PATH;
  } catch {
    return base;
  }
  return base;
}

/** Retry-After in ms: seconds or an HTTP date; undefined when absent or unusable. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null || header.trim() === '') return undefined;
  const text = header.trim();
  let allDigits = true;
  for (const char of text) if (char < '0' || char > '9') allDigits = false;
  if (allDigits) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

export interface OtlpExporterOptions {
  endpoint: string;
  headers?: Record<string, string>;
  serviceName: string;
  serviceVersion: string;
  batchSize?: number;
  flushIntervalMs?: number;
  maxQueue?: number;
  timeoutMs?: number;
  maxRetries?: number;
  /** Injected by tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface ExporterStats {
  queued: number;
  sent: number;
  dropped: number;
  failedBatches: number;
}

export const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 500;

export class OtlpHttpExporter implements SpanSink {
  private readonly url: string;
  private readonly queue: SpanRecord[] = [];
  private readonly batchSize: number;
  private readonly maxQueue: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly request: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly timer: NodeJS.Timeout | undefined;
  private sending: Promise<void> | undefined;
  private closed = false;
  private readonly counts = { sent: 0, dropped: 0, failedBatches: 0 };
  private lastWarnAt = 0;

  constructor(private readonly options: OtlpExporterOptions) {
    const problem = modelEndpointProblem(options.endpoint);
    if (problem !== '') throw new Error('telemetry.otlp.endpoint ' + problem);
    this.url = tracesUrl(options.endpoint);
    this.batchSize = options.batchSize ?? 64;
    this.maxQueue = options.maxQueue ?? 1000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 5;
    this.request = options.fetch ?? fetch;
    // Backoff timers are awaited by a pending send, so they are not unref'd.
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    const every = options.flushIntervalMs ?? 5000;
    if (every > 0) {
      // Nothing awaits this timer, so it must not keep the process alive.
      this.timer = setInterval(() => void this.flush(), every);
      this.timer.unref();
    }
  }

  get stats(): ExporterStats {
    return { queued: this.queue.length, ...this.counts };
  }

  emit(span: SpanRecord): void {
    if (this.closed) return;
    if (this.queue.length >= this.maxQueue) {
      this.queue.shift();
      this.counts.dropped += 1;
    }
    this.queue.push(span);
    if (this.queue.length >= this.batchSize && this.sending === undefined) void this.flush();
  }

  /** Send everything queued now, one batch at a time. Never rejects. */
  flush(): Promise<void> {
    if (this.sending !== undefined) return this.sending;
    if (this.queue.length === 0) return Promise.resolve();
    this.sending = this.drain().finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  }

  async close(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    await this.flush();
    this.closed = true;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.batchSize);
      const ok = await this.sendBatch(batch);
      if (ok) this.counts.sent += batch.length;
      else {
        this.counts.failedBatches += 1;
        this.counts.dropped += batch.length;
      }
    }
  }

  private async sendBatch(batch: SpanRecord[]): Promise<boolean> {
    const body = JSON.stringify(toOtlpJson(batch, { serviceName: this.options.serviceName, serviceVersion: this.options.serviceVersion }));
    for (let attempt = 0; ; attempt += 1) {
      let status = 0;
      let retryAfter: number | undefined;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.request(this.url, {
          method: 'POST',
          headers: { ...(this.options.headers ?? {}), 'Content-Type': 'application/json' },
          body,
          redirect: 'error',
          signal: controller.signal,
        });
        status = response.status;
        retryAfter = retryAfterMs(response.headers.get('retry-after'), this.now());
        await response.body?.cancel().catch(() => undefined);
      } catch {
        status = 0;
      } finally {
        clearTimeout(timeout);
      }
      if (status >= 200 && status < 300) return true;
      const retryable = status === 0 || RETRYABLE_STATUS.has(status);
      if (!retryable || attempt >= this.maxRetries) {
        this.warn(status, retryable);
        return false;
      }
      const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt) * (0.5 + this.random() / 2);
      await this.sleep(Math.min(MAX_BACKOFF_MS, retryAfter ?? backoff));
    }
  }

  private warn(status: number, retryable: boolean): void {
    const now = this.now();
    if (now - this.lastWarnAt < 60_000) return;
    this.lastWarnAt = now;
    // The URL and headers are not logged: a hosted collector's key may be in either.
    logger.warn('Telemetry export failed; spans dropped', { status, gaveUpAfterRetries: retryable });
  }
}

/** A sink that keeps spans in memory: tests, and `vigyl doctor`-style checks. */
export class MemorySpanSink implements SpanSink {
  readonly spans: SpanRecord[] = [];
  constructor(private readonly max = 1000) {}
  emit(span: SpanRecord): void {
    if (this.spans.length >= this.max) this.spans.shift();
    this.spans.push(span);
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}
