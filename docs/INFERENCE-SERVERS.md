# Inference servers: vLLM, Ollama, Triton

`vigyl-mcp-inference` reads what a model server is doing and, with approval,
loads, unloads or restarts a model. Every tool takes `backend` (`vllm`,
`ollama` or `triton`).

| Tool | Risk | What it does |
|---|---|---|
| `inference_backends` | read | which servers are configured |
| `inference_models` | read | models loaded: vLLM `/v1/models` (with LoRA adapters), Ollama `/api/ps` (with VRAM) and the count in `/api/tags`, Triton's repository index (with state) |
| `inference_metrics` | read | queue (running, waiting, pending), KV cache use, GPU use and memory per GPU, token counters, parsed from Prometheus text |
| `inference_errors` | read | health, models that failed to load (out-of-memory reasons flagged), failure and preemption counters |
| `inference_load_model` | write | load a model (Ollama, Triton) or a LoRA adapter (vLLM) |
| `inference_unload_model` | write | unload one, freeing GPU memory |
| `inference_restart` | write | drain, then unload and load again |

## The safe restart

1. Read the queue: vLLM running + waiting, Triton pending requests for that
   model. Poll every 2 seconds for up to `drain_seconds` (default 60, at most
   300). If the queue does not reach 0, nothing is restarted and the result
   says how many requests were still there.
2. Unload, then load the same model.

Limits, from the vendor docs ([AI-OPS-STATUS.md](AI-OPS-STATUS.md)):

- **vLLM** cannot restart its base model through its API. The tool refuses,
  and says to restart the process with its supervisor (the Kubernetes,
  Docker or systemd tools) once `inference_metrics` shows an empty queue. A
  LoRA adapter (give `adapter_path`) can be restarted.
- **Ollama** reports no queue, so a drain cannot be checked: the restart
  needs `accept_no_drain_check: true`, and in-flight requests fail.
- **Triton** load and unload need `--model-control-mode=explicit`.

**During an incident** the daemon refuses `inference_restart` unless the call
carries `incident_override: true` with a `reason`. The approver sees both in
the approval, and the result repeats them for the record.

## Metrics

vLLM's `/metrics` (`vllm:kv_cache_usage_perc`, `vllm:num_requests_*`,
`vllm:num_preemptions`): many preemptions mean the KV cache is too small for
the load. vLLM does not export GPU utilisation; read it from DCGM. Triton
serves metrics on its own port: set `TRITON_METRICS_URL` (8002 by default).
Ollama has no metrics endpoint.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "inference",
      "command": "vigyl-mcp-inference",
      "env": {
        "VLLM_URL": "http://10.0.0.20:8000",
        "VLLM_API_KEY": "${VLLM_API_KEY}",
        "OLLAMA_URL": "http://127.0.0.1:11434",
        "TRITON_URL": "https://triton.internal.example",
        "TRITON_METRICS_URL": "https://triton.internal.example:8002",
        "INFERENCE_ALLOW_PRIVATE_HTTP": "true"
      }
    }
  ]
}
```

URLs must be https; plain http only with `INFERENCE_ALLOW_PRIVATE_HTTP=true`
and a private IP address (127.0.0.1 counts). Model names are checked before
anything is sent.

## Not proven yet

Tested against fakes built from the documented shapes only.
