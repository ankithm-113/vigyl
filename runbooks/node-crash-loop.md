---
id: node-crash-loop
title: Node service in a crash loop
triggers: ["crashloopbackoff", "back-off restarting failed container", "exited with code 1", "uncaughtexception"]
owner: backend-team
service: api
---
# Node service in a crash loop

A Node.js deployment keeps restarting. The previous container's log almost always
says why: a missing environment variable, a failed migration or an unhandled
rejection at start-up.

Needs the Kubernetes MCP server. Change `api`, `prod` and the pod name (from step 1)
to your own.

1. [read] Which pods are restarting: `k8s_list_pods {"namespace":"prod","selector":"app=api"}`
2. [read] Recent events for the namespace: `k8s_events {"namespace":"prod"}`
3. [read] The crashed container's last log lines: `k8s_logs {"pod":"api-0","namespace":"prod","previous":true,"tail":200}`
4. [read] Rollout state: `k8s_rollout_status {"deployment":"api","namespace":"prod"}`
5. [write] Roll the deployment once the cause is fixed: `k8s_restart {"deployment":"api","namespace":"prod"}`
6. [read] Watch it settle: `k8s_rollout_status {"deployment":"api","namespace":"prod"}`

If the last good release is known, roll back with your deploy tool instead of
restarting: a restart runs the same broken image again.
