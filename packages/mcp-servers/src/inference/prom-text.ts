/**
 * A small parser for the Prometheus text exposition format (what vLLM's and
 * Triton's /metrics answer). Only samples are read: `name{labels} value
 * [timestamp]`. Comments, HELP and TYPE lines are skipped; a malformed line is
 * skipped rather than guessed at. Label values may hold escaped quotes,
 * backslashes and newlines, read character by character.
 */

export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export const MAX_SAMPLES = 20_000;

const BACKSLASH = String.fromCharCode(92);
const QUOTE = '"';
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);

function isNameChar(c: string, first: boolean): boolean {
  const code = c.charCodeAt(0);
  const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || c === '_' || c === ':';
  return first ? letter : letter || (code >= 48 && code <= 57);
}

function parseValue(text: string): number | undefined {
  const t = text.trim();
  if (t === 'NaN') return Number.NaN;
  if (t === '+Inf' || t === 'Inf') return Number.POSITIVE_INFINITY;
  if (t === '-Inf') return Number.NEGATIVE_INFINITY;
  if (t === '') return undefined;
  const n = Number(t);
  return Number.isNaN(n) ? undefined : n;
}

/** One line, or undefined when it is not a sample. */
export function parseLine(line: string): Sample | undefined {
  let i = 0;
  while (i < line.length && line[i] === ' ') i += 1;
  if (i >= line.length || line[i] === '#') return undefined;
  const start = i;
  if (!isNameChar(line[i]!, true)) return undefined;
  while (i < line.length && isNameChar(line[i]!, false)) i += 1;
  const name = line.slice(start, i);
  const labels: Record<string, string> = {};
  if (line[i] === '{') {
    i += 1;
    for (;;) {
      while (line[i] === ' ' || line[i] === ',') i += 1;
      if (line[i] === '}') { i += 1; break; }
      const ks = i;
      while (i < line.length && isNameChar(line[i]!, i === ks)) i += 1;
      const key = line.slice(ks, i);
      if (key === '' || line[i] !== '=' || line[i + 1] !== QUOTE) return undefined;
      i += 2;
      let value = '';
      for (;;) {
        if (i >= line.length) return undefined;
        const c = line[i]!;
        if (c === BACKSLASH) {
          const next = line[i + 1];
          value += next === 'n' ? NL : next ?? '';
          i += 2;
          continue;
        }
        if (c === QUOTE) { i += 1; break; }
        value += c;
        i += 1;
      }
      labels[key] = value;
    }
  }
  const rest = line.slice(i).trim().split(' ').filter((p) => p !== '');
  if (rest.length < 1 || rest.length > 2) return undefined;
  const value = parseValue(rest[0]!);
  if (value === undefined) return undefined;
  return { name, labels, value };
}

export function parsePromText(text: string): Sample[] {
  const out: Sample[] = [];
  for (const raw of text.split(NL)) {
    const line = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    const sample = parseLine(line);
    if (sample !== undefined) out.push(sample);
    if (out.length >= MAX_SAMPLES) break;
  }
  return out;
}

/** The sum of every sample named `name` (optionally only those whose labels match). */
export function sum(samples: readonly Sample[], name: string, match: Record<string, string> = {}): number | undefined {
  let total: number | undefined;
  for (const s of samples) {
    if (s.name !== name) continue;
    if (Object.entries(match).some(([k, v]) => s.labels[k] !== v)) continue;
    if (!Number.isFinite(s.value)) continue;
    total = (total ?? 0) + s.value;
  }
  return total;
}

/** The first of several names that is present: metric names change between releases. */
export function first(samples: readonly Sample[], names: readonly string[]): { name: string; value: number } | undefined {
  for (const name of names) {
    const value = sum(samples, name);
    if (value !== undefined) return { name, value };
  }
  return undefined;
}

/** Samples named `name`, grouped by one label. */
export function byLabel(samples: readonly Sample[], name: string, label: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of samples) {
    if (s.name !== name || !Number.isFinite(s.value)) continue;
    const key = (s.labels[label] ?? '').slice(0, 100);
    out[key] = (out[key] ?? 0) + s.value;
    if (Object.keys(out).length >= 50) break;
  }
  return out;
}
