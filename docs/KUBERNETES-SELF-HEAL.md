# Kubernetes self-heal playbooks

Vigyl can look at a namespace, recognise five failures Kubernetes reports by
name, and walk a short, fixed playbook for each. It reads freely. Anything that
changes the cluster asks you first, every time.

It needs the Kubernetes MCP server (`vigyl-mcp-kubernetes`) in `mcp_servers`.
Without it, `/k8s heal` answers that the Kubernetes tools are not connected.

## Run one

From Telegram, the app, Slack or the dashboard terminal:

```
/k8s heal <namespace> [deployment]
```

Vigyl lists the pods (`k8s_list_pods`), reads the namespace's events
(`k8s_events`), picks the first unhealthy pod a playbook fits and runs it. Other
unhealthy pods are named in the report; run `/k8s heal <namespace> <deployment>`
for each. It counts as one command.

## The playbooks

| Playbook | Matches | Reads | Proposes (asks first) |
|---|---|---|---|
| `oomkilled` | last termination `OOMKilled` | previous container log | `k8s_patch_limits`: memory limit +25% (`memory_increase_percent`), then reads the rollout status |
| `crashloop` | waiting `CrashLoopBackOff` | previous container log, pod events | nothing: it reports the evidence |
| `imagepull` | waiting `ImagePullBackOff` or `ErrImagePull` | pod events, `k8s_describe` | nothing: check the tag and the pull secret |
| `pvc-pending` | phase `Pending` with an unbound PersistentVolumeClaim event | `k8s_describe`, pod events | nothing: Vigyl does not create volumes |
| `readiness` | a `Readiness probe failed` event | `k8s_describe`, current log | `k8s_restart` (a rolling restart), then reads the rollout status |

OOMKilled is checked before CrashLoopBackOff, because a pod killed for memory is
usually also in a crash loop and the memory limit is the better diagnosis.

For a crash loop the fix is usually in the code. Vigyl does not touch a crashing
app on its own: if the code is in this workspace, ask Vigyl to run the failing
command here, and the normal self-heal path proposes a patch.

## The rules

- **Reads run directly**, through the MCP hub, only when the approval gate agrees
  the tool is read-only. A step marked "read" whose tool is not read-only, or
  whose arguments mention one of your `hitl.require_for` words, asks like a write.
- **Every write asks.** It goes to the same approval store as any other tool
  call, with Approve and Deny buttons. If you deny it, or nobody answers before
  `hitl.timeout_seconds`, the playbook stops there and says so.
- **At most 3 write attempts per incident** (the self-heal hard limit), counting
  denied and unanswered ones. An incident is a namespace, deployment and
  playbook; it is forgotten an hour after its last activity.
- **Never destructive.** No playbook calls `k8s_apply`, `k8s_delete_pod` or any
  tool a server declares destructive, whatever a playbook says.
- **No guessing.** The deployment comes from the pod name (`api-7d9f8b6c5d-x2k4q`
  is deployment `api`) or from the command. If it cannot be known, the write is
  skipped and the report tells you to name it.

## The monitor hook (off by default)

```json
{
  "kubernetes": {
    "playbooks": {
      "enabled": true,
      "namespaces": ["prod"],
      "memory_increase_percent": 25
    }
  }
}
```

On the health interval (`monitor.interval_seconds`) Vigyl lists the pods in each
namespace. For a new incident it sends one question, "Start the oomkilled
playbook?", to the app (an alert), to your private Telegram chats (with buttons)
and to Slack's notify channel (text). Nothing but reads runs until someone
approves; after that, each write in the playbook asks again. An incident is
asked about at most once an hour, and not again while a question is open.

The question has no owner, so any of your authorized Telegram chats or paired
devices may answer it. An API key never can.
