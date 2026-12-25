# AI operations: what the vendor APIs say (checked 2026-12-25)

Part 3 features 184-189 were written from background knowledge. Before
building, each API below was read in its official docs or source. Where the
roadmap and the docs differ, the docs win. Anything not confirmed is listed
at the end; treat those parts as untested against a real service.

| Product | Version seen | What Vigyl uses | Source |
|---|---|---|---|
| Pinecone | API `2026-10` current | `X-Pinecone-Api-Version: 2025-10` **pinned**: 2026-10 moved `dimension`, `metric` and `spec` under `schema.fields` and `deployment`. `GET /indexes`, `GET /indexes/{name}` (`host`, `status.ready`, `status.state`, `deletion_protection`), `DELETE /indexes/{name}` (403 with protection on), `GET`/`POST /indexes/{name}/backups` (`backup_id`, `status`, `created_at`, `size_bytes`, `record_count`), data plane `POST /describe_index_stats` and `POST /query {vector, topK}` | https://docs.pinecone.io/reference/api/versioning, https://docs.pinecone.io/reference/api/2025-10/control-plane/describe_index |
| Qdrant | v1.21.0 | `GET /collections`, `GET /collections/{name}` (`status` green/yellow/grey/red, `optimizer_status`, `points_count`, `indexed_vectors_count`, `segments_count`, `config.params.vectors`), `POST /points/scroll`, `POST /points/query` (since v1.10; `/points/search` is deprecated and not used), `GET`/`POST /collections/{name}/snapshots`, `DELETE /collections/{name}`; header `api-key` | https://api.qdrant.tech/api-reference/collections/get-collection, https://qdrant.tech/documentation/concepts/snapshots/ |
| Weaviate | v1.41.3 | `GET /v1/schema`, `GET /v1/nodes?output=verbose` (shard `objectCount`, `vectorIndexingStatus`, `vectorQueueLength`), `POST /v1/graphql`, `GET /v1/backups/{backend}` (list, since v1.27), `POST /v1/backups/{backend} {id, include}`, `DELETE /v1/schema/{class}`; `Authorization: Bearer` | https://docs.weaviate.io/deploy/configuration/nodes, https://docs.weaviate.io/deploy/configuration/backups |
| pgvector | v1.0.0 | type `vector`, access methods `hnsw` and `ivfflat`, operator `<->` (L2) for the probe | https://github.com/pgvector/pgvector |
| vLLM | v0.35.0 | `/metrics`: `vllm:num_requests_running`, `vllm:num_requests_waiting`, `vllm:kv_cache_usage_perc` (current; `gpu_cache_usage_perc` read only as a fallback for old servers), `vllm:num_preemptions`, `vllm:request_success` by `finished_reason`; `/health`, `/v1/models`; `/v1/load_lora_adapter {lora_name, lora_path}` and `/v1/unload_lora_adapter {lora_name}` (need `VLLM_ALLOW_RUNTIME_LORA_UPDATING=True`). No API restarts or swaps the base model | https://docs.vllm.ai/en/latest/usage/metrics.html, https://docs.vllm.ai/en/latest/features/lora.html |
| Ollama | v0.40.26 | `GET /api/ps` (`name`, `size`, `size_vram`, `expires_at`, `details`), `GET /api/tags`, `GET /api/version`, load with `POST /api/generate {model}` and unload with `keep_alive: 0`. There is no `/metrics` endpoint and no queue figure | https://docs.ollama.com/api/ps, https://docs.ollama.com/faq |
| Triton | v2.76.0 | `GET /v2/health/ready`, `POST /v2/repository/index`, `POST /v2/repository/models/{name}/load` and `/unload` (need `--model-control-mode=explicit`); metrics on port 8002: `nv_gpu_utilization`, `nv_gpu_memory_used_bytes`, `nv_gpu_memory_total_bytes`, `nv_inference_pending_request_count`, `nv_inference_request_failure`, `nv_inference_queue_duration_us` (cumulative) | Triton docs: protocol/extension_model_repository.md, user_guide/model_management.md, user_guide/metrics.md |
| LiteLLM proxy | v1.115.0 | `GET /key/list?return_full_object=true`, `POST /key/update {key, max_budget, budget_duration, rpm_limit, tpm_limit}`, `POST /key/delete {keys}`, `GET /budget/list`, `GET /model/info` (`model_info.id`, `litellm_params.weight`), `PATCH /model/{id}/update`, `GET /health/readiness`; fallbacks with `GET /fallback/{model}` and `POST /fallback {model, fallback_models, fallback_type}` (need `STORE_MODEL_IN_DB=True`). `/health` is not called: it sends a real, paid request to every model | https://docs.litellm.ai/docs/proxy/virtual_keys, https://docs.litellm.ai/docs/proxy/fallback_management, https://docs.litellm.ai/docs/proxy/model_management |
| Portkey | Admin API | `GET /api-keys`, `DELETE /api-keys/{id}`, `GET /providers` and `PUT /providers/{slug}` (`usage_limits`, `rate_limits`; `/virtual-keys` is deprecated), `GET /configs`, `GET`/`PUT /configs/{slug}` (`strategy.mode: fallback`, ordered `targets`); header `x-portkey-api-key` | https://portkey.ai/docs/api-reference/admin-api/introduction, https://portkey.ai/docs/product/ai-gateway/fallbacks |
| OpenTelemetry GenAI | conventions: Development (`error.type` Stable); now in `semantic-conventions-genai` v0.1.0 | `gen_ai.provider.name` (`gen_ai.system` read as a fallback; deprecated), `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.operation.name`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons`, `error.type`; opt-in content `gen_ai.input.messages`, `gen_ai.output.messages`. OTLP/HTTP JSON at `/v1/traces`: `intValue` and `*UnixNano` are decimal strings, `doubleValue` a number | https://github.com/open-telemetry/semantic-conventions-genai, https://opentelemetry.io/docs/specs/otlp/ |

### Provider cost APIs (checked 2026-12-25)

| Product | What Vigyl uses | Source |
|---|---|---|
| OpenAI Costs API | `GET https://api.openai.com/v1/organization/costs`, `Authorization: Bearer <Admin key>`, `start_time` (Unix seconds), `bucket_width=1d`, `limit`, `page` = the previous `next_page`; `data[].start_time`, `data[].results[].amount.value` (number) and `.currency` (`usd`); `has_more`, `next_page` | https://developers.openai.com/api/reference (organization usage; platform.openai.com/docs/api-reference/usage redirects there) |
| Anthropic Cost Report | `GET https://api.anthropic.com/v1/organizations/cost_report`, `x-api-key: <Admin key>` (`sk-ant-admin...`), `anthropic-version: 2026-10-21`, `starting_at` (RFC 3339), `bucket_width=1d` (the only value), `limit` (max 31), `page`; `data[].starting_at`, `data[].results[].amount` as a decimal **string in cents** ("123.45" USD is $1.23), `currency` `USD`; `has_more`, `next_page` | https://platform.claude.com/docs/en/api/usage-cost-api, .../admin-api/usage-cost/get-cost-report |

Not polled: the token usage endpoints (`/v1/organization/usage/completions`,
`/v1/organizations/usage_report/messages`); spend is what the baseline needs.

## Where the roadmap and the docs differ

- **Inference restarts.** The roadmap asks for "safe restarts". vLLM has no
  API to restart its base model, so `inference_restart` refuses for vLLM
  unless it is a LoRA adapter, and says to restart the process with its
  supervisor after a drain. Ollama reports no queue, so a drain cannot be
  checked there; the restart needs `accept_no_drain_check: true`.
- **Portkey virtual keys** are now providers; Vigyl uses `/providers`.
- **LiteLLM failover** is read and changed per model group with `/fallback`,
  which needs `STORE_MODEL_IN_DB=True` on the proxy.

## Not verified

- The OpenAI costs section was read partly from summaries: that `/v1/organization/costs`
  accepts only `bucket_width=1d`, and that `amount.value` is in US dollars (the
  docs show `"currency": "usd"` but do not say so). Vigyl keeps only results whose
  currency is `usd`.
- Anthropic now calls the cost report "legacy" and points new integrations to
  `GET /v1/organizations/analytics/cost` (beta). Vigyl uses the documented cost
  report; no sunset date is given. Its reference examples show
  `Authorization: Bearer` while the guide uses `x-api-key`; Vigyl sends `x-api-key`.
- Neither vendor states a numeric rate limit; Anthropic says polling once a
  minute is fine. Vigyl polls once an hour by default.
- None of this was called against a live account.

- Whether Pinecone index hosts are always under `pinecone.io` (private
  endpoints were not checked). Vigyl sends the key only to `*.pinecone.io`
  and refuses any other host, so a private endpoint fails closed.
- The exact `_total` suffixes vLLM's Prometheus counters carry (the docs give
  base names). Vigyl reads `vllm:num_preemptions_total` and then
  `vllm:num_preemptions`, and `vllm:request_success_total`.
- The full field list of LiteLLM's key update model (`max_budget`,
  `rpm_limit`, `tpm_limit` and `budget_duration` appear in its request types).
- Whether Triton's repository index answers in NONE model-control mode.
- The quality attributes: there is no settled OpenTelemetry attribute for a
  thumbs up or down. Vigyl reads `gen_ai.evaluation.score.value` (0 to 1),
  `vigyl.quality.score`, `app.quality.score`, and `app.feedback` /
  `user.feedback` (`up`/`down`), and ignores anything else.
- Provider usage APIs (OpenAI and Anthropic organisation cost reports) were
  not built: the OTLP receiver is the only input for feature 184.

None of the six features was run against a live service in this build; the
tests use fakes built from the shapes above.
