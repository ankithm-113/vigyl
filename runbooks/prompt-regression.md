---
id: prompt-regression
title: Prompt or model regression
triggers: ["rollout regression", "quality score dropped", "thumbs down rate", "refusal rate", "eval score dropped"]
owner: ml-team
service: ai-app
---
# Prompt or model regression

Answers got worse after a new prompt or model went out: more thumbs down, a
lower eval score, more refusals or more errors. Compare the new version with
the old one first; the roll back is one approval.

Needs llm_apps (feature 184), the aigateway MCP server (LiteLLM) and the
vigyl self server. Change `chat` to your model group. Steps 5 to 8 send
a chat command to this daemon through vigyl_run_request, so each asks first,
although the command itself only reads.

1. [read] The routing weights of the model group now: `aigateway_models {"model_group":"chat"}`
2. [read] The fallback order, in case the fallback is what changed: `aigateway_failover {"backend":"litellm","model_group":"chat"}`
3. [read] Is the gateway itself healthy: `aigateway_health {"backend":"litellm"}`
4. [read] Open incidents this may belong to: `vigyl_incidents {}`
5. [write] Cost, errors, refusals and quality per app, last hour and day: `vigyl_run_request {"request":"/llmapps"}`
6. [write] Where the current rollout stands, with its log: `vigyl_run_request {"request":"/rollout status"}`
7. [write] Propose the roll back to the weights from before the rollout (it waits for its own tap): `vigyl_run_request {"request":"/rollout abort"}`
8. [write] Check quality and refusals are back to where they were: `vigyl_run_request {"request":"/llmapps"}`

Afterwards: add the failing examples to your eval set before the next rollout.
