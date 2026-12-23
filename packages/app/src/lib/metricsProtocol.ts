import type { TerminalEvent } from './wsClient';

export interface Metric {
  name: string;
  value: number | null;
  unit: string;
  status: 'ok' | 'warn' | 'critical' | 'unknown';
}

export interface MetricsSnapshot {
  status: 'metrics';
  source: 'datadog';
  fetchedAt: string;
  windowMinutes: 15;
  cached: boolean;
  metrics: Metric[];
}

export type MetricsResult = MetricsSnapshot | 'not_configured' | 'unavailable';

export interface MetricsActions {
  metrics(): Promise<MetricsResult>;
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40 ||
      !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$/.test(value)) return false;
  // Validate the calendar day separately, before applying the zone offset.
  const day = value.slice(0, 10);
  return Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}

function isMetric(item: unknown): item is Metric {
  if (!exact(item, ['name', 'value', 'unit', 'status'])) return false;
  const { name, value, unit, status } = item;
  if (typeof name !== 'string' || !name.trim() || name.length > 32 ||
      typeof unit !== 'string' || unit.length > 8) return false;
  if (status === 'unknown') return value === null;
  return (status === 'ok' || status === 'warn' || status === 'critical') && Number.isFinite(value);
}

export function parseMetricsSnapshot(data: unknown): MetricsSnapshot | null {
  if (!exact(data, ['status', 'source', 'fetchedAt', 'windowMinutes', 'cached', 'metrics'])) return null;
  const { status, source, fetchedAt, windowMinutes, cached, metrics } = data;
  if (status !== 'metrics' || source !== 'datadog' || !timestamp(fetchedAt) ||
      windowMinutes !== 15 || typeof cached !== 'boolean' ||
      !Array.isArray(metrics) || metrics.length < 1 || metrics.length > 8) return null;
  for (const item of metrics) if (!isMetric(item)) return null;
  return { status, source, fetchedAt, windowMinutes, cached, metrics };
}

export function parseMetricsReply({ type, payload }: Pick<TerminalEvent, 'type' | 'payload'>): MetricsResult | null {
  if (type === 'success') return parseMetricsSnapshot(payload.data);
  if (type !== 'error' || !exact(payload, ['message', 'data']) || typeof payload.message !== 'string') return null;
  const { data } = payload;
  if (!exact(data, ['status', 'reason']) || data.status !== 'refused') return null;
  return data.reason === 'not_configured' || data.reason === 'unavailable' ? data.reason : null;
}
