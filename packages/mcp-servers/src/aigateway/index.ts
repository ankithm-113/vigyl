#!/usr/bin/env node
/**
 * AI gateway MCP server (part 3 feature 188): the LiteLLM proxy and Portkey.
 *
 *   aigateway_backends        read         which gateways are configured (names only)
 *   aigateway_keys            read         keys, MASKED: alias, last four characters, spend, limits, state
 *   aigateway_budgets         read         budgets and spend
 *   aigateway_health          read         gateway readiness and model deployments (no paid health calls)
 *   aigateway_failover        read         the fallback order
 *   aigateway_models          read         LiteLLM deployments per model group, with routing weights
 *   aigateway_set_budget      write        change a key's budget
 *   aigateway_set_rate_limit  write        change a key's requests or tokens per minute
 *   aigateway_set_failover    write        change the fallback order
 *   aigateway_set_weights     write        change LiteLLM routing weights in one model group (model rollouts, 187)
 *   aigateway_revoke_key      destructive  delete a key; every app that uses it stops working
 *
 * Keys are never shown: a value is masked to its last four characters, and a
 * provider credential inside a deployment (litellm_params.api_key) is never
 * read into a result at all. The LiteLLM key id is its hashed token, which
 * LiteLLM's own API takes in place of the key.
 */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, bool, createJsonApi, num, runMain, str, strings, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { createSelfHostedApi, privateHttpAllowed, selfHostedUrl } from '../shared/self-hosted';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-aigateway';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  aigateway_backends: 'read',
  aigateway_keys: 'read',
  aigateway_budgets: 'read',
  aigateway_health: 'read',
  aigateway_failover: 'read',
  aigateway_models: 'read',
  aigateway_set_budget: 'write',
  aigateway_set_rate_limit: 'write',
  aigateway_set_failover: 'write',
  aigateway_set_weights: 'write',
  aigateway_revoke_key: 'destructive',
});

export const BACKENDS = ['litellm', 'portkey'] as const;
export type Backend = (typeof BACKENDS)[number];
export const PORTKEY_BASE = 'https://api.portkey.ai/v1';
export const MAX_KEYS = 100;

const HASH = new RegExp('^[0-9a-f]{64}$');
const SLUG = new RegExp('^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$');
const MODEL_GROUP = new RegExp('^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$');
const DURATION = new RegExp('^[0-9]{1,4}(s|m|h|d|mo)$');

/** The last four characters only; short values show nothing. */
export function maskKey(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  return value.length <= 8 ? '****' : '****' + value.slice(-4);
}

export interface GatewayDeps {
  litellm: JsonApi;
  portkey: JsonApi;
  configured: Record<Backend, boolean>;
}

export function createGatewayDeps(env: Record<string, string | undefined> = process.env, hooks: { litellm?: TestHooks; portkey?: TestHooks } = {}): GatewayDeps {
  const master = env.LITELLM_MASTER_KEY?.trim() ?? '';
  const url = selfHostedUrl('LITELLM_URL', env.LITELLM_URL, privateHttpAllowed(env, 'LITELLM_ALLOW_PRIVATE_HTTP'), 'LITELLM_ALLOW_PRIVATE_HTTP');
  const litellm = createSelfHostedApi({
    vendor: 'LiteLLM', url, credentials: [{ name: 'LITELLM_MASTER_KEY', value: master }],
    headers: { Authorization: 'Bearer ' + master }, authHint: 'Check LITELLM_MASTER_KEY.', ...(hooks.litellm ? { hooks: hooks.litellm } : {}),
  });
  const pk = env.PORTKEY_API_KEY?.trim() ?? '';
  const portkey = createJsonApi({
    vendor: 'Portkey', base: PORTKEY_BASE, credentials: [{ name: 'PORTKEY_API_KEY', value: pk }],
    headers: { 'x-portkey-api-key': pk }, authHint: 'Check PORTKEY_API_KEY (an admin or workspace API key).', ...(hooks.portkey ? { hooks: hooks.portkey } : {}),
  });
  return { litellm, portkey, configured: { litellm: (env.LITELLM_URL?.trim() ?? '') !== '', portkey: pk !== '' } };
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Obj;
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const enc = encodeURIComponent;

/** A LiteLLM key row with every value masked. */
export function litellmKeyView(raw: unknown): Obj {
  const o = obj(raw);
  const token = typeof o.token === 'string' ? o.token : '';
  return {
    key_id: HASH.test(token) ? token : null,
    alias: str(o.key_alias, 100) ?? null,
    key: maskKey(o.key_name ?? (HASH.test(token) ? undefined : token)),
    team: str(o.team_id, 100) ?? null,
    spend: num(o.spend) ?? null,
    max_budget: num(o.max_budget) ?? null,
    budget_duration: str(o.budget_duration, 20) ?? null,
    tpm_limit: num(o.tpm_limit) ?? null,
    rpm_limit: num(o.rpm_limit) ?? null,
    blocked: bool(o.blocked) ?? false,
    expires: str(o.expires, 40) ?? null,
    models: strings(o.models, 20, 100),
  };
}

/** A Portkey virtual key (provider credential) row: slug, provider, limits, never the key. */
export function portkeyVirtualKeyView(raw: unknown): Obj {
  const o = obj(raw);
  const usage = obj(o.usage_limits);
  return {
    slug: str(o.slug, 128) ?? null,
    name: str(o.name, 100) ?? null,
    provider: str(o.provider, 60) ?? null,
    status: str(o.status, 30) ?? null,
    credit_limit: num(usage.credit_limit) ?? null,
    periodic_reset: str(usage.periodic_reset, 20) ?? null,
    alert_threshold: num(usage.alert_threshold) ?? null,
    rate_limits: arr(o.rate_limits).slice(0, 10).map((r) => ({ type: str(obj(r).type, 20), unit: str(obj(r).unit, 20), value: num(obj(r).value) })),
  };
}

/** A LiteLLM deployment, without litellm_params.api_key / api_base or anything else from it. */
export function deploymentView(raw: unknown): Obj {
  const o = obj(raw);
  const params = obj(o.litellm_params);
  const info = obj(o.model_info);
  return {
    model_group: str(o.model_name, 128) ?? null,
    deployment_id: str(info.id, 128) ?? null,
    model: str(params.model, 200) ?? null,
    weight: num(params.weight) ?? null,
    rpm: num(params.rpm) ?? null,
    tpm: num(params.tpm) ?? null,
    in_db: bool(info.db_model) ?? null,
  };
}

/** The Portkey config object, which the API may return as a JSON string. */
function portkeyConfig(raw: unknown): Obj {
  const c = obj(raw).config;
  if (typeof c === 'string') {
    try { return obj(JSON.parse(c)); } catch { return {}; }
  }
  return obj(c);
}

function portkeyTargets(config: Obj): Obj[] {
  return arr(config.targets).slice(0, 20).map((t) => {
    const o = obj(t);
    return { virtual_key: str(o.virtual_key, 128) ?? str(o.provider, 128) ?? null, weight: num(o.weight) ?? null, override_model: str(obj(o.override_params).model, 100) ?? null };
  });
}

const backend = z.enum(BACKENDS);

export function registerGatewayTools(server: McpServer, deps: GatewayDeps): void {
  const tool = toolRegistrar(server, 'AI gateway', TOOL_RISKS);
  const need = (b: Backend): void => {
    if (!deps.configured[b]) throw new VendorError(b === 'litellm' ? 'LITELLM_URL is not set.' : 'PORTKEY_API_KEY is not set.');
  };
  const keyId = (b: Backend, id: string): void => {
    if (b === 'litellm' ? !HASH.test(id) : !SLUG.test(id)) {
      throw new VendorError(b === 'litellm' ? 'key_id is the hashed key id that aigateway_keys lists (64 hex characters), never the key itself.' : 'key_id is the Portkey id or slug that aigateway_keys lists.');
    }
  };
  const litellmModels = async (): Promise<Obj[]> => arr(obj(await deps.litellm<unknown>('GET', '/model/info')).data).slice(0, 500).map(deploymentView);

  tool('aigateway_backends', {
    title: 'AI gateway backends',
    description: 'Which AI gateways are configured (LiteLLM proxy, Portkey). Never shows a URL or key.',
    schema: z.object({}),
    invalid: 'aigateway_backends takes no arguments.',
  }, async () => dataResult('aigateway backends', { backends: BACKENDS.map((b) => ({ backend: b, configured: deps.configured[b] })) }));

  tool('aigateway_keys', {
    title: 'Gateway keys (masked)',
    description: 'Keys with alias, the last four characters only, spend, budget, rate limits and blocked state. LiteLLM: virtual keys; Portkey: API keys and providers (formerly virtual keys).',
    schema: z.object({ backend }),
    invalid: 'backend is litellm or portkey.',
  }, async ({ backend: b }) => {
    need(b);
    if (b === 'litellm') {
      const res = obj(await deps.litellm<unknown>('GET', '/key/list', { query: { return_full_object: 'true', page: 1, size: MAX_KEYS } }));
      return dataResult('litellm keys', { backend: b, keys: arr(res.keys).slice(0, MAX_KEYS).map(litellmKeyView), total: num(res.total_count) ?? null });
    }
    const apiKeys = arr(obj(await deps.portkey<unknown>('GET', '/api-keys')).data).slice(0, MAX_KEYS).map((k) => {
      const o = obj(k);
      return { key_id: str(o.id, 128) ?? null, name: str(o.name, 100) ?? null, key: maskKey(o.key), type: str(o.type, 30) ?? null, status: str(o.status, 30) ?? null };
    });
    const virtual = arr(obj(await deps.portkey<unknown>('GET', '/providers')).data).slice(0, MAX_KEYS).map(portkeyVirtualKeyView);
    return dataResult('portkey keys', { backend: b, api_keys: apiKeys, virtual_keys: virtual });
  });

  tool('aigateway_budgets', {
    title: 'Gateway budgets',
    description: 'Budgets and spend: LiteLLM budgets and per-key spend against max_budget; Portkey provider credit limits.',
    schema: z.object({ backend }),
    invalid: 'backend is litellm or portkey.',
  }, async ({ backend: b }) => {
    need(b);
    if (b === 'litellm') {
      const budgets = arr(await deps.litellm<unknown>('GET', '/budget/list')).slice(0, 100).map((x) => {
        const o = obj(x);
        return { budget_id: str(o.budget_id, 100), max_budget: num(o.max_budget) ?? null, soft_budget: num(o.soft_budget) ?? null, tpm_limit: num(o.tpm_limit) ?? null, rpm_limit: num(o.rpm_limit) ?? null, budget_duration: str(o.budget_duration, 20) ?? null };
      });
      const keys = arr(obj(await deps.litellm<unknown>('GET', '/key/list', { query: { return_full_object: 'true', page: 1, size: MAX_KEYS } })).keys).map(litellmKeyView);
      const over = keys.filter((k) => typeof k.max_budget === 'number' && typeof k.spend === 'number' && (k.spend as number) >= 0.9 * (k.max_budget as number));
      return dataResult('litellm budgets', { backend: b, budgets, keys_near_budget: over.map((k) => ({ alias: k.alias, key: k.key, spend: k.spend, max_budget: k.max_budget })) });
    }
    const virtual = arr(obj(await deps.portkey<unknown>('GET', '/providers')).data).slice(0, MAX_KEYS).map(portkeyVirtualKeyView);
    return dataResult('portkey budgets', { backend: b, virtual_keys: virtual });
  });

  tool('aigateway_health', {
    title: 'Gateway health',
    description: 'LiteLLM readiness (database, cache, version) and deployments per model group; Portkey provider states. Does not call /health, which sends a paid request to every model.',
    schema: z.object({ backend }),
    invalid: 'backend is litellm or portkey.',
  }, async ({ backend: b }) => {
    need(b);
    if (b === 'litellm') {
      const ready = obj(await deps.litellm<unknown>('GET', '/health/readiness'));
      const groups: Record<string, number> = {};
      for (const d of await litellmModels()) {
        const g = String(d.model_group ?? '?');
        groups[g] = (groups[g] ?? 0) + 1;
      }
      return dataResult('litellm health', {
        backend: b, status: str(ready.status, 40) ?? null, db: str(ready.db, 60) ?? null, cache: str(ready.cache, 60) ?? null,
        version: str(ready.litellm_version, 30) ?? null, model_groups: groups,
        single_deployment_groups: Object.entries(groups).filter(([, n]) => n === 1).map(([g]) => g).slice(0, 50),
      });
    }
    const virtual = arr(obj(await deps.portkey<unknown>('GET', '/providers')).data).slice(0, MAX_KEYS).map(portkeyVirtualKeyView);
    return dataResult('portkey health', { backend: b, virtual_keys: virtual.map((v) => ({ slug: v.slug, provider: v.provider, status: v.status })), note: 'Portkey has no provider health endpoint; check request errors in its analytics.' });
  });

  tool('aigateway_failover', {
    title: 'Gateway failover order',
    description: 'LiteLLM fallbacks of one model group (model_group; needs STORE_MODEL_IN_DB on the proxy); a Portkey config (config slug) strategy and target order.',
    schema: z.object({ backend, model_group: z.string().max(128).optional(), config: z.string().max(128).optional() }),
    invalid: 'backend is litellm or portkey; model_group is a LiteLLM model group; config is a Portkey config slug.',
  }, async ({ backend: b, model_group, config }) => {
    need(b);
    if (b === 'litellm') {
      if (model_group === undefined || !MODEL_GROUP.test(model_group)) throw new VendorError('LiteLLM needs model_group: the model group whose fallbacks to read.');
      const res = obj(await deps.litellm<unknown>('GET', '/fallback/' + enc(model_group)));
      return dataResult('litellm failover', { backend: b, model_group, fallbacks: strings(res.fallback_models, 10, 128), fallback_type: str(res.fallback_type, 30) ?? null });
    }
    if (config === undefined) {
      const list = arr(obj(await deps.portkey<unknown>('GET', '/configs')).data).slice(0, 100).map((c) => ({ slug: str(obj(c).slug, 128), name: str(obj(c).name, 100), status: str(obj(c).status, 30) }));
      return dataResult('portkey configs', { backend: b, configs: list, note: 'Give config to see one strategy and its target order.' });
    }
    if (!SLUG.test(config)) throw new VendorError('config is a Portkey config slug.');
    const c = portkeyConfig(await deps.portkey<unknown>('GET', '/configs/' + enc(config)));
    return dataResult('portkey failover', { backend: b, config, strategy: str(obj(c.strategy).mode, 30) ?? null, targets: portkeyTargets(c) });
  });

  tool('aigateway_models', {
    title: 'LiteLLM deployments and weights',
    description: 'Deployments per model group with their routing weights (simple-shuffle), rpm and tpm. Never includes provider keys or URLs.',
    schema: z.object({ model_group: z.string().max(128).optional() }),
    invalid: 'model_group is a LiteLLM model group name.',
  }, async ({ model_group }) => {
    need('litellm');
    if (model_group !== undefined && !MODEL_GROUP.test(model_group)) throw new VendorError('model_group is a LiteLLM model group name.');
    const all = await litellmModels();
    const deployments = model_group === undefined ? all : all.filter((d) => d.model_group === model_group);
    return dataResult('litellm models', { backend: 'litellm', deployments: deployments.slice(0, 200) });
  });

  tool('aigateway_set_budget', {
    title: 'Change a key budget',
    description: 'Set a key max budget in USD (LiteLLM, with an optional budget_duration like 30d) or a Portkey provider credit limit. Requires approval.',
    schema: z.object({ backend, key_id: z.string().max(128), max_budget: z.number().min(0).max(1_000_000), budget_duration: z.string().max(6).optional() }),
    invalid: 'backend, key_id and max_budget (0 to 1,000,000 USD) are required.',
  }, async ({ backend: b, key_id, max_budget, budget_duration }) => {
    need(b);
    keyId(b, key_id);
    if (budget_duration !== undefined && !DURATION.test(budget_duration)) throw new VendorError('budget_duration is like 30d, 1h or 1mo.');
    if (b === 'litellm') {
      const res = await deps.litellm<unknown>('POST', '/key/update', { body: { key: key_id, max_budget, ...(budget_duration ? { budget_duration } : {}) } });
      return dataResult('litellm budget changed', { backend: b, ...litellmKeyView(res), max_budget });
    }
    await deps.portkey<unknown>('PUT', '/providers/' + enc(key_id), { body: { usage_limits: { credit_limit: max_budget } } });
    return dataResult('portkey budget changed', { backend: b, key_id, credit_limit: max_budget });
  });

  tool('aigateway_set_rate_limit', {
    title: 'Change a key rate limit',
    description: 'Set requests per minute and/or tokens per minute for a LiteLLM key, or a Portkey provider rate limit. Requires approval.',
    schema: z.object({ backend, key_id: z.string().max(128), rpm: z.number().int().min(0).max(10_000_000).optional(), tpm: z.number().int().min(0).max(1_000_000_000).optional() }),
    invalid: 'backend and key_id are required, with rpm and/or tpm as whole numbers.',
  }, async ({ backend: b, key_id, rpm, tpm }) => {
    need(b);
    keyId(b, key_id);
    if (rpm === undefined && tpm === undefined) throw new VendorError('Give rpm, tpm or both.');
    if (b === 'litellm') {
      const res = await deps.litellm<unknown>('POST', '/key/update', { body: { key: key_id, ...(rpm === undefined ? {} : { rpm_limit: rpm }), ...(tpm === undefined ? {} : { tpm_limit: tpm }) } });
      return dataResult('litellm rate limit changed', { backend: b, ...litellmKeyView(res) });
    }
    const limits = [...(rpm === undefined ? [] : [{ type: 'requests', unit: 'rpm', value: rpm }]), ...(tpm === undefined ? [] : [{ type: 'tokens', unit: 'rpm', value: tpm }])];
    await deps.portkey<unknown>('PUT', '/providers/' + enc(key_id), { body: { rate_limits: limits } });
    return dataResult('portkey rate limit changed', { backend: b, key_id, rate_limits: limits });
  });

  tool('aigateway_set_failover', {
    title: 'Change the failover order',
    description: 'LiteLLM: set the fallback model groups for one model group (POST /fallback; needs STORE_MODEL_IN_DB). Portkey: reorder the targets of a fallback config. Reads the current order first and returns it as previous. Requires approval.',
    schema: z.object({ backend, model_group: z.string().max(128).optional(), config: z.string().max(128).optional(), order: z.array(z.string().max(128)).min(1).max(10) }),
    invalid: 'backend and order are required; LiteLLM needs model_group, Portkey needs config.',
  }, async ({ backend: b, model_group, config, order }) => {
    need(b);
    if (new Set(order).size !== order.length) throw new VendorError('order lists each target once.');
    if (b === 'litellm') {
      if (model_group === undefined || !MODEL_GROUP.test(model_group) || order.some((o) => !MODEL_GROUP.test(o))) throw new VendorError('model_group and each entry of order are LiteLLM model group names.');
      if (order.includes(model_group)) throw new VendorError('A model group cannot fall back to itself.');
      const previous = strings(obj(await deps.litellm<unknown>('GET', '/fallback/' + enc(model_group))).fallback_models, 10, 128);
      await deps.litellm<unknown>('POST', '/fallback', { body: { model: model_group, fallback_models: order, fallback_type: 'general' } });
      return dataResult('litellm failover changed', { backend: b, model_group, previous, order });
    }
    if (config === undefined || !SLUG.test(config)) throw new VendorError('Portkey needs config: the slug of a fallback config.');
    const c = portkeyConfig(await deps.portkey<unknown>('GET', '/configs/' + enc(config)));
    if (str(obj(c.strategy).mode, 30) !== 'fallback') throw new VendorError('That Portkey config is not a fallback config; nothing was changed.');
    const targets = arr(c.targets).map(obj);
    const idOf = (t: Obj): string => str(t.virtual_key, 128) ?? str(t.provider, 128) ?? '';
    const ids = targets.map(idOf);
    if (order.length !== ids.length || order.some((o) => !ids.includes(o))) throw new VendorError('order must list every current target exactly once: ' + ids.join(', ') + '.');
    const reordered = order.map((o) => targets[ids.indexOf(o)]!);
    await deps.portkey<unknown>('PUT', '/configs/' + enc(config), { body: { config: { ...c, targets: reordered } } });
    return dataResult('portkey failover changed', { backend: b, config, previous: ids, order });
  });

  tool('aigateway_set_weights', {
    title: 'Change LiteLLM routing weights',
    description: 'Set the routing weight of deployments in one model group (simple-shuffle). Every deployment named must be in that group. Returns the previous weights, which a roll back restores. Requires approval.',
    schema: z.object({ model_group: z.string().max(128), weights: z.record(z.string().max(128), z.number().min(0).max(1000)) }),
    invalid: 'model_group and weights (deployment id -> weight 0 to 1000) are required.',
  }, async ({ model_group, weights }) => {
    need('litellm');
    if (!MODEL_GROUP.test(model_group)) throw new VendorError('model_group is a LiteLLM model group name.');
    const ids = Object.keys(weights);
    if (ids.length < 1 || ids.length > 20) throw new VendorError('weights names 1 to 20 deployments.');
    const group = (await litellmModels()).filter((d) => d.model_group === model_group);
    const known = new Map(group.map((d) => [String(d.deployment_id), d]));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new VendorError('Not deployments of ' + model_group + ': ' + unknown.slice(0, 5).join(', ') + '. Nothing was changed.');
    const total = group.reduce((s, d) => s + (ids.includes(String(d.deployment_id)) ? weights[String(d.deployment_id)]! : (num(d.weight) ?? 1)), 0);
    if (total <= 0) throw new VendorError('Every deployment of ' + model_group + ' would have weight 0; nothing was changed.');
    const previous: Record<string, number | null> = {};
    for (const id of ids) {
      previous[id] = num(known.get(id)!.weight) ?? null;
      await deps.litellm<unknown>('PATCH', '/model/' + enc(id) + '/update', { body: { litellm_params: { weight: weights[id] } } });
    }
    return dataResult('litellm weights changed', { backend: 'litellm', model_group, previous, weights });
  });

  tool('aigateway_revoke_key', {
    title: 'Revoke a gateway key',
    description: 'Delete a LiteLLM virtual key or a Portkey API key. Every app using it stops working at once. confirm must repeat key_id. Destructive: approve it in the Vigyl app.',
    schema: z.object({ backend, key_id: z.string().max(128), confirm: z.string().max(128) }),
    invalid: 'backend, key_id and confirm are required.',
  }, async ({ backend: b, key_id, confirm }) => {
    need(b);
    keyId(b, key_id);
    if (confirm !== key_id) throw new VendorError('confirm must repeat key_id exactly; nothing was revoked.');
    if (b === 'litellm') {
      await deps.litellm<unknown>('POST', '/key/delete', { body: { keys: [key_id] } });
    } else {
      await deps.portkey<unknown>('DELETE', '/api-keys/' + enc(key_id));
    }
    return dataResult(b + ' key revoked', { backend: b, key_id, revoked: true });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, SERVER_VERSION, (server) => registerGatewayTools(server, createGatewayDeps()));
}
