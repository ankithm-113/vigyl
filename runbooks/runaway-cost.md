---
id: runaway-cost
title: Runaway model spend
triggers: ["llm cost spike", "budget exceeded", "max budget reached", "spend alert", "token usage spike"]
owner: platform-team
service: ai-gateway
---
# Runaway model spend

Model spend jumped: a loop, a retry storm, a leaked key, or a release that
sends far more tokens per call. Find who is spending before you cut anyone
off; a budget or rate limit is gentler than a revoke.

Needs the aigateway MCP server (LiteLLM). Put the hashed key id from step 1
into steps 5 to 7. Change `chat` to your model group.

1. [read] Spend, budget and limits per key (masked): `aigateway_keys {"backend":"litellm"}`
2. [read] Keys at 90% of their budget or over: `aigateway_budgets {"backend":"litellm"}`
3. [read] Which deployments the spend goes to, and their weights: `aigateway_models {"model_group":"chat"}`
4. [read] Is a fallback to a dearer model taking the traffic: `aigateway_failover {"backend":"litellm","model_group":"chat"}`
5. [write] Cap the key that spends: `aigateway_set_budget {"backend":"litellm","key_id":"KEY_ID_FROM_STEP_1","max_budget":50,"budget_duration":"1d"}`
6. [write] Slow it down too: `aigateway_set_rate_limit {"backend":"litellm","key_id":"KEY_ID_FROM_STEP_1","rpm":30}`
7. [destructive] A key that leaked or keeps spending: revoke it (every app using it stops): `aigateway_revoke_key {"backend":"litellm","key_id":"KEY_ID_FROM_STEP_1","confirm":"KEY_ID_FROM_STEP_1"}`
8. [read] Check the spend has stopped climbing: `aigateway_budgets {"backend":"litellm"}`

Afterwards: give every key a budget, and set llm_apps.min_hourly_usd and
spike_ratio so the next spike pages you early.
