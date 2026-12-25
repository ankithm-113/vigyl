/**
 * Per-agent, per-feature model cost and latency (part 3 feature 145).
 *
 * llm-budget.ts counts spend per agent for the cap. This counts each call by
 * agent AND feature (the request's schema name: parsed_command,
 * patch_proposal, confidence, second_opinion, investigation_hypotheses,
 * log_query, ...), with tokens, an estimated cost, errors and latency
 * samples for p50/p95, in <workspace>/.vigyl/llm-usage.json, per calendar
 * month (UTC). A/B calls (model-routing.ts) are kept apart by their variant.
 *
 * The cost is an ESTIMATE, priced like llm-budget.ts (blended USD per million
 * tokens; llm.budget.prices overrides). The suggestion names a cheaper model
 * only for a low-risk feature that runs often, and only a model already
 * configured here; it changes nothing by itself.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Provider } from './config';
import { priceFor } from './llm-budget';

export const USAGE_FILENAME = 'llm-usage.json';
/** Latency samples kept per row: the newest. */
export const MAX_LATENCY_SAMPLES = 200;
/** A feature needs this many calls in the month before a cheaper model is suggested. */
export const SUGGEST_MIN_CALLS = 20;

/**
 * Features whose answer is read-only text for a person: an explanation, a
 * summary, a draft. Nothing in them decides a command, a patch, a tool call,
 * an approval or a schedule. Model A/B tests and cheaper-model suggestions
 * are limited to these.
 */
export const LOW_RISK_FEATURES: ReadonlySet<string> = new Set([
  'command_explanation',
  'handover_summary',
  'postmortem_draft',
  'investigation_hypotheses',
  'log_analysis',
  'release_notes_polish',
  'status_update',
]);

export interface UsageEntry {
  agent: string;
  feature: string;
  provider: Provider;
  model: string;
  variant?: string | undefined;
  tokens: number;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  durationMs: number;
  /** The SupervisorError kind, when the call failed. */
  error?: string | undefined;
}

interface UsageCell {
  agent: string;
  feature: string;
  provider: Provider;
  model: string;
  variant?: string;
  calls: number;
  errors: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
  latencies: number[];
}

interface UsageFile {
  month: string;
  cells: Record<string, UsageCell>;
}

export interface UsageRow {
  agent: string;
  feature: string;
  model: string;
  provider: Provider;
  variant?: string;
  calls: number;
  errors: number;
  tokens: number;
  usd: number;
  p50Ms: number;
  p95Ms: number;
}

export interface UsageGroup {
  name: string;
  calls: number;
  tokens: number;
  usd: number;
  p50Ms: number;
  p95Ms: number;
}

export interface UsageReport {
  month: string;
  totalUsd: number;
  tokens: number;
  calls: number;
  rows: UsageRow[];
  byAgent: UsageGroup[];
  byFeature: UsageGroup[];
  mostCostly?: UsageRow;
  suggestions: string[];
}

/** Nearest-rank percentile of the samples; 0 for none. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? 0;
}

function keyOf(entry: Pick<UsageEntry, 'agent' | 'feature' | 'provider' | 'model' | 'variant'>): string {
  return [entry.agent, entry.feature, entry.provider + ':' + entry.model, entry.variant ?? ''].join('|');
}

export interface UsageLedgerOptions {
  stateDir: string;
  prices?: Record<string, number> | undefined;
  now?: () => Date;
}

export class LlmUsageLedger {
  readonly file: string;
  private readonly now: () => Date;

  constructor(private readonly options: UsageLedgerOptions) {
    this.file = path.join(options.stateDir, USAGE_FILENAME);
    this.now = options.now ?? (() => new Date());
  }

  record(entry: UsageEntry): void {
    const state = this.load();
    const key = keyOf(entry);
    const cell: UsageCell = state.cells[key] ?? {
      agent: entry.agent,
      feature: entry.feature,
      provider: entry.provider,
      model: entry.model,
      ...(entry.variant === undefined ? {} : { variant: entry.variant }),
      calls: 0,
      errors: 0,
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      usd: 0,
      latencies: [],
    };
    const tokens = Number.isFinite(entry.tokens) && entry.tokens > 0 ? Math.trunc(entry.tokens) : 0;
    cell.calls += 1;
    if (entry.error !== undefined) cell.errors += 1;
    cell.tokens += tokens;
    cell.inputTokens += entry.inputTokens ?? 0;
    cell.outputTokens += entry.outputTokens ?? 0;
    cell.usd += (tokens / 1_000_000) * priceFor(entry.provider, entry.model, this.options.prices).usdPerMillion;
    cell.latencies.push(Math.max(0, Math.round(entry.durationMs)));
    if (cell.latencies.length > MAX_LATENCY_SAMPLES) cell.latencies.splice(0, cell.latencies.length - MAX_LATENCY_SAMPLES);
    state.cells[key] = cell;
    this.save(state);
  }

  /** @param configured every model this config can use, for suggestions. */
  report(configured: ReadonlyArray<{ provider: Provider; model: string }> = []): UsageReport {
    return buildUsageReport(this.load(), configured, this.options.prices);
  }

  private month(): string {
    return this.now().toISOString().slice(0, 7);
  }

  private load(): UsageFile {
    const month = this.month();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<UsageFile>;
      if (parsed.month !== month || parsed.cells === null || typeof parsed.cells !== 'object') return { month, cells: {} };
      const cells: Record<string, UsageCell> = {};
      for (const [key, value] of Object.entries(parsed.cells)) {
        const cell = value as Partial<UsageCell>;
        if (typeof cell.calls === 'number' && typeof cell.usd === 'number' && Array.isArray(cell.latencies) && typeof cell.agent === 'string') {
          cells[key] = cell as UsageCell;
        }
      }
      return { month, cells };
    } catch {
      return { month, cells: {} };
    }
  }

  private save(state: UsageFile): void {
    fs.mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }
}

function group(cells: readonly UsageCell[], name: (cell: UsageCell) => string): UsageGroup[] {
  const groups = new Map<string, { calls: number; tokens: number; usd: number; latencies: number[] }>();
  for (const cell of cells) {
    const key = name(cell);
    const entry = groups.get(key) ?? { calls: 0, tokens: 0, usd: 0, latencies: [] };
    entry.calls += cell.calls;
    entry.tokens += cell.tokens;
    entry.usd += cell.usd;
    entry.latencies.push(...cell.latencies);
    groups.set(key, entry);
  }
  return [...groups.entries()]
    .map(([key, entry]) => ({ name: key, calls: entry.calls, tokens: entry.tokens, usd: entry.usd, p50Ms: percentile(entry.latencies, 50), p95Ms: percentile(entry.latencies, 95) }))
    .sort((a, b) => b.usd - a.usd || b.calls - a.calls);
}

function buildUsageReport(state: UsageFile, configured: ReadonlyArray<{ provider: Provider; model: string }>, prices?: Record<string, number>): UsageReport {
  const cells = Object.values(state.cells);
  const rows: UsageRow[] = cells
    .map((cell) => ({
      agent: cell.agent,
      feature: cell.feature,
      model: cell.model,
      provider: cell.provider,
      ...(cell.variant === undefined ? {} : { variant: cell.variant }),
      calls: cell.calls,
      errors: cell.errors,
      tokens: cell.tokens,
      usd: cell.usd,
      p50Ms: percentile(cell.latencies, 50),
      p95Ms: percentile(cell.latencies, 95),
    }))
    .sort((a, b) => b.usd - a.usd || b.calls - a.calls);
  const mostCostly = rows.find((row) => row.usd > 0);
  return {
    month: state.month,
    totalUsd: rows.reduce((sum, row) => sum + row.usd, 0),
    tokens: rows.reduce((sum, row) => sum + row.tokens, 0),
    calls: rows.reduce((sum, row) => sum + row.calls, 0),
    rows,
    byAgent: group(cells, (cell) => cell.agent),
    byFeature: group(cells, (cell) => cell.feature),
    ...(mostCostly === undefined ? {} : { mostCostly }),
    suggestions: suggestCheaper(rows, configured, prices),
  };
}

/**
 * For each low-risk feature with SUGGEST_MIN_CALLS or more calls this month,
 * the cheapest configured model whose estimated price is at most half the
 * one it uses now. One suggestion per agent and feature.
 */
export function suggestCheaper(
  rows: readonly UsageRow[],
  configured: ReadonlyArray<{ provider: Provider; model: string }>,
  prices?: Record<string, number>,
): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (row.variant !== undefined || !LOW_RISK_FEATURES.has(row.feature) || row.calls < SUGGEST_MIN_CALLS) continue;
    const current = priceFor(row.provider, row.model, prices).usdPerMillion;
    let best: { provider: Provider; model: string; price: number } | undefined;
    for (const option of configured) {
      if (option.provider === row.provider && option.model === row.model) continue;
      const price = priceFor(option.provider, option.model, prices).usdPerMillion;
      if (price <= current / 2 && (best === undefined || price < best.price)) best = { ...option, price };
    }
    if (best === undefined) continue;
    out.push(
      row.feature + ' (' + row.agent + ', ' + row.calls + ' calls, est. USD ' + row.usd.toFixed(2) + ') uses ' + row.provider + ':' + row.model +
        ' at about USD ' + current + '/M tokens; ' + best.provider + ':' + best.model + ' is configured at about USD ' + best.price +
        '/M. It is a read-only text task: try it with llm.routing.ab before switching, and run vigyl scenarios compare.',
    );
  }
  return out;
}

const money = (usd: number) => 'USD ' + usd.toFixed(usd < 0.01 && usd > 0 ? 4 : 2);

/** For `vigyl llm usage`. */
export function formatUsage(report: UsageReport): string {
  const NL = String.fromCharCode(10);
  const lines = ['Model usage for ' + report.month + ' (cost is an estimate: tokens x a price per million tokens):',
    '  Total: ' + money(report.totalUsd) + ', ' + report.tokens + ' tokens, ' + report.calls + ' calls'];
  if (report.rows.length === 0) {
    lines.push('  No model calls recorded this month.');
    return lines.join(NL);
  }
  lines.push('', 'By agent:');
  for (const g of report.byAgent) lines.push('  ' + g.name + ': ' + money(g.usd) + ', ' + g.calls + ' calls, ' + g.tokens + ' tokens, p50 ' + g.p50Ms + ' ms, p95 ' + g.p95Ms + ' ms');
  lines.push('', 'By feature:');
  for (const g of report.byFeature) lines.push('  ' + g.name + ': ' + money(g.usd) + ', ' + g.calls + ' calls, ' + g.tokens + ' tokens, p50 ' + g.p50Ms + ' ms, p95 ' + g.p95Ms + ' ms');
  lines.push('', 'By agent, feature and model:');
  for (const row of report.rows) {
    lines.push('  ' + row.agent + ' / ' + row.feature + ' / ' + row.provider + ':' + row.model + (row.variant === undefined ? '' : ' [' + row.variant + ']') + ': ' +
      money(row.usd) + ', ' + row.calls + ' calls' + (row.errors > 0 ? ' (' + row.errors + ' failed)' : '') + ', p50 ' + row.p50Ms + ' ms, p95 ' + row.p95Ms + ' ms');
  }
  if (report.mostCostly !== undefined) {
    const top = report.mostCostly;
    lines.push('', 'Most costly: ' + top.feature + ' by ' + top.agent + ' on ' + top.provider + ':' + top.model + ', ' + money(top.usd) + ' over ' + top.calls + ' calls.');
  }
  if (report.suggestions.length > 0) {
    lines.push('', 'Suggestions:');
    for (const suggestion of report.suggestions) lines.push('  - ' + suggestion);
  }
  return lines.join(NL);
}
