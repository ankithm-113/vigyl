/**
 * Alerts for the phone app.
 *
 * The log watcher, the health monitor and PagerDuty escalation used to reach
 * only Telegram chats that sent /monitor on and the Slack notify channel. An
 * owner who uses the app saw none of them. Here each one becomes a small,
 * bounded `alert` frame: redacted, stripped of control bytes, clipped, kept in
 * a ring of the last 50 so a phone that connects later can ask for them with
 * /alerts, and capped per device so a noisy log cannot flood a phone.
 */
import { randomBytes } from 'node:crypto';

import { maskText } from './data-mask';
import { redactSecrets } from './logger';
import type { HealthAlert } from './health';
import type { LogAlert } from './log-watcher';

export type AlertSource = 'log' | 'health' | 'escalation';
export type AlertLevel = 'info' | 'warning' | 'error' | 'critical';

export const ALERT_SOURCES: readonly AlertSource[] = ['log', 'health', 'escalation'];
export const ALERT_LEVELS: readonly AlertLevel[] = ['info', 'warning', 'error', 'critical'];

export const MAX_ALERT_TITLE = 80;
export const MAX_ALERT_TEXT = 500;
/** How many recent alerts /alerts can return. */
export const ALERT_RING_SIZE = 50;
/** Per device, per minute; the rest become one "N more alerts" summary. */
export const MAX_ALERTS_PER_DEVICE_PER_MINUTE = 20;
export const ALERT_WINDOW_MS = 60_000;

export interface AlertPayload {
  source: AlertSource;
  level: AlertLevel;
  /** One line, at most MAX_ALERT_TITLE characters. */
  title: string;
  /** Redacted, at most MAX_ALERT_TEXT characters; may hold newlines. */
  text: string;
  /** ISO 8601. */
  at: string;
}

/** One alert as /alerts lists it. */
export interface AlertRecord extends AlertPayload {
  id: string;
}

/** The server frame. Additive: older apps drop the unknown type. */
export interface AlertEvent {
  id: string;
  type: 'alert';
  payload: AlertPayload;
}

export interface AlertInput {
  source: AlertSource;
  level: AlertLevel;
  title: string;
  text: string;
  at?: number;
}

const NL = 10;
const ELLIPSIS = String.fromCharCode(0x2026);

/**
 * Redact, then drop control bytes. Newlines survive only where asked (the
 * text); a tab becomes a space; everything else under 32, DEL and the C1
 * range go, so an ANSI escape from a log line cannot reach the phone.
 */
export function cleanAlertString(value: string, limit: number, keepNewlines: boolean): string {
  const redacted = maskText(String(redactSecrets(value)));
  let out = '';
  for (const char of redacted) {
    const code = char.codePointAt(0) ?? 0;
    if (code === NL && keepNewlines) {
      out += char;
    } else if (code === 9 || code === NL || code === 13) {
      out += ' ';
    } else if (code < 32 || (code >= 127 && code < 160)) {
      continue;
    } else {
      out += char;
    }
  }
  out = out.trim();
  if (out.length <= limit) return out;
  // Clip on a code point boundary so a surrogate pair is never split.
  const points = [...out];
  let clipped = '';
  for (const point of points) {
    if (clipped.length + point.length > limit - 1) break;
    clipped += point;
  }
  return clipped + ELLIPSIS;
}

let sequence = 0;

export function makeAlert(input: AlertInput, now: number = Date.now()): AlertRecord {
  if (!ALERT_SOURCES.includes(input.source)) throw new Error('unknown alert source');
  if (!ALERT_LEVELS.includes(input.level)) throw new Error('unknown alert level');
  const title = cleanAlertString(input.title, MAX_ALERT_TITLE, false) || 'Alert';
  return {
    id: 'alert-' + (++sequence).toString(36) + '-' + randomBytes(4).toString('hex'),
    source: input.source,
    level: input.level,
    title,
    text: cleanAlertString(input.text, MAX_ALERT_TEXT, true),
    at: new Date(input.at ?? now).toISOString(),
  };
}

export function alertEvent(alert: AlertRecord): AlertEvent {
  const { id, source, level, title, text, at } = alert;
  return { id, type: 'alert', payload: { source, level, title, text, at } };
}

const HEALTH_TITLES: Record<string, string> = { cpu: 'CPU high', memory: 'Memory high', disk: 'Disk almost full' };

export function healthAlertInput(alert: HealthAlert): AlertInput {
  const metric = String(alert.metric);
  if (metric.startsWith('service:')) {
    return { source: 'health', level: 'error', title: 'Service down: ' + metric.slice('service:'.length), text: alert.message };
  }
  return { source: 'health', level: 'warning', title: HEALTH_TITLES[metric] ?? 'Health alert', text: alert.message };
}

export function logAlertInput(alert: LogAlert, level: 'error' | 'warning'): AlertInput {
  return {
    source: 'log',
    level,
    title: (level === 'warning' ? 'Log warnings: ' : 'Log errors: ') + alert.name,
    text: alert.message,
  };
}

export function escalationAlertInput(summary: string): AlertInput {
  return { source: 'escalation', level: 'critical', title: 'Escalated to PagerDuty', text: summary };
}

/** What the WebSocket server needs from the daemon's alerts. */
export interface AlertFeedLike {
  /** Newest first, at most ALERT_RING_SIZE. */
  recent(): AlertRecord[];
  /** Hear each new alert. Returns a function that stops it. */
  on(listener: (alert: AlertRecord) => void): () => void;
}

/** The daemon's ring of recent alerts and its listeners. */
export class AlertFeed implements AlertFeedLike {
  private readonly ring: AlertRecord[] = [];
  private readonly listeners: Array<(alert: AlertRecord) => void> = [];

  constructor(private readonly onListenerError: (err: unknown) => void = () => undefined) {}

  publish(input: AlertInput, now: number = Date.now()): AlertRecord {
    const alert = makeAlert(input, now);
    this.ring.push(alert);
    if (this.ring.length > ALERT_RING_SIZE) this.ring.splice(0, this.ring.length - ALERT_RING_SIZE);
    for (const listener of [...this.listeners]) {
      try {
        listener(alert);
      } catch (err) {
        this.onListenerError(err);
      }
    }
    return alert;
  }

  recent(): AlertRecord[] {
    return this.ring.map((alert) => ({ ...alert })).reverse();
  }

  on(listener: (alert: AlertRecord) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index !== -1) this.listeners.splice(index, 1);
    };
  }
}

const SEVERITY: Record<AlertLevel, number> = { info: 0, warning: 1, error: 2, critical: 3 };

interface DeviceWindow {
  start: number;
  sent: number;
  held: number;
  heldLevel: AlertLevel;
  heldSource: AlertSource;
  timer?: ReturnType<typeof setTimeout>;
  deliver: (event: AlertEvent) => void;
}

export interface DeviceAlertLimiterOptions {
  max?: number;
  windowMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * At most `max` alerts per device per window. What is held back becomes one
 * summary at the end of the window; the alerts themselves stay in the ring.
 */
export class DeviceAlertLimiter {
  private readonly windows = new Map<string, DeviceWindow>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;

  constructor(options: DeviceAlertLimiterOptions = {}) {
    this.max = options.max ?? MAX_ALERTS_PER_DEVICE_PER_MINUTE;
    this.windowMs = options.windowMs ?? ALERT_WINDOW_MS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  /** Deliver now, or hold back. `deliver` sends to that device's open sockets. */
  offer(deviceId: string, alert: AlertRecord, deliver: (event: AlertEvent) => void): 'sent' | 'held' {
    const now = this.now();
    let window = this.windows.get(deviceId);
    if (window && now - window.start >= this.windowMs) {
      this.flush(deviceId);
      window = undefined;
    }
    if (!window) {
      window = { start: now, sent: 0, held: 0, heldLevel: 'info', heldSource: alert.source, deliver };
      this.windows.set(deviceId, window);
    }
    window.deliver = deliver;
    if (window.sent < this.max) {
      window.sent++;
      deliver(alertEvent(alert));
      return 'sent';
    }
    window.held++;
    if (SEVERITY[alert.level] > SEVERITY[window.heldLevel]) window.heldLevel = alert.level;
    window.heldSource = alert.source;
    if (window.timer === undefined) {
      window.timer = this.setTimer(() => this.flush(deviceId), Math.max(0, window.start + this.windowMs - now));
    }
    return 'held';
  }

  /** End this device's window: send the summary if anything was held back. */
  flush(deviceId: string): void {
    const window = this.windows.get(deviceId);
    if (!window) return;
    this.windows.delete(deviceId);
    if (window.timer !== undefined) this.clearTimer(window.timer);
    if (window.held === 0) return;
    const n = window.held;
    const summary = makeAlert({
      source: window.heldSource,
      level: window.heldLevel,
      title: n + ' more alert' + (n === 1 ? '' : 's'),
      text: n + ' more alert' + (n === 1 ? ' was' : 's were') +
        ' held back in the last minute so this phone is not flooded. The Alerts list on the Agents screen shows the latest ' +
        ALERT_RING_SIZE + '.',
    }, this.now());
    try {
      window.deliver(alertEvent(summary));
    } catch {
      // A socket that broke since must not throw out of a timer.
    }
  }

  /** Drop every window without sending (server stopping). */
  reset(): void {
    for (const window of this.windows.values()) {
      if (window.timer !== undefined) this.clearTimer(window.timer);
    }
    this.windows.clear();
  }
}
