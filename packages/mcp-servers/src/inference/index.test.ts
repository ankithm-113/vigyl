import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, createInferenceDeps, registerInferenceTools } from './index';
import { parseLine, parsePromText, sum } from './prom-text';

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
const KEY = fakeSecret('vllm');
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

const prom = (lines: string[]): FakeRoute => ({ raw: lines.join(NL) + NL, headers: { 'content-type': 'text/plain' } });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = {}) {
  const fake = await startFake('', replies);
  servers.push(fake);
  let clock = 0;
  const sleeps: number[] = [];
  const hooks = { baseUrl: fake.baseUrl };
  const deps = createInferenceDeps(
    { VLLM_URL: 'http://10.1.0.2:8000', VLLM_API_KEY: KEY, OLLAMA_URL: 'http://127.0.0.1:11434', TRITON_URL: 'https://triton.example', TRITON_METRICS_URL: 'https://triton.example:8002', INFERENCE_ALLOW_PRIVATE_HTTP: 'true', ...env },
    { vllm: hooks, ollama: hooks, triton: hooks, tritonMetrics: hooks, now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; }, pollMs: 2000 },
  );
  const tools = captureTools((server) => registerInferenceTools(server, deps), seen);
  return { fake, sleeps, tools, call: (n: string, args: unknown) => tools.get(n)!.call(args) };
}

describe('Prometheus text parser', () => {
  it('reads names, labels with escapes, and special values; skips comments and bad lines', () => {
    const text = [
      '# HELP vllm:num_requests_running Number of requests running',
      '# TYPE vllm:num_requests_running gauge',
      'vllm:num_requests_running{model_name="m1"} 3',
      'vllm:num_requests_running{model_name="m2"} 2 1700000000',
      'odd{path="a' + BS + '"b",x="1' + BS + 'n2"} 4.5',
      'nan_metric NaN',
      'broken{label=unquoted} 1',
      'no_value',
    ].join(NL);
    const samples = parsePromText(text);
    assert.equal(sum(samples, 'vllm:num_requests_running'), 5);
    assert.equal(sum(samples, 'vllm:num_requests_running', { model_name: 'm2' }), 2);
    const odd = parseLine('odd{path="a' + BS + '"b",x="1' + BS + 'n2"} 4.5')!;
    assert.equal(odd.labels.path, 'a"b');
    assert.equal(odd.labels.x, '1' + NL + '2');
    assert.equal(samples.find((s) => s.name === 'broken'), undefined);
    assert.equal(sum(samples, 'nan_metric'), undefined);
  });
});

describe('inference server', () => {
  it('declares a risk for every tool: load, unload and restart are writes', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    for (const n of ['inference_load_model', 'inference_unload_model', 'inference_restart']) assert.equal(TOOL_RISKS[n], 'write', n);
  });

  it('vLLM metrics: queue, KV cache (either name), preemptions; the key is a header', async () => {
    const { fake, call } = await setup([prom([
      'vllm:num_requests_running{model_name="m"} 4',
      'vllm:num_requests_waiting{model_name="m"} 7',
      'vllm:kv_cache_usage_perc{model_name="m"} 0.82',
      'vllm:num_preemptions_total{model_name="m"} 12',
      'vllm:request_success_total{finished_reason="stop"} 100',
      'vllm:request_success_total{finished_reason="abort"} 3',
    ])]);
    const data = payload(await call('inference_metrics', { backend: 'vllm' }));
    assert.equal(data.running, 4);
    assert.equal(data.waiting, 7);
    assert.equal(data.kv_cache_usage, 0.82);
    assert.equal(data.preemptions_total, 12);
    assert.equal(data.finished_by_reason.abort, 3);
    assert.equal(fake.requests[0]!.headers.authorization, 'Bearer ' + KEY);
    assert.equal(fake.requests[0]!.path, '/metrics');
  });

  it('Triton metrics per GPU and errors with out-of-memory flagged', async () => {
    const { call } = await setup([
      prom(['nv_gpu_utilization{gpu_uuid="GPU-1"} 0.9', 'nv_gpu_memory_used_bytes{gpu_uuid="GPU-1"} 7000', 'nv_gpu_memory_total_bytes{gpu_uuid="GPU-1"} 8000', 'nv_inference_pending_request_count{model="resnet",version="1"} 2']),
      { raw: '' },
      { body: [{ name: 'resnet', version: '1', state: 'READY' }, { name: 'llama', version: '1', state: 'UNAVAILABLE', reason: 'CUDA error: out of memory' }] },
      prom(['nv_inference_request_failure{model="llama",reason="OTHER"} 5']),
    ]);
    const m = payload(await call('inference_metrics', { backend: 'triton' }));
    assert.equal(m.gpus[0].memory_used_ratio, 0.875);
    assert.equal(m.pending_requests, 2);
    const e = payload(await call('inference_errors', { backend: 'triton' }));
    assert.equal(e.ready, true);
    assert.equal(e.out_of_memory, true);
    assert.equal(e.failed_models[0].name, 'llama');
    assert.equal(e.failures_by_model.llama, 5);
  });

  it('Ollama load and unload use keep_alive; models come from /api/ps', async () => {
    const { fake, call } = await setup([
      { body: { models: [{ name: 'llama3.2:3b', size: 3000, size_vram: 2500, details: { parameter_size: '3B' } }] } },
      { body: { models: [{}, {}, {}] } },
      { body: { done: true, done_reason: 'load' } },
      { body: { done: true, done_reason: 'unload' } },
    ]);
    const models = payload(await call('inference_models', { backend: 'ollama' }));
    assert.equal(models.loaded[0].vram_bytes, 2500);
    assert.equal(models.available, 3);
    assert.equal(payload(await call('inference_load_model', { backend: 'ollama', model: 'llama3.2:3b' })).loaded, true);
    assert.equal(payload(await call('inference_unload_model', { backend: 'ollama', model: 'llama3.2:3b' })).unloaded, true);
    assert.deepEqual(JSON.parse(fake.requests[2]!.body), { model: 'llama3.2:3b', keep_alive: '5m', stream: false });
    assert.deepEqual(JSON.parse(fake.requests[3]!.body), { model: 'llama3.2:3b', keep_alive: 0, stream: false });
  });

  it('a restart waits for the queue to drain, then unloads and loads', async () => {
    const { fake, sleeps, call } = await setup([
      prom(['nv_inference_pending_request_count{model="resnet"} 3']),
      prom(['nv_inference_pending_request_count{model="resnet"} 1']),
      prom(['nv_inference_pending_request_count{model="resnet"} 0']),
      { body: {} },
      { body: {} },
    ]);
    const data = payload(await call('inference_restart', { backend: 'triton', model: 'resnet', drain_seconds: 30 }));
    assert.equal(data.drained, true);
    assert.deepEqual(sleeps, [2000, 2000]);
    assert.deepEqual(fake.requests.slice(3).map((r) => r.path), ['/v2/repository/models/resnet/unload', '/v2/repository/models/resnet/load']);
  });

  it('a restart is refused, with nothing changed, when the queue does not drain', async () => {
    const busy = prom(['vllm:num_requests_running 2', 'vllm:num_requests_waiting 5']);
    const { fake, call } = await setup(new Array(10).fill(busy));
    const text = errorText(await call('inference_restart', { backend: 'vllm', model: 'my-adapter', adapter_path: '/adapters/my', drain_seconds: 5 }));
    assert.match(text, /did not drain in 5 seconds .7 request/);
    assert.ok(fake.requests.every((r) => r.path === '/metrics'));
  });

  it('refuses a base-model vLLM restart, an Ollama restart without accept_no_drain_check, and an override without a reason', async () => {
    const { fake, call } = await setup();
    assert.match(errorText(await call('inference_restart', { backend: 'vllm', model: 'meta-llama/Llama-3.1-8B' })), /supervisor/);
    assert.match(errorText(await call('inference_restart', { backend: 'ollama', model: 'llama3' })), /accept_no_drain_check/);
    assert.match(errorText(await call('inference_restart', { backend: 'triton', model: 'resnet', incident_override: true })), /needs a reason/);
    assert.equal(fake.requests.length, 0);
  });

  it('an incident override is repeated in the result', async () => {
    const { call } = await setup([{ body: { done: true } }, { body: { done: true } }]);
    const data = payload(await call('inference_restart', { backend: 'ollama', model: 'llama3', accept_no_drain_check: true, incident_override: true, reason: 'model wedged, cause of SEV2' }));
    assert.equal(data.incident_override, true);
    assert.equal(data.drained, 'unknown');
  });

  it('checks model names and http rules before sending', async () => {
    const { fake, call } = await setup([], { INFERENCE_ALLOW_PRIVATE_HTTP: 'false' });
    assert.match(errorText(await call('inference_load_model', { backend: 'triton', model: '../../etc' })), /model is letters/);
    assert.match(errorText(await call('inference_models', { backend: 'vllm' })), /VLLM_URL must use https/);
    assert.equal(fake.requests.length, 0);
    const empty = captureTools((server) => registerInferenceTools(server, createInferenceDeps({})), seen);
    assert.equal(errorText(await empty.get('inference_models')!.call({ backend: 'triton' })), 'TRITON_URL is not set.');
  });

  it('never puts the key in any result', () => {
    assert.ok(seen.length > 8);
    for (const text of seen) assert.equal(text.includes(KEY), false);
  });
});
