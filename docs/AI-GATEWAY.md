# AI gateways: LiteLLM proxy and Portkey

`vigyl-mcp-aigateway` reads and changes keys, budgets, rate limits and the
failover order of an AI gateway. Most tools take `backend` (`litellm` or
`portkey`).

| Tool | Risk | What it does |
|---|---|---|
| `aigateway_backends` | read | which gateways are configured |
| `aigateway_keys` | read | keys, **masked** to their last four characters, with alias, spend, budget, limits, blocked state |
| `aigateway_budgets` | read | LiteLLM budgets and the keys at 90% of theirs; Portkey provider credit limits |
| `aigateway_health` | read | LiteLLM readiness (database, cache, version) and deployments per model group; Portkey provider states |
| `aigateway_failover` | read | LiteLLM fallbacks of one model group; a Portkey fallback config's target order |
| `aigateway_models` | read | LiteLLM deployments per model group with routing weights |
| `aigateway_set_budget` | write | a key's max budget (and budget period) |
| `aigateway_set_rate_limit` | write | a key's requests and tokens per minute |
| `aigateway_set_failover` | write | the fallback order; the result names the previous order |
| `aigateway_set_weights` | write | LiteLLM routing weights in one model group (model rollouts); returns the previous weights |
| `aigateway_revoke_key` | destructive | delete a key; every app using it stops. `confirm` must repeat the id |

## Keys are never shown

- A key is shown as `****` plus its last four characters.
- A deployment's provider credential (`litellm_params.api_key`) and URL are
  never read into a result.
- LiteLLM keys are addressed by their **hashed** id (64 hex characters, the
  `key_id` that `aigateway_keys` lists), which LiteLLM's own API takes in
  place of the key. A tool given something that is not a hashed id refuses
  before sending.

## Notes per gateway

- **LiteLLM** (`LITELLM_URL`, `LITELLM_MASTER_KEY`). `aigateway_health` does
  not call `/health`: that sends a real, paid request to every model. Failover
  uses `/fallback`, which needs `STORE_MODEL_IN_DB=True` on the proxy.
  Weights are changed with `PATCH /model/{id}/update`; a change that would
  leave every deployment of a group at weight 0 is refused.
- **Portkey** (`PORTKEY_API_KEY`, an admin or workspace API key). Provider
  credentials (formerly virtual keys) are read from `/providers`. Only a
  config whose strategy is `fallback` can be reordered, and the new order must
  list every current target exactly once.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "aigateway",
      "command": "vigyl-mcp-aigateway",
      "env": {
        "LITELLM_URL": "https://litellm.internal.example",
        "LITELLM_MASTER_KEY": "${LITELLM_MASTER_KEY}",
        "PORTKEY_API_KEY": "${PORTKEY_API_KEY}"
      }
    }
  ]
}
```

`LITELLM_URL` must be https, or plain http to a private IP with
`LITELLM_ALLOW_PRIVATE_HTTP=true`. The runaway-cost and stuck-agent-loop
runbooks use these tools.

## Not proven yet

Tested against fakes built from the documented shapes only
([AI-OPS-STATUS.md](AI-OPS-STATUS.md) lists what was not confirmed).
