/**
 * Data residency and the approved-model list (part 3 features 192 and 193).
 *
 * Both are enforced, never warned. A model call or a tool call that the
 * policy does not allow throws GovernanceRefusal before anything is sent,
 * and the refusal is written to the audit log (governance_decision).
 *
 * Where it is enforced, once each:
 *   - governedProvider(): llm.ts createProvider wraps every provider it builds
 *     with it, so every agent, the cost router's cheap model, the A/B
 *     candidate, the budget's local fallback, the ops model, knowledge,
 *     panels and image diagnosis are all covered without asking. Outside the
 *     data mask, so a request is classified on the text as the caller wrote it.
 *   - enforceToolResidency(): McpHub.callTool, for every MCP server and plugin.
 *
 * Residency: a model endpoint's region comes only from the configured map
 * (governance.residency.endpoints, host to region) or, for 127.0.0.1,
 * localhost and [::1], "local". A tool server's region is
 * governance.residency.tool_regions[name], else the region its mcp_servers
 * entry declares, else its URL's host in the endpoint map. Anything else is an
 * unknown region, and an unknown region is refused when residency is on.
 *
 * Data classes (public < internal < confidential < secret): a request is the
 * most sensitive of default_class, an explicit label (StructuredRequest
 * dataClass or withDataScope), the catalog tier of the service it is about,
 * mask_hit_class when the data mask would change its text, and
 * secret_hit_class when it carries a token-shaped string. A label can raise
 * the class, never lower what was detected.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import type { z } from 'zod/v4';
import { audit } from './audit-log';
import { loadCatalog } from './catalog';
import { DataMasker, activeDataMask } from './data-mask';
import { SupervisorError } from './errors';
import {
  DEFAULT_GOVERNANCE,
  isDataClass,
  maxClass,
  type DataClass,
  type GovernanceConfig,
  type ModelsConfig,
  type ResidencyConfig,
} from './governance-config';
import type { LlmProvider, StructuredRequest, StructuredResponse } from './llm';
import { isLoopbackHost } from './llm-endpoints';
import { logger, scrubString } from './logger';

export const LOCAL_REGION = 'local';

interface GovernanceState {
  config: GovernanceConfig;
  /** The workspace's .vigyl: refusals are audited there. */
  stateDir?: string;
  workspaceRoot?: string;
}

let state: GovernanceState = { config: DEFAULT_GOVERNANCE };

/** Set by loadConfig and by the daemon; undefined config means the defaults (both off). */
export function configureGovernance(config: GovernanceConfig | undefined, where: { workspaceRoot?: string; stateDir?: string } = {}): void {
  state = {
    config: config ?? DEFAULT_GOVERNANCE,
    ...(where.workspaceRoot === undefined ? {} : { workspaceRoot: where.workspaceRoot }),
    ...(where.stateDir !== undefined ? { stateDir: where.stateDir } : where.workspaceRoot === undefined ? {} : { stateDir: path.join(where.workspaceRoot, '.vigyl') }),
  };
}

export function activeGovernance(): GovernanceConfig {
  return state.config;
}

// ---------------------------------------------------------------------------
// Scope: an explicit label or the service a request is about
// ---------------------------------------------------------------------------

export interface DataScope {
  label?: DataClass;
  /** A catalog service name; its tier sets the class. */
  service?: string;
}

const scopes = new AsyncLocalStorage<DataScope>();

/** Run work with a data label or service; nested scopes keep the more sensitive label. */
export function withDataScope<T>(scope: DataScope, work: () => T): T {
  const outer = scopes.getStore();
  const label = outer?.label === undefined ? scope.label : scope.label === undefined ? outer.label : maxClass(outer.label, scope.label);
  const service = scope.service ?? outer?.service;
  return scopes.run({ ...(label === undefined ? {} : { label }), ...(service === undefined ? {} : { service }) }, work);
}

export function currentDataScope(): DataScope | undefined {
  return scopes.getStore();
}

// ---------------------------------------------------------------------------
// Regions
// ---------------------------------------------------------------------------

export function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === '' ? undefined : host;
  } catch {
    return undefined;
  }
}

/** The configured region of a host, "local" for this machine, or undefined. */
export function regionForHost(host: string | undefined, residency: ResidencyConfig): string | undefined {
  if (host === undefined) return undefined;
  if (isLoopbackHost(host)) return LOCAL_REGION;
  const exact = residency.endpoints[host];
  if (exact !== undefined) return exact;
  let best: { length: number; region: string } | undefined;
  for (const [pattern, region] of Object.entries(residency.endpoints)) {
    if (!pattern.startsWith('*.')) continue;
    const suffix = pattern.slice(1);
    if (host.endsWith(suffix) && host.length > suffix.length && (best === undefined || suffix.length > best.length)) best = { length: suffix.length, region };
  }
  return best?.region;
}

export function regionAllowed(region: string, allowed: readonly string[], residency: ResidencyConfig): boolean {
  if (region === LOCAL_REGION && residency.allow_local) return true;
  return allowed.includes(region);
}

// ---------------------------------------------------------------------------
// Data classes
// ---------------------------------------------------------------------------

export interface Classification {
  dataClass: DataClass;
  /** Why: default, label, service:<name> (tier n), mask_hit, secret_hit. */
  reasons: string[];
}

function serviceClass(service: string, models: ModelsConfig): { dataClass: DataClass; reason: string } {
  const tiers = models.tier_classes;
  const root = state.workspaceRoot;
  const loaded = root === undefined ? undefined : loadCatalog(root);
  const found = loaded !== undefined && loaded.ok ? loaded.catalog.services.get(service) : undefined;
  // Fail closed: a service the catalog does not list is treated as tier 1.
  const tier = found?.tier ?? 1;
  const key = String(tier) as '1' | '2' | '3' | '4';
  return { dataClass: tiers[key], reason: 'service:' + service + ' (tier ' + tier + (found === undefined ? ', not in the catalog' : '') + ')' };
}

/** The class of a request: the most sensitive of every signal. Pure apart from reading the catalog. */
export function classifyRequest(req: { system: string; user: string; dataClass?: DataClass | undefined }, models: ModelsConfig, scope: DataScope | undefined = currentDataScope()): Classification {
  let dataClass: DataClass = models.default_class;
  const reasons: string[] = ['default:' + models.default_class];
  const raise = (next: DataClass, reason: string): void => {
    dataClass = maxClass(dataClass, next);
    reasons.push(reason);
  };
  if (isDataClass(req.dataClass)) raise(req.dataClass, 'label:' + req.dataClass);
  if (scope?.label !== undefined) raise(scope.label, 'label:' + scope.label);
  if (scope?.service !== undefined) {
    const service = serviceClass(scope.service, models);
    raise(service.dataClass, service.reason);
  }
  const text = req.system + String.fromCharCode(10) + req.user;
  if (scrubString(text) !== text) raise(models.secret_hit_class, 'secret_hit');
  // The mask's own rules, switched on for detection even when masking is off.
  const detector = new DataMasker({ ...activeDataMask().config, enabled: true });
  if (detector.mask(text) !== text) raise(models.mask_hit_class, 'mask_hit');
  return { dataClass, reasons };
}

/** Does a rule's "provider:model" pattern match? */
export function ruleMatches(pattern: string, provider: string, model: string): boolean {
  const colon = pattern.indexOf(':');
  if (colon < 0) return false;
  const p = pattern.slice(0, colon);
  const m = pattern.slice(colon + 1);
  if (p !== '*' && p !== provider) return false;
  if (m === '*' || m === model) return true;
  return m.endsWith('*') && model.startsWith(m.slice(0, -1));
}

/** The rules that let this model see this class. Empty means refused. */
export function allowingRules(models: ModelsConfig, provider: string, model: string, dataClass: DataClass): string[] {
  return models.allow.filter((rule) => ruleMatches(rule.model, provider, model) && rule.classes.includes(dataClass)).map((rule) => rule.model);
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export interface GovernanceDecision {
  allowed: boolean;
  /** Which part refused. */
  rule?: 'residency' | 'models';
  reason: string;
  dataClass?: DataClass;
  region?: string;
  host?: string;
}

export interface ModelCallInfo {
  provider: string;
  model: string;
  /** The URL the provider sends to. */
  endpoint: string;
}

export function decideModelCall(info: ModelCallInfo, req: { system: string; user: string; dataClass?: DataClass | undefined }, config: GovernanceConfig = state.config): GovernanceDecision {
  const residency = config.residency;
  const host = hostOf(info.endpoint);
  let region: string | undefined;
  if (residency.enabled) {
    region = regionForHost(host, residency);
    if (region === undefined) {
      return { allowed: false, rule: 'residency', reason: 'the region of ' + (host ?? 'this endpoint') + ' is unknown (governance.residency.endpoints)', ...(host === undefined ? {} : { host }) };
    }
    if (!regionAllowed(region, residency.allowed_regions, residency)) {
      return { allowed: false, rule: 'residency', reason: (host ?? 'the endpoint') + ' processes in ' + region + ', which is not an allowed region', region, ...(host === undefined ? {} : { host }) };
    }
  }
  const models = config.models;
  if (models.enabled) {
    const classified = classifyRequest(req, models);
    if (allowingRules(models, info.provider, info.model, classified.dataClass).length === 0) {
      return {
        allowed: false,
        rule: 'models',
        reason: info.provider + ':' + info.model + ' is not approved for ' + classified.dataClass + ' data (' + classified.reasons.join(', ') + ')',
        dataClass: classified.dataClass,
        ...(region === undefined ? {} : { region }),
        ...(host === undefined ? {} : { host }),
      };
    }
    return { allowed: true, reason: 'approved', dataClass: classified.dataClass, ...(region === undefined ? {} : { region }), ...(host === undefined ? {} : { host }) };
  }
  return { allowed: true, reason: 'approved', ...(region === undefined ? {} : { region }), ...(host === undefined ? {} : { host }) };
}

export interface ToolServerInfo {
  name: string;
  url?: string | undefined;
  /** The region an mcp_servers entry (or a plugin) declares. */
  region?: string | undefined;
}

export function decideToolCall(server: ToolServerInfo, config: GovernanceConfig = state.config): GovernanceDecision {
  const residency = config.residency;
  if (!residency.enabled) return { allowed: true, reason: 'residency is off' };
  const host = server.url === undefined ? undefined : hostOf(server.url);
  const region = residency.tool_regions[server.name] ?? server.region ?? (host === undefined ? undefined : regionForHost(host, residency));
  if (region === undefined) {
    return { allowed: false, rule: 'residency', reason: 'tool server ' + server.name + ' declares no region and none is configured (governance.residency.tool_regions)', ...(host === undefined ? {} : { host }) };
  }
  const allowed = residency.tool_allowed_regions ?? residency.allowed_regions;
  if (!regionAllowed(region, allowed, residency)) {
    return { allowed: false, rule: 'residency', reason: 'tool server ' + server.name + ' is in ' + region + ', which is not an allowed region', region, ...(host === undefined ? {} : { host }) };
  }
  return { allowed: true, reason: 'approved', region, ...(host === undefined ? {} : { host }) };
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/** Thrown before any data leaves. Not a kind the model router falls back on. */
export class GovernanceRefusal extends SupervisorError {
  constructor(message: string, readonly decision: GovernanceDecision) {
    super(message, 'governance');
    this.name = 'GovernanceRefusal';
  }
}

function recordRefusal(kind: 'model' | 'tool', target: string, decision: GovernanceDecision, extra: Record<string, unknown>): void {
  const stateDir = state.stateDir;
  logger.warn('Governance refused a call', { kind, target, rule: decision.rule, reason: decision.reason });
  if (stateDir === undefined) return;
  audit(stateDir, {
    type: 'governance_decision',
    actor: 'system',
    target,
    outcome: 'denied',
    detail: {
      kind,
      rule: decision.rule,
      reason: decision.reason,
      ...(decision.dataClass === undefined ? {} : { dataClass: decision.dataClass }),
      ...(decision.region === undefined ? {} : { region: decision.region }),
      ...(decision.host === undefined ? {} : { host: decision.host }),
      ...extra,
    },
  });
}

/** McpHub.callTool: throws GovernanceRefusal (audited) when residency refuses the server. */
export function enforceToolResidency(tool: string, server: ToolServerInfo): void {
  const decision = decideToolCall(server);
  if (decision.allowed) return;
  recordRefusal('tool', tool, decision, { server: server.name });
  throw new GovernanceRefusal('Data residency (governance.residency) refused ' + tool + ': ' + decision.reason + '. Nothing was sent (docs/DATA-RESIDENCY.md).', decision);
}

/** Inner providers that went through governedProvider, for the coverage test. */
const governed = new WeakSet<object>();

export function isGoverned(provider: object): boolean {
  return governed.has(provider);
}

/**
 * The provider with residency and the approved-model list checked before
 * every request. Made with Object.create, like maskingProvider, so
 * instanceof, name and model answer as the provider itself does.
 */
export function governedProvider<P extends LlmProvider>(provider: P, endpoint: string, raw: object = provider): P {
  governed.add(raw);
  const wrapped = Object.create(provider) as P;
  Object.defineProperty(wrapped, 'structured', {
    value: <S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> => {
      const config = state.config;
      if (!config.residency.enabled && !config.models.enabled) return provider.structured(req);
      let decision: GovernanceDecision;
      try {
        decision = decideModelCall({ provider: provider.name, model: provider.model, endpoint }, req, config);
      } catch (err) {
        // Fail closed: a policy that cannot be evaluated sends nothing.
        decision = { allowed: false, rule: 'models', reason: 'the policy could not be evaluated: ' + (err instanceof Error ? err.message : String(err)) };
      }
      if (!decision.allowed) {
        const label = decision.rule === 'residency' ? 'Data residency (governance.residency)' : 'The approved-model list (governance.models)';
        const doc = decision.rule === 'residency' ? 'docs/DATA-RESIDENCY.md' : 'docs/APPROVED-MODELS.md';
        recordRefusal('model', provider.name + ':' + provider.model, decision, { feature: req.schemaName });
        return Promise.reject(new GovernanceRefusal(label + ' refused a call to ' + provider.name + ':' + provider.model + ' to ' + req.what + ': ' + decision.reason + '. Nothing was sent (' + doc + ').', decision));
      }
      return provider.structured(req);
    },
  });
  return wrapped;
}

/**
 * For checks that contact an endpoint without sending request data (vigyl
 * doctor's key and model checks): '' when residency allows the endpoint,
 * otherwise why not. Refused the same way as a model call, but not audited:
 * nothing about a request was going to be sent.
 */
export function endpointResidencyProblem(endpoint: string, config: GovernanceConfig = state.config): string {
  if (!config.residency.enabled) return '';
  const decision = decideModelCall({ provider: 'check', model: 'check', endpoint }, { system: '', user: '' }, { ...config, models: { ...config.models, enabled: false } });
  return decision.allowed ? '' : 'Data residency (governance.residency) refused it: ' + decision.reason + '.';
}

/** What the evidence pack records as the governance settings in force. */
export function governanceSnapshot(config: GovernanceConfig = state.config): Record<string, unknown> {
  return {
    residency: config.residency,
    models: config.models,
    trail: config.trail,
  };
}
