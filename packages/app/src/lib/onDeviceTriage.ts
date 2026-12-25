/**
 * Part 3 feature 174: on-device triage. A small, deterministic classifier for
 * alerts: rules plus keyword scoring, on the phone, with no network call and
 * no native module. It labels a severity and drafts a one-line summary, so a
 * glance at the list says what is worth opening even offline.
 *
 * It is a GUESS and is shown as one ("on-device guess"). It never approves,
 * denies, dismisses, snoozes or hides anything: the result has no field that
 * could, and nothing in the app acts on it. The daemon's own level is shown
 * beside it and stays the one that counts.
 *
 * Why no on-device model: every runtime that would run one in this Expo app
 * (llama.rn, react-native-executorch, ONNX Runtime) is a native module with
 * its own build step, and the local-model benchmark (docs/SLM-BENCHMARK.md)
 * found small models about 36% accurate on this kind of text. Rules are
 * predictable and testable; see docs/LOCAL-MODELS.md.
 */
import type { AlertPayload } from './alertsProtocol';

export type TriageSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface TriageGuess {
  /** Always 'on-device guess': the label the screen shows. */
  label: 'on-device guess';
  severity: TriageSeverity;
  /** One line, at most SUMMARY_MAX characters. */
  summary: string;
  /** The rule names that fired, for "why this guess". */
  matched: string[];
  score: number;
}

export const TRIAGE_LABEL = 'on-device guess';
export const SUMMARY_MAX = 90;

interface Rule {
  name: string;
  words: readonly string[];
  weight: number;
  /** What the summary calls it. */
  topic: string;
}

/** Keyword rules; each fires once per alert, the highest-weight topic names the summary. */
export const RULES: readonly Rule[] = [
  { name: 'data-loss', words: ['data loss', 'corrupt', 'dropped table', 'deleted', 'wiped'], weight: 6, topic: 'possible data loss' },
  { name: 'outage', words: ['down', 'unreachable', 'outage', 'connection refused', '503', '502', 'not responding'], weight: 5, topic: 'service down' },
  { name: 'security', words: ['unauthorized', 'brute force', 'failed login', 'intrusion', 'banned', 'suspicious', 'leak'], weight: 5, topic: 'security event' },
  { name: 'crash', words: ['crash', 'panic', 'segfault', 'fatal', 'killed', 'oom', 'out of memory', 'core dumped'], weight: 4, topic: 'process crashed' },
  { name: 'disk', words: ['disk full', 'no space left', 'disk at', 'inode'], weight: 4, topic: 'disk filling up' },
  { name: 'cert', words: ['certificate', 'cert expires', 'tls', 'ssl'], weight: 3, topic: 'certificate problem' },
  { name: 'escalated', words: ['escalated', 'pagerduty', 'gave up'], weight: 3, topic: 'escalated' },
  { name: 'errors', words: ['error', 'exception', 'traceback', 'failed'], weight: 2, topic: 'errors in the logs' },
  { name: 'resource', words: ['memory', 'cpu', 'load', 'latency', 'slow', 'timeout', 'timed out'], weight: 2, topic: 'resource pressure' },
  { name: 'recovered', words: ['recovered', 'resolved', 'back up', 'healthy again', 'ok again'], weight: -4, topic: 'recovered' },
];

const LEVEL_BASE: Readonly<Record<AlertPayload['level'], number>> = { info: 0, warning: 2, error: 4, critical: 7 };
const SOURCE_BASE: Readonly<Record<AlertPayload['source'], number>> = { log: 0, health: 1, escalation: 3 };

/** A percentage of 90 or more in the text ("Memory at 93%") adds weight. */
function highPercent(text: string): boolean {
  let digits = '';
  for (const char of text + ' ') {
    if (char >= '0' && char <= '9') {
      digits += char;
      continue;
    }
    if (char === '%' && digits !== '' && Number(digits) >= 90 && Number(digits) <= 100) return true;
    digits = '';
  }
  return false;
}

function severityOf(score: number): TriageSeverity {
  if (score >= 10) return 'critical';
  if (score >= 6) return 'high';
  if (score >= 3) return 'medium';
  return 'low';
}

/** One printable line: control characters become spaces, runs of spaces collapse. */
function oneLine(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || (code >= 127 && code < 160) ? ' ' : char;
  }
  return out.split(' ').filter(part => part !== '').join(' ');
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 3).trimEnd() + '...';
}

/** The guess for one alert. Pure: same alert, same guess; no I/O of any kind. */
export function triageAlert(alert: Pick<AlertPayload, 'source' | 'level' | 'title' | 'text'>): TriageGuess {
  const haystack = (alert.title + ' ' + alert.text).toLowerCase();
  let score = LEVEL_BASE[alert.level] + SOURCE_BASE[alert.source];
  const matched: string[] = [];
  let topic: Rule | undefined;
  for (const rule of RULES) {
    if (!rule.words.some(word => haystack.includes(word))) continue;
    matched.push(rule.name);
    score += rule.weight;
    if (rule.weight > 0 && (topic === undefined || rule.weight > topic.weight)) topic = rule;
  }
  if (highPercent(haystack)) {
    matched.push('over-90-percent');
    score += 2;
  }
  // A recovery notice is never above medium, whatever words it repeats.
  const recovered = matched.includes('recovered');
  let severity = severityOf(Math.max(0, score));
  if (recovered && (severity === 'high' || severity === 'critical')) severity = 'medium';

  const firstLine = oneLine(alert.text.split(String.fromCharCode(10))[0] ?? '');
  const subject = oneLine(alert.title);
  const what = recovered ? 'recovered' : topic?.topic;
  const summary = clip((what === undefined ? subject : what + ': ' + subject) + (firstLine !== '' && firstLine !== subject ? ' - ' + firstLine : ''), SUMMARY_MAX);
  return { label: TRIAGE_LABEL, severity, summary, matched, score };
}

export const SEVERITY_LABELS: Readonly<Record<TriageSeverity, string>> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  critical: 'CRITICAL',
};
