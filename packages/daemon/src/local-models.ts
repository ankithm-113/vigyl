/**
 * Local, open and flexible models (part 3 features 175, 177, 178).
 *
 *   modelTestConfig()  `vigyl models test <provider>`: the operator's config
 *                      with every agent on one provider, for the scenario
 *                      suite (scripted executor, real model).
 *   cloudCalls()       every model the config can call that is NOT on this
 *                      machine: [] means the daemon makes no cloud model call.
 *   edgeReport()       `vigyl doctor --edge`: arch, memory, and whether a
 *                      local OpenAI-compatible server answers.
 *
 * Nothing here relaxes a gate. A local model's answer is parsed by the same
 * validated() step and goes through the same approvalReasons(),
 * hiddenExecutionReasons() and security blocklist as any other.
 */
import * as os from 'node:os';
import {
  LLM_AGENTS,
  PROVIDERS,
  offlineAllowed,
  resolveLlm,
  resolveModelSpec,
  resolveOpsModel,
  type LlmSettings,
  type Provider,
  type VigylConfig,
} from './config';
import { DEFAULT_LMSTUDIO_URL, DEFAULT_OLLAMA_URL, isLoopbackUrl, trimBase } from './llm-endpoints';
import { modelHttp } from './llm';

/** What `vigyl models test` accepts: a provider name, or ops_model (llm.ops_model). */
export const MODEL_TEST_TARGETS: readonly string[] = [...PROVIDERS, 'ops_model'];

/**
 * The config with every agent on `target`: llm.agents, routing (A/B, cost,
 * sensitivity) and the budget removed, so each scenario measures that one
 * model. Throws ConfigError when the target has no usable block.
 */
export function modelTestConfig(config: VigylConfig, target: string): VigylConfig {
  if (!MODEL_TEST_TARGETS.includes(target)) {
    throw new RangeError('Unknown provider "' + target + '": use one of ' + MODEL_TEST_TARGETS.join(', ') + '.');
  }
  const copy = JSON.parse(JSON.stringify(config)) as VigylConfig;
  if (copy.llm !== undefined) {
    delete copy.llm.agents;
    delete copy.llm.routing;
    delete copy.llm.budget;
  }
  if (target === 'ops_model') {
    const ops = config.llm?.ops_model;
    if (ops === undefined) throw new RangeError('llm.ops_model is not set in vigyl.config.json (docs/OPS-MODEL.md).');
    copy.provider = 'openai_compatible';
    copy.openai_compatible = {
      base_url: ops.base_url,
      model: ops.model,
      api_key: ops.api_key,
      ...(ops.api_key_env === undefined ? {} : { api_key_env: ops.api_key_env }),
      ...(ops.schema_mode === undefined ? {} : { schema_mode: ops.schema_mode }),
    };
  } else {
    copy.provider = target as Provider;
  }
  // Throws ConfigError with the config's own wording when the block is missing.
  resolveLlm(copy);
  return copy;
}

export interface CloudCall {
  where: string;
  provider: Provider;
  model: string;
}

function describe(settings: LlmSettings, where: string): CloudCall | undefined {
  return offlineAllowed(settings) ? undefined : { where, provider: settings.provider, model: settings.model };
}

/**
 * Every model this config can send a prompt to that is not on this machine:
 * each agent's chain, the A/B candidate, the cost-routing model, the ops
 * model and the budget's local fallback. [] means no cloud model call.
 */
export function cloudCalls(config: VigylConfig): CloudCall[] {
  const out: CloudCall[] = [];
  const push = (call: CloudCall | undefined) => {
    if (call !== undefined && !out.some((c) => c.where === call.where && c.provider === call.provider && c.model === call.model)) out.push(call);
  };
  const specAt = (spec: string, where: string) => {
    try {
      push(describe(resolveModelSpec(config, spec), where));
    } catch {
      // An unusable spec is never called (model-routing.ts skips it).
    }
  };
  push(describe(resolveLlm(config), 'provider'));
  for (const agent of LLM_AGENTS) {
    push(describe(resolveLlm(config, agent), 'llm.agents.' + agent));
    const list = config.llm?.agents?.[agent];
    if (Array.isArray(list)) for (const spec of list.slice(1)) specAt(spec, 'llm.agents.' + agent);
  }
  for (const rule of config.llm?.routing?.ab ?? []) specAt(rule.candidate, 'llm.routing.ab');
  const cost = config.llm?.routing?.cost;
  if (cost?.enabled === true && cost.cheap !== undefined) specAt(cost.cheap, 'llm.routing.cost');
  const ops = resolveOpsModel(config);
  if (ops !== undefined) push(describe(ops, 'llm.ops_model'));
  return out;
}

// ---------------------------------------------------------------------------
// vigyl doctor --edge
// ---------------------------------------------------------------------------

export type EdgeStatus = 'pass' | 'warn' | 'fail';

export interface EdgeCheck {
  name: string;
  status: EdgeStatus;
  detail: string;
}

export interface EdgeReport {
  arch: string;
  totalMb: number;
  freeMb: number;
  checks: EdgeCheck[];
}

/** llama.cpp's llama-server listens on 8080 by default. */
export const DEFAULT_LLAMACPP_URL = 'http://127.0.0.1:8080/v1';
export const EDGE_PROBE_TIMEOUT_MS = 3_000;
const MB = 1024 * 1024;

export interface EdgeOptions {
  config?: VigylConfig | undefined;
  arch?: string;
  totalBytes?: number;
  freeBytes?: number;
  /** GET <base>/models; resolves to the model ids, rejects when nothing answers. Injected by tests. */
  probe?: (baseUrl: string) => Promise<string[]>;
}

/** The OpenAI-compatible base URLs worth asking on this machine, configured ones first. */
export function edgeCandidates(config?: VigylConfig): string[] {
  const urls: string[] = [];
  const add = (url: string | undefined) => {
    if (url === undefined) return;
    const base = trimBase(url);
    if (isLoopbackUrl(base) && !urls.includes(base)) urls.push(base);
  };
  add(config?.llm?.ops_model?.base_url);
  add(config?.openai_compatible?.base_url);
  add(config?.lmstudio?.base_url);
  if (config?.ollama?.base_url !== undefined) add(trimBase(config.ollama.base_url) + '/v1');
  add(DEFAULT_OLLAMA_URL + '/v1');
  add(DEFAULT_LLAMACPP_URL);
  add(DEFAULT_LMSTUDIO_URL);
  return urls;
}

/** GET <base>/models on this machine: the model ids it lists. */
export async function probeModels(baseUrl: string): Promise<string[]> {
  const reply = await modelHttp({
    url: trimBase(baseUrl) + '/models',
    method: 'GET',
    timeoutMs: EDGE_PROBE_TIMEOUT_MS,
    // Only loopback URLs are probed, so offline mode would allow it anyway.
    offline: true,
    label: 'the local model server at ' + trimBase(baseUrl),
    what: 'list its models',
  });
  const data = reply !== null && typeof reply === 'object' ? (reply as Record<string, unknown>)['data'] : undefined;
  if (!Array.isArray(data)) return [];
  return data
    .map((entry) => (entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>)['id'] : undefined))
    .filter((id): id is string => typeof id === 'string')
    .slice(0, 50);
}

export async function edgeReport(options: EdgeOptions = {}): Promise<EdgeReport> {
  const arch = options.arch ?? os.arch();
  const total = options.totalBytes ?? os.totalmem();
  const free = options.freeBytes ?? os.freemem();
  const probe = options.probe ?? probeModels;
  const checks: EdgeCheck[] = [];

  const arm = arch === 'arm64' || arch === 'arm';
  checks.push({
    name: 'Architecture',
    status: arm ? 'pass' : 'warn',
    detail: arm ? arch + ' (an ARM board: see docs/EDGE.md)' : arch + ': not an ARM board. The checks still apply; docs/EDGE.md is written for a Raspberry Pi.',
  });
  if (arch === 'arm') {
    checks.push({ name: 'Bitness', status: 'warn', detail: '32-bit ARM: Ollama and the prebuilt llama.cpp binaries need a 64-bit OS (Raspberry Pi OS 64-bit).' });
  }

  const totalMb = Math.round(total / MB);
  const freeMb = Math.round(free / MB);
  const ramStatus: EdgeStatus = totalMb >= 7_500 ? 'pass' : totalMb >= 3_500 ? 'warn' : 'fail';
  checks.push({
    name: 'Memory',
    status: ramStatus,
    detail: totalMb + ' MB total, ' + freeMb + ' MB free. ' + (ramStatus === 'pass'
      ? 'Enough for a 3B-8B model at 4-bit.'
      : ramStatus === 'warn'
        ? 'Enough for a 1B-3B model at 4-bit; an 8B model will swap.'
        : 'Under 4 GB: only a very small model (about 1B) fits, and the Monitor path may be slow.'),
  });

  const candidates = edgeCandidates(options.config);
  let answered: { url: string; models: string[] } | undefined;
  for (const url of candidates) {
    try {
      answered = { url, models: await probe(url) };
      break;
    } catch {
      // Nothing there; try the next one.
    }
  }
  checks.push(answered === undefined
    ? { name: 'Local model server', status: 'fail', detail: 'Nothing answered GET /models at ' + candidates.join(', ') + '. Start Ollama or llama-server (docs/EDGE.md).' }
    : {
        name: 'Local model server',
        status: 'pass',
        detail: answered.url + ' answers' + (answered.models.length === 0 ? ' (no models listed)' : ': ' + answered.models.slice(0, 5).join(', ')),
      });

  if (options.config !== undefined) {
    let cloud: CloudCall[];
    try {
      cloud = cloudCalls(options.config);
    } catch (err) {
      cloud = [];
      checks.push({ name: 'No cloud model calls', status: 'fail', detail: err instanceof Error ? err.message : String(err) });
    }
    if (cloud.length === 0) {
      checks.push({
        name: 'No cloud model calls',
        status: 'pass',
        detail: 'Every configured model is on this machine' + (options.config.llm?.offline === true ? ' and llm.offline is on.' : '. Set llm.offline to make that a rule.'),
      });
    } else {
      checks.push({
        name: 'No cloud model calls',
        status: 'warn',
        detail: 'These would leave the machine: ' + cloud.map((c) => c.where + ' (' + c.provider + ':' + c.model + ')').join(', ') + '.',
      });
    }
  }
  return { arch, totalMb, freeMb, checks };
}
