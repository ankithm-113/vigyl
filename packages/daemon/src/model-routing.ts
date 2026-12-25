/**
 * Model routing and fallback (part 3 feature 148).
 *
 * llm.agents.<agent> may be a list, ["provider:model", ...]: the first is the
 * agent's model, the rest are tried in order when a call fails for a reason
 * that is the provider's, not the answer's: a timeout, a connection failure,
 * a rate limit, an API error or a rejected key. Never on 'invalid_output'
 * (the model answered and the answer did not validate: another model must
 * not be asked until one says something that parses), never on 'budget' or
 * 'offline' (those are the operator's rules), and never on a refusal (that
 * is an answer, not an error).
 *
 * llm.routing.sensitive: when the text of a request holds something the data
 * mask would change (an email, a card number, a phone number, an IP, a JWT,
 * an operator rule), "prefer_local" tries the agent's local models first and
 * "local_only" uses only them, refusing when the list has none.
 *
 * llm.routing.ab: a share of an agent's calls goes to a candidate model, its
 * results recorded apart in the usage ledger (variant "ab:<candidate>"). Only
 * for LOW_RISK_FEATURES (read-only text for a person). A request that decides
 * a command, a patch, a tool call, a second opinion, a confidence score or a
 * schedule always goes to the primary: those are the destructive decisions.
 * A failing candidate falls back to the list like any other provider error.
 *
 * llm.routing.cost (part 3 feature 176, off by default): an easy feature
 * (COST_EASY_FEATURES: summaries, explanations, drafts) goes to a cheap or
 * local model first. Its answer is used only when it parsed (validated() in
 * llm.ts, the same check as any model) and, when it carries a numeric
 * `confidence`, that is at least min_confidence. A parse failure, an empty
 * answer, a refusal, a low confidence or a provider error falls back to the
 * agent's own chain; 'budget' and 'offline' do not (the operator's rules).
 * A decision (a command, a patch, a tool call, a confidence score, a second
 * opinion, a schedule) never goes to the cheap model, whatever the config
 * lists. Each decision is counted for the savings estimate (llm-usage.ts).
 */
import type { z } from 'zod/v4';
import { modelChainSpecs, offlineAllowed, resolveLlm, resolveModelSpec, type LlmAgent, type LlmSettings, type VigylConfig } from './config';
import { DataMasker, activeDataMask } from './data-mask';
import { SupervisorError } from './errors';
import { currentObservability } from './agent-observe';
import { createProvider, type LlmProvider, type StructuredRequest, type StructuredResponse } from './llm';
import { COST_EASY_FEATURES, LOW_RISK_FEATURES, type RoutingEntry } from './llm-usage';
import { resolveOpsModel } from './config';
import { logger } from './logger';

/** The SupervisorError kinds that are the provider's fault: worth the next model. */
export const FALLBACK_KINDS: ReadonlySet<string> = new Set(['timeout', 'connection', 'rate_limit', 'api', 'auth']);

export function shouldFallBack(err: unknown): boolean {
  return err instanceof SupervisorError && FALLBACK_KINDS.has(err.kind);
}

/** May this request go to an A/B candidate? Only a low-risk feature, and one the rule lists when it lists any. */
export function abEligible(feature: string, features?: readonly string[]): boolean {
  if (!LOW_RISK_FEATURES.has(feature)) return false;
  return features === undefined || features.includes(feature);
}

export interface RouteEntry {
  provider: LlmProvider;
  /** On this machine: a local provider at a loopback URL. */
  local: boolean;
  label: string;
}

export interface AbRoute {
  provider: LlmProvider;
  percent: number;
  features?: readonly string[] | undefined;
  label: string;
}

/** Part 3 feature 176: may this request go to the cheap model? Only an easy feature, and one the rule lists when it lists any. */
export function costEligible(feature: string, features?: readonly string[]): boolean {
  if (!COST_EASY_FEATURES.has(feature)) return false;
  return features === undefined || features.includes(feature);
}

export interface CostRoute {
  provider: LlmProvider;
  local: boolean;
  label: string;
  features?: readonly string[] | undefined;
  minConfidence: number;
  /** Where each decision is counted; the observability wiring's ledger when not given. */
  record?: (entry: RoutingEntry) => void;
}

/** A numeric top-level `confidence` below the floor (0-1, or 0-100 when above 1). */
export function lowConfidence(parsed: unknown, floor: number): boolean {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const value = (parsed as Record<string, unknown>)['confidence'];
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  const scaled = value > 1 ? value / 100 : value;
  return scaled < floor;
}

export interface RoutedOptions {
  agent: string;
  entries: readonly RouteEntry[];
  sensitive?: 'off' | 'prefer_local' | 'local_only';
  ab?: AbRoute | undefined;
  /** Part 3 feature 176. */
  cost?: CostRoute | undefined;
  /** Injected by tests. */
  random?: () => number;
  /** Does this text hold something the data mask would change? */
  isSensitive?: (text: string) => boolean;
}

let detector: { config: unknown; masker: DataMasker } | undefined;

/** The active data-mask rules, applied for detection even when masking itself is off. */
export function textIsSensitive(text: string): boolean {
  const config = activeDataMask().config;
  if (detector === undefined || detector.config !== config) detector = { config, masker: new DataMasker({ ...config, enabled: true }) };
  return detector.masker.mask(text) !== text;
}

export function routedProvider(options: RoutedOptions): LlmProvider {
  const first = options.entries[0];
  if (first === undefined) throw new SupervisorError('No model is configured for ' + options.agent + '.', 'api');
  const random = options.random ?? Math.random;
  const sensitiveCheck = options.isSensitive ?? textIsSensitive;
  return {
    get name() {
      return first.provider.name;
    },
    get model() {
      return first.provider.model;
    },
    get local() {
      return first.provider.local;
    },
    async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
      let chain: RouteEntry[] = [...options.entries];
      let restricted = false;
      const mode = options.sensitive ?? 'off';
      if (mode !== 'off' && sensitiveCheck(req.system + ' ' + req.user)) {
        const locals = chain.filter((entry) => entry.local);
        if (mode === 'local_only') {
          if (locals.length === 0) {
            throw new SupervisorError(
              'This request holds data the mask flags as sensitive, and llm.routing.sensitive is "local_only", but ' + options.agent +
                ' has no local model in its list (llm.agents.' + options.agent + '), so Vigyl did not ' + req.what + '.',
              'offline',
            );
          }
          chain = locals;
          restricted = true;
        } else {
          chain = [...locals, ...chain.filter((entry) => !entry.local)];
        }
      }
      const ab = options.ab;
      let abPicked = false;
      if (ab !== undefined && !restricted && abEligible(req.schemaName, ab.features) && random() * 100 < ab.percent) {
        chain = [{ provider: ab.provider, local: false, label: ab.label }, ...chain];
        abPicked = true;
      }
      const cost = options.cost;
      // A sensitive request restricted to local models may use the cheap one only when it is local too.
      if (cost !== undefined && !abPicked && (!restricted || cost.local) && costEligible(req.schemaName, cost.features)) {
        const primary = chain[0]!;
        const note = (answered: boolean, tokens: number, reason?: string) => {
          const entry: RoutingEntry = {
            agent: options.agent,
            feature: req.schemaName,
            primary: { provider: primary.provider.name, model: primary.provider.model, local: primary.local },
            cheap: { provider: cost.provider.name, model: cost.provider.model, local: cost.local },
            answered,
            tokens,
            ...(reason === undefined ? {} : { reason }),
          };
          try {
            (cost.record ?? ((e: RoutingEntry) => currentObservability().usage?.recordRouting(e)))(entry);
          } catch (err) {
            logger.debug('Cost-routing record skipped', { reason: err instanceof Error ? err.message : String(err) });
          }
        };
        try {
          const response = await cost.provider.structured(req);
          if (response.parsed !== undefined && !lowConfidence(response.parsed, cost.minConfidence)) {
            note(true, response.totalTokens);
            return response;
          }
          const reason = response.parsed === undefined ? 'no_answer' : 'low_confidence';
          note(false, response.totalTokens, reason);
          logger.info('The cheap model did not settle an easy task; asking the agent model', { agent: options.agent, feature: req.schemaName, reason });
        } catch (err) {
          const kind = err instanceof SupervisorError ? err.kind : 'unknown';
          if (kind !== 'invalid_output' && !shouldFallBack(err)) throw err;
          note(false, 0, kind);
          logger.info('The cheap model failed an easy task; asking the agent model', { agent: options.agent, feature: req.schemaName, reason: kind });
        }
      }
      for (let i = 0; i < chain.length; i += 1) {
        const entry = chain[i]!;
        try {
          return await entry.provider.structured(req);
        } catch (err) {
          if (!shouldFallBack(err) || i + 1 >= chain.length) throw err;
          logger.warn('Model call failed; trying the next model in the list', {
            agent: options.agent,
            failed: entry.label,
            next: chain[i + 1]!.label,
            kind: (err as SupervisorError).kind,
          });
        }
      }
      throw new SupervisorError('No model answered for ' + options.agent + '.', 'api');
    },
  };
}

type RoutingConfig = Pick<VigylConfig, 'provider' | 'openai' | 'anthropic' | 'ollama' | 'lmstudio' | 'gemini' | 'openai_compatible' | 'llm'>;

/** llm.routing.cost as a route, or undefined when it is off or its model is unusable. */
function costRouteFor(config: RoutingConfig, agent: string, budgetAgent: string): CostRoute | undefined {
  const rule = config.llm?.routing?.cost;
  if (rule === undefined || !rule.enabled) return undefined;
  try {
    const settings = rule.cheap !== undefined ? resolveModelSpec(config, rule.cheap) : resolveOpsModel(config);
    if (settings === undefined) return undefined;
    return {
      provider: createProvider(settings, budgetAgent, 'cost'),
      local: offlineAllowed(settings),
      label: rule.cheap ?? 'ops_model:' + settings.model,
      features: rule.features,
      minConfidence: rule.min_confidence,
    };
  } catch (err) {
    logger.warn('The cost-routing model is not usable; cost routing is off for this agent', { agent, reason: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

function entryFor(config: RoutingConfig, settings: LlmSettings, budgetAgent: string, label: string, variant?: string): RouteEntry {
  return { provider: createProvider(settings, budgetAgent, variant), local: offlineAllowed(settings), label };
}

/**
 * The provider an agent uses, with its list, sensitivity rule and A/B rule.
 * With none of those configured it is exactly createProvider(resolveLlm(...)),
 * as before part 3. An unusable fallback entry is skipped with a warning.
 */
export function createAgentProvider(config: RoutingConfig, agent: LlmAgent | 'default', budgetAgent: string = agent): LlmProvider {
  const primarySettings = resolveLlm(config, agent === 'default' ? undefined : agent);
  const specs = agent === 'default' ? [] : modelChainSpecs(config.llm?.agents?.[agent]);
  const routing = config.llm?.routing;
  const abRule = routing?.ab.find((rule) => rule.agent === agent);
  const sensitive = routing?.sensitive ?? 'off';
  const primaryLabel = specs[0] ?? primarySettings.provider + ':' + primarySettings.model;
  const cost = costRouteFor(config, agent, budgetAgent);
  if (specs.length <= 1 && abRule === undefined && sensitive === 'off' && cost === undefined) return createProvider(primarySettings, budgetAgent);

  const entries: RouteEntry[] = [entryFor(config, primarySettings, budgetAgent, primaryLabel)];
  for (const spec of specs.slice(1)) {
    try {
      entries.push(entryFor(config, resolveModelSpec(config, spec), budgetAgent, spec));
    } catch (err) {
      logger.warn('A fallback model is not usable and is skipped', { agent, model: spec, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  let ab: AbRoute | undefined;
  if (abRule !== undefined && abRule.percent > 0) {
    try {
      ab = {
        provider: createProvider(resolveModelSpec(config, abRule.candidate), budgetAgent, 'ab:' + abRule.candidate),
        percent: abRule.percent,
        features: abRule.features,
        label: abRule.candidate,
      };
    } catch (err) {
      logger.warn('The A/B candidate model is not usable; A/B is off for this agent', { agent, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return routedProvider({ agent: budgetAgent, entries, sensitive, ...(ab === undefined ? {} : { ab }), ...(cost === undefined ? {} : { cost }) });
}
