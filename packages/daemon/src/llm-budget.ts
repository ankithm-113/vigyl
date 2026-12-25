/**
 * LLM spend caps (part 2 feature 113).
 *
 * Every model call the daemon makes through createProvider(settings, agent)
 * is counted here: its tokens times a price per million tokens, per agent,
 * per calendar month (UTC), in .vigyl/llm-spend.json. The amounts are
 * ESTIMATES: providers report one token total, input and output are priced
 * alike at a blended rate, and the built-in rates are list prices that go
 * stale. llm.budget.prices overrides them per model.
 *
 * With llm.budget set:
 *   - at warn_at (default 80%) of monthly_usd, one alert for the month;
 *   - at the cap, one alert, and then every later call either goes to the
 *     configured local model (on_cap "local", when it answers) or is
 *     refused with a clear message (on_cap "stop", or no local model).
 * Spend is never allowed to grow silently: the call that crosses the cap
 * runs (its cost is only known afterwards), and nothing after it does.
 * Local models (Ollama, LM Studio) are counted at zero.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { z } from 'zod/v4';
import type { Provider } from './config';
import { SupervisorError } from './errors';
import type { LlmProvider, StructuredRequest, StructuredResponse } from './llm';

export const SPEND_FILENAME = 'llm-spend.json';

export interface LlmBudgetConfig {
  monthly_usd: number;
  warn_at: number;
  on_cap: 'local' | 'stop';
  local?: string | undefined;
  prices?: Record<string, number> | undefined;
}

/**
 * Blended USD per million tokens, by model name prefix (longest match wins).
 * Labelled estimates; check the vendor's price page and set llm.budget.prices.
 */
export const DEFAULT_PRICES_PER_MILLION: ReadonlyArray<readonly [string, number]> = [
  ['gpt-4o-mini', 0.3],
  ['gpt-4o', 5],
  ['gpt-4.1-nano', 0.2],
  ['gpt-4.1-mini', 0.8],
  ['gpt-4.1', 4],
  ['gpt-5-mini', 1],
  ['gpt-5-nano', 0.2],
  ['gpt-5', 5],
  ['o3-mini', 2],
  ['o4-mini', 2],
  ['o3', 5],
  ['claude-3-5-haiku', 1.6],
  ['claude-haiku', 2],
  ['claude-3-5-sonnet', 6],
  ['claude-3-7-sonnet', 6],
  ['claude-sonnet', 6],
  ['claude-opus', 30],
  ['gemini-1.5-flash', 0.2],
  ['gemini-2.0-flash', 0.2],
  ['gemini-2.5-flash', 0.6],
  ['gemini-2.5-pro', 4],
  ['gemini', 1],
];
/** A model with no listed price is counted at this rate: high, so a cap is never undercounted. */
export const UNKNOWN_PRICE_PER_MILLION = 10;
const LOCAL: readonly Provider[] = ['ollama', 'lmstudio'];

export type PriceSource = 'config' | 'estimate' | 'local' | 'unknown';

export function priceFor(provider: Provider, model: string, overrides: Record<string, number> = {}, local = false):
    { usdPerMillion: number; source: PriceSource } {
  const own = overrides[model];
  if (typeof own === 'number' && Number.isFinite(own) && own >= 0) return { usdPerMillion: own, source: 'config' };
  // A local provider, or a call the provider says stayed on this machine (an
  // openai_compatible server on a loopback URL, which has no URL in the ledger).
  if (local || LOCAL.includes(provider)) return { usdPerMillion: 0, source: 'local' };
  const name = model.toLowerCase();
  let best: readonly [string, number] | undefined;
  for (const entry of DEFAULT_PRICES_PER_MILLION) {
    if (name.startsWith(entry[0]) && (best === undefined || entry[0].length > best[0].length)) best = entry;
  }
  return best === undefined ? { usdPerMillion: UNKNOWN_PRICE_PER_MILLION, source: 'unknown' } : { usdPerMillion: best[1], source: 'estimate' };
}

interface AgentSpend {
  usd: number;
  tokens: number;
  calls: number;
  /** Part 3 feature 154: prompt tokens read from and written to the provider's cache. */
  cacheRead?: number;
  cacheWrite?: number;
}

export interface CacheTokens {
  read?: number | undefined;
  write?: number | undefined;
}
interface SpendFile {
  month: string;
  agents: Record<string, AgentSpend>;
  warned?: boolean;
  capped?: boolean;
}

export interface SpendReport {
  month: string;
  totalUsd: number;
  tokens: number;
  agents: Array<{ agent: string } & AgentSpend>;
  capUsd?: number;
  warnAt?: number;
  onCap?: 'local' | 'stop';
  capped: boolean;
}

export interface LedgerOptions {
  /** The workspace's .vigyl. */
  stateDir: string;
  budget?: LlmBudgetConfig | undefined;
  now?: () => Date;
  /** One alert at warn_at and one at the cap, each once a month. */
  alert?: (title: string, text: string) => void;
}

const money = (usd: number) => 'USD ' + usd.toFixed(2);

export class LlmSpendLedger {
  readonly file: string;
  private readonly now: () => Date;

  constructor(private readonly options: LedgerOptions) {
    this.file = path.join(options.stateDir, SPEND_FILENAME);
    this.now = options.now ?? (() => new Date());
  }

  get budget(): LlmBudgetConfig | undefined {
    return this.options.budget;
  }

  /** Count one call. Returns the estimated cost in USD. */
  record(agent: string, provider: Provider, model: string, tokens: number, cache: CacheTokens = {}, local = false): number {
    const state = this.load();
    const price = priceFor(provider, model, this.options.budget?.prices, local);
    const count = Number.isFinite(tokens) && tokens > 0 ? Math.trunc(tokens) : 0;
    const usd = (count / 1_000_000) * price.usdPerMillion;
    const entry = state.agents[agent] ?? { usd: 0, tokens: 0, calls: 0 };
    entry.usd += usd;
    entry.tokens += count;
    entry.calls += 1;
    const read = Number.isFinite(cache.read) && (cache.read ?? 0) > 0 ? Math.trunc(cache.read ?? 0) : 0;
    const write = Number.isFinite(cache.write) && (cache.write ?? 0) > 0 ? Math.trunc(cache.write ?? 0) : 0;
    if (read > 0) entry.cacheRead = (entry.cacheRead ?? 0) + read;
    if (write > 0) entry.cacheWrite = (entry.cacheWrite ?? 0) + write;
    state.agents[agent] = entry;
    const total = sum(state);
    const budget = this.options.budget;
    const alerts: Array<[string, string]> = [];
    if (budget !== undefined) {
      if (state.warned !== true && total >= budget.warn_at * budget.monthly_usd) {
        state.warned = true;
        alerts.push(['LLM spend warning', 'Estimated model spend this month is ' + money(total) + ' of the ' + money(budget.monthly_usd) +
          ' budget (' + Math.round((total / budget.monthly_usd) * 100) + '%). See vigyl llm spend.']);
      }
      if (state.capped !== true && total >= budget.monthly_usd) {
        state.capped = true;
        alerts.push(['LLM budget reached', 'Estimated model spend this month reached ' + money(total) + ' of ' + money(budget.monthly_usd) + '. ' +
          (budget.on_cap === 'local' ? 'Model calls now go to the local model, or are refused if it does not answer.' : 'Model calls are refused until next month.')]);
      }
    }
    this.save(state);
    for (const [title, text] of alerts) {
      try {
        this.options.alert?.(title, text);
      } catch {
        // An alert channel failing must not fail the model call it follows.
      }
    }
    return usd;
  }

  /** True once this month's estimate has reached the cap. */
  capped(): boolean {
    const budget = this.options.budget;
    return budget !== undefined && sum(this.load()) >= budget.monthly_usd;
  }

  report(): SpendReport {
    const state = this.load();
    const budget = this.options.budget;
    const agents = Object.entries(state.agents).map(([agent, spend]) => ({ agent, ...spend })).sort((a, b) => b.usd - a.usd);
    return {
      month: state.month,
      totalUsd: sum(state),
      tokens: agents.reduce((total, entry) => total + entry.tokens, 0),
      agents,
      ...(budget === undefined ? {} : { capUsd: budget.monthly_usd, warnAt: budget.warn_at, onCap: budget.on_cap }),
      capped: this.capped(),
    };
  }

  private month(): string {
    return this.now().toISOString().slice(0, 7);
  }

  private load(): SpendFile {
    const month = this.month();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<SpendFile>;
      if (parsed.month !== month || typeof parsed.agents !== 'object' || parsed.agents === null) return { month, agents: {} };
      const agents: Record<string, AgentSpend> = {};
      for (const [agent, value] of Object.entries(parsed.agents)) {
        const spend = value as Partial<AgentSpend>;
        if (typeof spend.usd === 'number' && spend.usd >= 0 && typeof spend.tokens === 'number' && typeof spend.calls === 'number') {
          agents[agent] = {
            usd: spend.usd,
            tokens: spend.tokens,
            calls: spend.calls,
            ...(typeof spend.cacheRead === 'number' && spend.cacheRead > 0 ? { cacheRead: spend.cacheRead } : {}),
            ...(typeof spend.cacheWrite === 'number' && spend.cacheWrite > 0 ? { cacheWrite: spend.cacheWrite } : {}),
          };
        }
      }
      return { month, agents, ...(parsed.warned === true ? { warned: true } : {}), ...(parsed.capped === true ? { capped: true } : {}) };
    } catch {
      // A missing or unreadable file starts the month at zero. With a budget
      // set, an unreadable file could hide spend, so it is kept aside, not lost.
      if (fs.existsSync(this.file) && this.options.budget !== undefined) {
        try {
          fs.renameSync(this.file, this.file + '.unreadable');
        } catch {
          // Nothing more to do: the next save writes a fresh file.
        }
      }
      return { month, agents: {} };
    }
  }

  private save(state: SpendFile): void {
    fs.mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }
}

function sum(state: SpendFile): number {
  return Object.values(state.agents).reduce((total, entry) => total + entry.usd, 0);
}

export interface BudgetWiring {
  ledger: LlmSpendLedger;
  /** The local model for on_cap "local"; undefined when none is configured. */
  fallback?: (() => LlmProvider) | undefined;
  /** Does the local model answer? Checked before switching to it. */
  reachable?: (() => Promise<boolean>) | undefined;
}

let wiring: BudgetWiring | undefined;

/** Set once by the daemon at start-up (like configureDataMask); undefined turns counting off. */
export function configureLlmBudget(next: BudgetWiring | undefined): void {
  wiring = next;
}

export function currentLlmBudget(): BudgetWiring | undefined {
  return wiring;
}

function refusal(ledger: LlmSpendLedger, what: string, why: string): SupervisorError {
  const budget = ledger.budget!;
  return new SupervisorError(
    'The monthly LLM budget (llm.budget.monthly_usd, ' + money(budget.monthly_usd) + ', estimated) is used up' + why +
      ', so Vigyl did not ' + what + '. Raise the budget in vigyl.config.json or wait for next month. See vigyl llm spend.',
    'budget',
  );
}

/**
 * Wrap a provider so its calls are counted and capped. The wiring is read on
 * every call, so a provider built before configureLlmBudget still obeys it.
 */
export function budgetedProvider(inner: LlmProvider, agent: string): LlmProvider {
  let fallback: LlmProvider | undefined;
  return {
    get name() {
      return inner.name;
    },
    get model() {
      return inner.model;
    },
    get local() {
      return inner.local;
    },
    async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
      const current = wiring;
      if (current === undefined) return inner.structured(req);
      const { ledger } = current;
      if (ledger.capped()) {
        if (ledger.budget?.on_cap !== 'local' || current.fallback === undefined) {
          throw refusal(ledger, req.what, ledger.budget?.on_cap === 'local' ? ' and no local model is configured (llm.budget.local)' : '');
        }
        const reachable = current.reachable === undefined ? true : await current.reachable().catch(() => false);
        if (!reachable) throw refusal(ledger, req.what, ' and the local model (llm.budget.local) did not answer');
        fallback ??= current.fallback();
        const result = await fallback.structured(req);
        ledger.record(agent, fallback.name, fallback.model, result.totalTokens, { read: result.cacheReadTokens, write: result.cacheWriteTokens }, fallback.local === true);
        return result;
      }
      const result = await inner.structured(req);
      ledger.record(agent, inner.name, inner.model, result.totalTokens, { read: result.cacheReadTokens, write: result.cacheWriteTokens }, inner.local === true);
      return result;
    },
  };
}

/** A quick "does it answer" for a local model server: any HTTP reply within 1.5 s. */
export function localReachable(baseUrl: string, request: typeof fetch = fetch): () => Promise<boolean> {
  let cached: { at: number; ok: boolean } | undefined;
  return async () => {
    const now = Date.now();
    if (cached !== undefined && now - cached.at < 60_000) return cached.ok;
    let ok = false;
    try {
      const reply = await request(baseUrl, { signal: AbortSignal.timeout(1500), redirect: 'error' });
      await reply.body?.cancel();
      ok = true;
    } catch {
      ok = false;
    }
    cached = { at: now, ok };
    return ok;
  };
}

/** For `vigyl llm spend`. */
export function formatSpend(report: SpendReport): string {
  const NL = String.fromCharCode(10);
  const lines = ['LLM spend for ' + report.month + ' (estimates: tokens x a price per million tokens):',
    '  Total: ' + money(report.totalUsd) + (report.capUsd === undefined ? '' : ' of ' + money(report.capUsd) +
      ' (' + Math.round((report.totalUsd / report.capUsd) * 100) + '%)') + ', ' + report.tokens + ' tokens'];
  for (const entry of report.agents) {
    const cached = (entry.cacheRead ?? 0) > 0 || (entry.cacheWrite ?? 0) > 0
      ? ' (prompt cache: ' + (entry.cacheRead ?? 0) + ' read, ' + (entry.cacheWrite ?? 0) + ' written)'
      : '';
    lines.push('  ' + entry.agent + ': ' + money(entry.usd) + ', ' + entry.tokens + ' tokens, ' + entry.calls + ' calls' + cached);
  }
  if (report.capUsd === undefined) {
    lines.push('No budget set. Add llm.budget { monthly_usd, warn_at, on_cap } to vigyl.config.json to cap it.');
  } else {
    lines.push('At the cap: ' + (report.onCap === 'local' ? 'switch to the local model (llm.budget.local)' : 'refuse model calls') +
      '. Warning at ' + Math.round((report.warnAt ?? 0.8) * 100) + '%.' + (report.capped ? ' The cap is reached for this month.' : ''));
  }
  return lines.join(NL);
}
