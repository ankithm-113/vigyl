---
id: stuck-agent-loop
title: AI agent stuck in a loop
triggers: ["agent loop", "max iterations reached", "recursion limit", "same tool call repeated", "agent stuck"]
owner: platform-team
service: ai-agent
---
# AI agent stuck in a loop

An agent keeps calling the same tool or the same model with no progress. Each
turn costs tokens, and a loop that writes can repeat the write. Find the key it
spends through and slow it down before you restart anything.

Needs the aigateway MCP server (LiteLLM). Change `agent` to your agent's unit
name, and put the hashed key id from step 1 into steps 5 and 7.

1. [read] Which keys are spending, and how fast: `aigateway_keys {"backend":"litellm"}`
2. [read] Which keys are close to their budget: `aigateway_budgets {"backend":"litellm"}`
3. [read] The agent's last log lines (look for the repeated call): `journalctl -u agent --since -15min --no-pager -n 200`
4. [read] Is the agent process still running, and for how long: `systemctl status agent --no-pager`
5. [write] Slow the agent's key to 5 requests a minute while you look: `aigateway_set_rate_limit {"backend":"litellm","key_id":"KEY_ID_FROM_STEP_1","rpm":5}`
6. [write] Restart the agent, which clears its in-memory loop: `systemctl restart agent`
7. [destructive] If it loops again at once, revoke its key (every app using it stops): `aigateway_revoke_key {"backend":"litellm","key_id":"KEY_ID_FROM_STEP_1","confirm":"KEY_ID_FROM_STEP_1"}`
8. [read] Check the spend has flattened: `aigateway_budgets {"backend":"litellm"}`

Afterwards: give the agent a step limit and a per-run budget, and raise the
key's rate limit back with aigateway_set_rate_limit.
