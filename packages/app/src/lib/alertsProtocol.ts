/**
 * Alerts from the daemon (log watcher, health, PagerDuty escalation): the
 * `alert` frame and the /alerts reply. Both are checked field by field; an
 * unknown field, source or level, or anything oversized, is refused whole.
 */
export type AlertSource = 'log' | 'health' | 'escalation';
export type AlertLevel = 'info' | 'warning' | 'error' | 'critical';

export interface AlertPayload {
  source: AlertSource;
  level: AlertLevel;
  title: string;
  text: string;
  at: string;
}

export interface AlertItem extends AlertPayload {
  id: string;
}

export type AlertEvent = { id: string; type: 'alert'; payload: AlertPayload };

export const MAX_ALERT_TITLE = 80;
export const MAX_ALERT_TEXT = 500;
export const MAX_ALERTS = 50;
export const ALERTS_COMMAND = '/alerts';

const SOURCES: readonly string[] = ['log', 'health', 'escalation'];
const LEVELS: readonly string[] = ['info', 'warning', 'error', 'critical'];

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

/** No control bytes; a newline only where `newlines` allows it. */
function clean(value: string, newlines: boolean): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 10 && newlines) continue;
    if (code < 32 || (code >= 127 && code < 160)) return false;
  }
  return true;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40 ||
      !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$/.test(value)) return false;
  const day = value.slice(0, 10);
  return Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9_:.-]+$/.test(value);
}

export function parseAlertPayload(value: unknown): AlertPayload | null {
  if (!exact(value, ['source', 'level', 'title', 'text', 'at'])) return null;
  const { source, level, title, text, at } = value;
  if (typeof source !== 'string' || !SOURCES.includes(source)) return null;
  if (typeof level !== 'string' || !LEVELS.includes(level)) return null;
  if (typeof title !== 'string' || title.trim() === '' || title.length > MAX_ALERT_TITLE || !clean(title, false)) return null;
  if (typeof text !== 'string' || text.length > MAX_ALERT_TEXT || !clean(text, true)) return null;
  if (!isTimestamp(at)) return null;
  return { source: source as AlertSource, level: level as AlertLevel, title, text, at };
}

/** A whole `alert` frame, already JSON-parsed. */
export function parseAlertFrame(value: unknown): AlertEvent | null {
  if (!exact(value, ['id', 'type', 'payload']) || value.type !== 'alert' || !isId(value.id)) return null;
  const payload = parseAlertPayload(value.payload);
  return payload ? { id: value.id, type: 'alert', payload } : null;
}

/** The /alerts success data: `{ status: 'alerts', alerts: [...] }`, newest first. */
export function parseAlertsReply(data: unknown): AlertItem[] | null {
  if (!exact(data, ['status', 'alerts']) || data.status !== 'alerts') return null;
  const { alerts } = data;
  if (!Array.isArray(alerts) || alerts.length > MAX_ALERTS) return null;
  const items: AlertItem[] = [];
  for (const item of alerts) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
    const { id, ...rest } = item as Record<string, unknown>;
    if (!isId(id)) return null;
    const payload = parseAlertPayload(rest);
    if (!payload) return null;
    items.push({ id, ...payload });
  }
  return items;
}

/** Whether a new alert of this level should interrupt with a banner. */
export function isUrgent(level: AlertLevel): boolean {
  return level === 'error' || level === 'critical';
}
