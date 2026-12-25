#!/usr/bin/env node
/**
 * Inference server MCP server (part 3 feature 186): vLLM, Ollama and Triton.
 *
 *   inference_backends      read   which backends are configured (names only)
 *   inference_models        read   models loaded (and available)
 *   inference_metrics       read   queue depth, KV cache / GPU memory, GPU use, token counters (Prometheus text, parsed)
 *   inference_errors        read   health, models that failed to load (OOM flagged), failure and preemption counters
 *   inference_load_model    write  load a model (Ollama, Triton) or a LoRA adapter (vLLM)
 *   inference_unload_model  write  unload one
 *   inference_restart       write  drain first, then unload and load again; refused when the queue does not drain
 *
 * Each server lives at an address the operator chooses: https, or plain http
 * only to a private IP with INFERENCE_ALLOW_PRIVATE_HTTP=true. The model
 * names in arguments are checked before anything is sent.
 *
 * A restart during an open incident is refused by the daemon (daemon.ts
 * runTool) unless the call carries incident_override: true with a reason; the
 * approver sees both in the approval, and the result repeats them.
 */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { REQUEST_TIMEOUT_MS, VendorError, num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { createSelfHostedApi, privateHttpAllowed, selfHostedUrl } from '../shared/self-hosted';
import type { SelfHostedUrl } from '../shared/self-hosted';
import { dataResult } from '../shared/untrusted';
import { byLabel, first, parsePromText, sum } from './prom-text';
import type { Sample } from './prom-text';

const SERVER_NAME = 'vigyl-inference';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  inference_backends: 'read',
  inference_models: 'read',
  inference_metrics: 'read',
  inference_errors: 'read',
  inference_load_model: 'write',
  inference_unload_model: 'write',
  inference_restart: 'write',
});

export const BACKENDS = ['vllm', 'ollama', 'triton'] as const;
export type Backend = (typeof BACKENDS)[number];

export const MAX_TEXT_BYTES = 4 * 1024 * 1024;
export const DRAIN_POLL_MS = 2000;
export const MAX_DRAIN_SECONDS = 300;

const MODEL_NAME = new RegExp('^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$');
const ADAPTER_PATH = new RegExp('^[A-Za-z0-9._/:-]{1,500}$');
const KEEP_ALIVE = new RegExp('^[0-9]{1,4}(s|m|h)$');
const OOM = new RegExp('out of memory|cuda error|oom|cudamalloc|insufficient memory', 'i');

/** Plain text (or JSON-less) calls: /metrics and vLLM's adapter endpoints. Same rules as cloud-http. */
export type TextApi = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<string>;

export function createTextApi(vendor: string, url: SelfHostedUrl, headers: Record<string, string>, secrets: string[], hooks: TestHooks = {}): TextApi {
  return async (method, path, body) => {
    if (url.error) throw new VendorError(url.error);
    const base = new URL(hooks.baseUrl ?? url.base);
    const basePath = base.pathname.endsWith('/') ? base.pathname.slice(0, -1) : base.pathname;
    const target = new URL(base.origin + basePath + path);
    if (target.origin !== base.origin || !path.startsWith('/')) throw new VendorError('Refused a request outside the ' + vendor + ' server.');
    const controller = new AbortController();
    const timeoutMs = hooks.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await (hooks.fetcher ?? fetch)(target.toString(), {
          method,
          headers: { Accept: 'text/plain, application/json', ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        throw new VendorError(controller.signal.aborted ? vendor + ' did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.' : 'Could not reach ' + vendor + '.');
      }
      const status = response.status;
      if (status === 0 || (status >= 300 && status < 400)) throw new VendorError(vendor + ' answered with a redirect (HTTP ' + status + '); not followed.');
      if (status === 401 || status === 403) throw new VendorError(vendor + ' refused the request (HTTP ' + status + '). Check its API key.');
      const declared = Number(response.headers.get('content-length'));
      const max = hooks.maxBytes ?? MAX_TEXT_BYTES;
      if (Number.isFinite(declared) && declared > max) throw new VendorError(vendor + ' response was too large.');
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > max) throw new VendorError(vendor + ' response was too large.');
      let text = buf.toString('utf8');
      for (const s of secrets) if (s) text = text.split(s).join('[redacted]');
      if (status < 200 || status >= 300) throw new VendorError(vendor + ' rejected the request (HTTP ' + status + ').');
      return text;
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface InferenceDeps {
  json: Record<Backend, JsonApi>;
  text: Record<Backend, TextApi>;
  /** Triton serves metrics on its own port: TRITON_METRICS_URL. */
  tritonMetrics: TextApi;
  configured: Record<Backend, boolean> & { tritonMetrics: boolean };
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  pollMs: number;
}

export interface InferenceHooks {
  vllm?: TestHooks;
  ollama?: TestHooks;
  triton?: TestHooks;
  tritonMetrics?: TestHooks;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
}

export function createInferenceDeps(env: Record<string, string | undefined> = process.env, hooks: InferenceHooks = {}): InferenceDeps {
  const allow = privateHttpAllowed(env, 'INFERENCE_ALLOW_PRIVATE_HTTP');
  const url = (variable: string): SelfHostedUrl => selfHostedUrl(variable, env[variable], allow, 'INFERENCE_ALLOW_PRIVATE_HTTP');
  const vllmKey = env.VLLM_API_KEY?.trim() ?? '';
  const vllmHeaders: Record<string, string> = vllmKey ? { Authorization: 'Bearer ' + vllmKey } : {};
  const make = (vendor: string, variable: string, headers: Record<string, string>, secret: string, h?: TestHooks): { json: JsonApi; text: TextApi } => {
    const u = url(variable);
    return {
      json: createSelfHostedApi({ vendor, url: u, credentials: secret ? [{ name: 'VLLM_API_KEY', value: secret }] : [], headers, authHint: 'Check the API key.', ...(h ? { hooks: h } : {}) }),
      text: createTextApi(vendor, u, headers, [secret], h),
    };
  };
  const vllm = make('vLLM', 'VLLM_URL', vllmHeaders, vllmKey, hooks.vllm);
  const ollama = make('Ollama', 'OLLAMA_URL', {}, '', hooks.ollama);
  const triton = make('Triton', 'TRITON_URL', {}, '', hooks.triton);
  const set = (v: string): boolean => (env[v]?.trim() ?? '') !== '';
  return {
    json: { vllm: vllm.json, ollama: ollama.json, triton: triton.json },
    text: { vllm: vllm.text, ollama: ollama.text, triton: triton.text },
    tritonMetrics: createTextApi('Triton metrics', url('TRITON_METRICS_URL'), {}, [], hooks.tritonMetrics),
    configured: { vllm: set('VLLM_URL'), ollama: set('OLLAMA_URL'), triton: set('TRITON_URL'), tritonMetrics: set('TRITON_METRICS_URL') },
    // Awaited by the drain loop: a plain timer that keeps the process alive while it waits.
    sleep: hooks.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: hooks.now ?? Date.now,
    pollMs: hooks.pollMs ?? DRAIN_POLL_MS,
  };
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Obj;
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const enc = encodeURIComponent;

/** vLLM: requests in flight and queued, the KV cache, preemptions and how requests finished. */
export function vllmView(samples: readonly Sample[]): Obj {
  const kv = first(samples, ['vllm:kv_cache_usage_perc', 'vllm:gpu_cache_usage_perc']);
  return {
    running: sum(samples, 'vllm:num_requests_running') ?? null,
    waiting: sum(samples, 'vllm:num_requests_waiting') ?? null,
    kv_cache_usage: kv?.value ?? null,
    kv_cache_metric: kv?.name ?? null,
    preemptions_total: sum(samples, 'vllm:num_preemptions_total') ?? sum(samples, 'vllm:num_preemptions') ?? null,
    // The docs give base counter names; Prometheus clients add _total. Either is read.
    finished_by_reason: Object.keys(byLabel(samples, 'vllm:request_success_total', 'finished_reason')).length > 0
      ? byLabel(samples, 'vllm:request_success_total', 'finished_reason')
      : byLabel(samples, 'vllm:request_success', 'finished_reason'),
    prompt_tokens_total: sum(samples, 'vllm:prompt_tokens_total') ?? null,
    generation_tokens_total: sum(samples, 'vllm:generation_tokens_total') ?? null,
    gpu_utilization: null,
    note: 'vLLM does not export GPU utilisation; read it from DCGM or nvidia-smi.',
  };
}

/** Triton: GPU use and memory per GPU, pending requests and failures per model. */
export function tritonView(samples: readonly Sample[]): Obj {
  const used = byLabel(samples, 'nv_gpu_memory_used_bytes', 'gpu_uuid');
  const total = byLabel(samples, 'nv_gpu_memory_total_bytes', 'gpu_uuid');
  const util = byLabel(samples, 'nv_gpu_utilization', 'gpu_uuid');
  const gpus = Object.keys({ ...used, ...total, ...util }).slice(0, 16).map((gpu) => ({
    gpu: gpu.slice(0, 64),
    utilization: util[gpu] ?? null,
    memory_used_bytes: used[gpu] ?? null,
    memory_total_bytes: total[gpu] ?? null,
    memory_used_ratio: used[gpu] !== undefined && total[gpu] ? Math.round((used[gpu]! / total[gpu]!) * 1000) / 1000 : null,
  }));
  return {
    gpus,
    pending_requests: sum(samples, 'nv_inference_pending_request_count') ?? null,
    pending_by_model: byLabel(samples, 'nv_inference_pending_request_count', 'model'),
    failures_by_model: byLabel(samples, 'nv_inference_request_failure', 'model'),
    failures_by_reason: byLabel(samples, 'nv_inference_request_failure', 'reason'),
    requests_total: sum(samples, 'nv_inference_request_success') ?? null,
    queue_duration_us_total: sum(samples, 'nv_inference_queue_duration_us') ?? null,
  };
}

const backend = z.enum(BACKENDS);
const model = z.string().min(1).max(200);

export function registerInferenceTools(server: McpServer, deps: InferenceDeps): void {
  const tool = toolRegistrar(server, 'inference server', TOOL_RISKS);

  const need = (b: Backend): void => {
    if (!deps.configured[b]) throw new VendorError({ vllm: 'VLLM_URL', ollama: 'OLLAMA_URL', triton: 'TRITON_URL' }[b] + ' is not set.');
  };
  const checkModel = (m: string): void => {
    if (!MODEL_NAME.test(m) || m.includes('..')) throw new VendorError('model is letters, digits and . _ : / -, up to 200 characters.');
  };

  const metrics = async (b: Backend): Promise<Sample[]> => {
    if (b === 'triton') {
      if (!deps.configured.tritonMetrics) throw new VendorError('TRITON_METRICS_URL is not set (Triton serves /metrics on its metrics port, 8002 by default).');
      return parsePromText(await deps.tritonMetrics('GET', '/metrics'));
    }
    return parsePromText(await deps.text[b]('GET', '/metrics'));
  };

  /** Requests in flight or queued; undefined when the backend does not say. */
  const queueDepth = async (b: Backend, m: string): Promise<number | undefined> => {
    if (b === 'ollama') return undefined;
    const samples = await metrics(b);
    if (b === 'vllm') {
      const running = sum(samples, 'vllm:num_requests_running');
      const waiting = sum(samples, 'vllm:num_requests_waiting');
      return running === undefined && waiting === undefined ? undefined : (running ?? 0) + (waiting ?? 0);
    }
    return sum(samples, 'nv_inference_pending_request_count', { model: m }) ?? sum(samples, 'nv_inference_pending_request_count');
  };

  const load = async (b: Backend, m: string, extra: { adapter_path?: string | undefined; keep_alive?: string | undefined }): Promise<Obj> => {
    if (b === 'ollama') {
      const res = obj(await deps.json.ollama<unknown>('POST', '/api/generate', { body: { model: m, keep_alive: extra.keep_alive ?? '5m', stream: false } }));
      return { loaded: res.done === true || res.done_reason === 'load', done_reason: str(res.done_reason, 30) };
    }
    if (b === 'triton') {
      await deps.json.triton<unknown>('POST', '/v2/repository/models/' + enc(m) + '/load', { body: {} });
      return { loaded: true };
    }
    if (extra.adapter_path === undefined) throw new VendorError('vLLM loads LoRA adapters at run time only: give adapter_path. A base model needs a restart of the vLLM process.');
    const text = await deps.text.vllm('POST', '/v1/load_lora_adapter', { lora_name: m, lora_path: extra.adapter_path });
    return { loaded: true, message: text.slice(0, 200) };
  };

  const unload = async (b: Backend, m: string): Promise<Obj> => {
    if (b === 'ollama') {
      const res = obj(await deps.json.ollama<unknown>('POST', '/api/generate', { body: { model: m, keep_alive: 0, stream: false } }));
      return { unloaded: res.done === true || res.done_reason === 'unload', done_reason: str(res.done_reason, 30) };
    }
    if (b === 'triton') {
      await deps.json.triton<unknown>('POST', '/v2/repository/models/' + enc(m) + '/unload', { body: {} });
      return { unloaded: true };
    }
    const text = await deps.text.vllm('POST', '/v1/unload_lora_adapter', { lora_name: m });
    return { unloaded: true, message: text.slice(0, 200) };
  };

  tool('inference_backends', {
    title: 'Inference backends',
    description: 'Which inference servers are configured (vLLM, Ollama, Triton). Never shows a URL or key.',
    schema: z.object({}),
    invalid: 'inference_backends takes no arguments.',
  }, async () => dataResult('inference backends', {
    backends: BACKENDS.map((b) => ({ backend: b, configured: deps.configured[b] })),
    triton_metrics: deps.configured.tritonMetrics,
  }));

  tool('inference_models', {
    title: 'Models loaded',
    description: 'Models the server has loaded: vLLM /v1/models (base and LoRA adapters), Ollama /api/ps (with VRAM) and /api/tags, Triton repository index (with state).',
    schema: z.object({ backend }),
    invalid: 'backend is one of vllm, ollama, triton.',
  }, async ({ backend: b }) => {
    need(b);
    if (b === 'vllm') {
      const res = obj(await deps.json.vllm<unknown>('GET', '/v1/models'));
      const models = arr(res.data).slice(0, 100).map((x) => {
        const o = obj(x);
        return { id: str(o.id, 200), root: str(o.root, 300), parent: str(o.parent, 200) ?? null, max_model_len: num(o.max_model_len) };
      });
      return dataResult('vllm models', { backend: b, models });
    }
    if (b === 'ollama') {
      const ps = obj(await deps.json.ollama<unknown>('GET', '/api/ps'));
      const tags = obj(await deps.json.ollama<unknown>('GET', '/api/tags'));
      const loaded = arr(ps.models).slice(0, 100).map((x) => {
        const o = obj(x);
        const d = obj(o.details);
        return { name: str(o.name, 200), size_bytes: num(o.size), vram_bytes: num(o.size_vram), expires_at: str(o.expires_at, 40), parameters: str(d.parameter_size, 20), quantization: str(d.quantization_level, 20) };
      });
      return dataResult('ollama models', { backend: b, loaded, available: arr(tags.models).length });
    }
    const index = await deps.json.triton<unknown>('POST', '/v2/repository/index', { body: {} });
    const models = arr(index).slice(0, 200).map((x) => {
      const o = obj(x);
      return { name: str(o.name, 200), version: str(o.version, 20), state: str(o.state, 30), reason: str(o.reason, 300) };
    });
    return dataResult('triton models', { backend: b, models });
  });

  tool('inference_metrics', {
    title: 'Inference metrics',
    description: 'Queue depth, KV cache or GPU memory, GPU use and token counters, parsed from the server metrics (vLLM /metrics, Triton metrics port; Ollama: VRAM from /api/ps).',
    schema: z.object({ backend }),
    invalid: 'backend is one of vllm, ollama, triton.',
  }, async ({ backend: b }) => {
    need(b);
    if (b === 'ollama') {
      const ps = obj(await deps.json.ollama<unknown>('GET', '/api/ps'));
      const models = arr(ps.models).map(obj);
      return dataResult('ollama metrics', {
        backend: b, loaded_models: models.length,
        vram_bytes: models.reduce((s, m) => s + (num(m.size_vram) ?? 0), 0),
        size_bytes: models.reduce((s, m) => s + (num(m.size) ?? 0), 0),
        queue_depth: null, note: 'Ollama has no metrics endpoint or queue figure; this is what /api/ps reports.',
      });
    }
    const samples = await metrics(b);
    return dataResult(b + ' metrics', { backend: b, samples: samples.length, ...(b === 'vllm' ? vllmView(samples) : tritonView(samples)) });
  });

  tool('inference_errors', {
    title: 'Inference errors',
    description: 'Health, models that failed to load (out-of-memory reasons flagged), request failures and preemptions.',
    schema: z.object({ backend }),
    invalid: 'backend is one of vllm, ollama, triton.',
  }, async ({ backend: b }) => {
    need(b);
    if (b === 'vllm') {
      let healthy = true;
      try { await deps.text.vllm('GET', '/health'); } catch { healthy = false; }
      const view = healthy ? vllmView(await metrics('vllm')) : {};
      return dataResult('vllm errors', {
        backend: b, healthy,
        preemptions_total: view.preemptions_total ?? null,
        aborted: (obj(view.finished_by_reason).abort as number | undefined) ?? null,
        note: 'Many preemptions mean the KV cache is too small for the load: lower max_num_seqs or raise gpu_memory_utilization.',
      });
    }
    if (b === 'ollama') {
      let version: string | undefined;
      try { version = str(obj(await deps.json.ollama<unknown>('GET', '/api/version')).version, 30); } catch { version = undefined; }
      return dataResult('ollama errors', { backend: b, healthy: version !== undefined, version: version ?? null, note: 'Ollama reports load failures only in its own log (journalctl -u ollama).' });
    }
    let ready = true;
    try { await deps.text.triton('GET', '/v2/health/ready'); } catch { ready = false; }
    const index = await deps.json.triton<unknown>('POST', '/v2/repository/index', { body: {} });
    const failed = arr(index).map(obj).filter((o) => o.state === 'UNAVAILABLE' || (typeof o.reason === 'string' && o.reason !== '')).slice(0, 50).map((o) => ({
      name: str(o.name, 200), state: str(o.state, 30), reason: str(o.reason, 300), out_of_memory: typeof o.reason === 'string' && OOM.test(o.reason),
    }));
    const failures = deps.configured.tritonMetrics ? tritonView(await metrics('triton')).failures_by_model : {};
    return dataResult('triton errors', { backend: b, ready, failed_models: failed, out_of_memory: failed.some((f) => f.out_of_memory), failures_by_model: failures });
  });

  tool('inference_load_model', {
    title: 'Load a model',
    description: 'Load a model into memory (Ollama, Triton in explicit model-control mode) or a LoRA adapter (vLLM, needs adapter_path and VLLM_ALLOW_RUNTIME_LORA_UPDATING on the server). Requires approval.',
    schema: z.object({ backend, model, adapter_path: z.string().max(500).optional(), keep_alive: z.string().max(10).optional() }),
    invalid: 'backend and model are required; keep_alive is like 5m or 1h.',
  }, async ({ backend: b, model: m, adapter_path, keep_alive }) => {
    need(b);
    checkModel(m);
    if (adapter_path !== undefined && (!ADAPTER_PATH.test(adapter_path) || adapter_path.includes('..'))) throw new VendorError('adapter_path is a plain path or model id.');
    if (keep_alive !== undefined && !KEEP_ALIVE.test(keep_alive)) throw new VendorError('keep_alive is a number with s, m or h, like 5m.');
    return dataResult(b + ' model loaded', { backend: b, model: m, ...(await load(b, m, { adapter_path, keep_alive })) });
  });

  tool('inference_unload_model', {
    title: 'Unload a model',
    description: 'Unload a model (Ollama, Triton) or a LoRA adapter (vLLM) to free GPU memory. Requests to it fail until it is loaded again. Requires approval.',
    schema: z.object({ backend, model }),
    invalid: 'backend and model are required.',
  }, async ({ backend: b, model: m }) => {
    need(b);
    checkModel(m);
    return dataResult(b + ' model unloaded', { backend: b, model: m, ...(await unload(b, m)) });
  });

  tool('inference_restart', {
    title: 'Safe restart of a model',
    description: 'Wait for the queue to drain (up to drain_seconds), then unload and load the model again. Refused if the queue does not drain. During an open incident the daemon refuses it unless incident_override is true with a reason. Requires approval.',
    schema: z.object({
      backend, model,
      drain_seconds: z.number().int().min(5).max(MAX_DRAIN_SECONDS).default(60),
      adapter_path: z.string().max(500).optional(),
      accept_no_drain_check: z.boolean().default(false),
      incident_override: z.boolean().default(false),
      reason: z.string().max(300).optional(),
    }),
    invalid: 'backend and model are required; drain_seconds is 5-300.',
  }, async ({ backend: b, model: m, drain_seconds, adapter_path, accept_no_drain_check, incident_override, reason }) => {
    need(b);
    checkModel(m);
    if (incident_override && (reason === undefined || reason.trim().length < 3)) throw new VendorError('incident_override needs a reason, which goes on the record.');
    if (b === 'vllm' && adapter_path === undefined) {
      throw new VendorError('vLLM cannot restart its base model through its API. Drain it (inference_metrics shows running and waiting), then restart the process with its supervisor (k8s, docker or systemd). For a LoRA adapter give adapter_path.');
    }
    if (adapter_path !== undefined && (!ADAPTER_PATH.test(adapter_path) || adapter_path.includes('..'))) throw new VendorError('adapter_path is a plain path or model id.');
    let drained: boolean | 'unknown' = 'unknown';
    let depth = await queueDepth(b, m);
    if (depth === undefined) {
      if (!accept_no_drain_check) throw new VendorError(b + ' does not report a queue, so a drain cannot be checked. Set accept_no_drain_check: true to restart anyway (in-flight requests fail). Nothing was restarted.');
    } else {
      const deadline = deps.now() + drain_seconds * 1000;
      while (depth !== undefined && depth > 0 && deps.now() < deadline) {
        await deps.sleep(deps.pollMs);
        depth = await queueDepth(b, m);
      }
      if (depth !== undefined && depth > 0) {
        throw new VendorError('The queue did not drain in ' + drain_seconds + ' seconds (' + depth + ' request(s) still in flight or waiting). Nothing was restarted.');
      }
      drained = true;
    }
    const before = await unload(b, m);
    const after = await load(b, m, { adapter_path });
    return dataResult(b + ' model restarted', {
      backend: b, model: m, drained, unloaded: before, loaded: after,
      ...(incident_override ? { incident_override: true, reason: reason!.trim().slice(0, 300) } : {}),
    });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, SERVER_VERSION, (server) => registerInferenceTools(server, createInferenceDeps()));
}
