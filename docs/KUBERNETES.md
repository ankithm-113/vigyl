# Kubernetes

`vigyl-mcp-kubernetes` lets Vigyl look at your cluster (pods, logs, events,
rollouts) and, with your approval, scale, restart, raise a container's limits,
apply a manifest or delete a pod. It runs the `kubectl` already on the daemon's
machine, so every kubeconfig sign-in that works in your terminal works here
too, including the EKS, GKE and AKS exec plugins. It has no dependencies, and
it has not yet been tested against a real cluster.

## Tools

| Tool | Risk | Does |
|---|---|---|
| `k8s_list_pods` | read | Pods with phase, ready containers, restarts, waiting reason and last termination reason (`OOMKilled`, `Error`); optional label selector |
| `k8s_describe` | read | `kubectl describe` for one pod, deployment or service |
| `k8s_logs` | read | The last lines of a pod log (default 200, max 2000), one container, or `previous` for the crashed one |
| `k8s_events` | read | Recent events, newest first, optionally for one object |
| `k8s_rollout_status` | read | Waits up to 25 seconds for a deployment rollout |
| `k8s_scale` | write | A deployment to 0-100 replicas |
| `k8s_restart` | write | `kubectl rollout restart` of a deployment |
| `k8s_patch_limits` | write | Raises one container's memory and/or cpu limit by 1-100 percent (a strategic-merge patch). It never adds a limit that is not there |
| `k8s_apply` | destructive | Applies one object. A server-side dry run goes first and is in the result; cluster-scoped kinds are refused (below) |
| `k8s_delete_pod` | destructive | Deletes one pod; its controller usually starts a replacement |

Only the read tools run without a person. Every write and destructive tool is
on the daemon's always-approve list as well, so it asks even if a server were
to claim otherwise.

How it calls kubectl:

- `execFile` with an argument array, never a shell. The manifest for
  `k8s_apply` goes on stdin (`--filename=-`), never into an argument.
- Every name, namespace and container is checked against Kubernetes naming
  rules before kubectl runs, so nothing sent to a tool can start with `-` and
  turn into a flag. Values are passed as `--flag=value`, and names come after
  `--`.
- One 30-second budget per tool call (the daemon stops a tool at 35), an 8 MB
  output cap, and logs trimmed to their newest 20 KB.
- Logs, events, describe output and kubectl's errors are fenced as untrusted
  data: a log line saying "ignore previous instructions" is data.
- `k8s_apply` reports the object's kind, name and namespace, never its
  contents, since a manifest can hold a secret.

`k8s_apply` refuses `Namespace`, `ClusterRole`, `ClusterRoleBinding`,
`CustomResourceDefinition`, `PersistentVolume`, `StorageClass`, webhook
configurations and other cluster-scoped kinds, and any object the dry run
shows without a namespace. Set `KUBE_ALLOW_CLUSTER_SCOPED=1` in the server's
environment to allow them. A manifest with more than one object is refused:
apply them one at a time, so each is approved on its own.

## Setup

```json
{
  "mcp_servers": [
    {
      "name": "kubernetes",
      "command": "vigyl-mcp-kubernetes",
      "env": {
        "KUBECONFIG": "${KUBECONFIG}",
        "KUBE_CONTEXT": "${KUBE_CONTEXT}",
        "KUBE_NAMESPACE": "${KUBE_NAMESPACE}"
      }
    }
  ]
}
```

| Variable | Meaning |
|---|---|
| `KUBECONFIG` | Optional. One file, passed as `--kubeconfig`. A list of files is left to kubectl. Without it kubectl uses `~/.kube/config` |
| `KUBE_CONTEXT` | Optional. Passed as `--context` |
| `KUBE_NAMESPACE` | Optional. The namespace when a call names none; `default` if unset |
| `KUBE_ALLOW_CLUSTER_SCOPED` | `1` lets `k8s_apply` create cluster-scoped objects. Leave it unset |

`kubectl` must be on the daemon's `PATH`. A bad `KUBE_NAMESPACE` or
`KUBE_CONTEXT` stops the server at start.

## Least privilege

Give Vigyl a kubeconfig of its own for a ServiceAccount, not your admin
context. Start read-only; add the second role only if you want the write
tools.

Read only. A ClusterRole holds the rules; a RoleBinding grants them in one
namespace (repeat it per namespace, or use a ClusterRoleBinding to read every
namespace):

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: vigyl
  namespace: shop
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: vigyl-read
rules:
  - apiGroups: [""]
    resources: ["pods", "pods/log", "services", "events"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["apps"]
    resources: ["deployments", "replicasets"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["events.k8s.io"]
    resources: ["events"]
    verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: vigyl-read
  namespace: shop
subjects:
  - kind: ServiceAccount
    name: vigyl
    namespace: shop
roleRef:
  kind: ClusterRole
  name: vigyl-read
  apiGroup: rbac.authorization.k8s.io
```

No `secrets`, no `configmaps`, no `pods/exec`: no tool needs them.

Restart, scale and limit raises, as a separate Role in the same namespace
(each call is still approved in Vigyl):

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: vigyl-operate
  namespace: shop
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "patch"]            # k8s_restart, k8s_patch_limits
  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    verbs: ["get", "patch", "update"]  # k8s_scale
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["delete"]                  # k8s_delete_pod; leave out if you do not want it
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: vigyl-operate
  namespace: shop
subjects:
  - kind: ServiceAccount
    name: vigyl
    namespace: shop
roleRef:
  kind: Role
  name: vigyl-operate
  apiGroup: rbac.authorization.k8s.io
```

`k8s_apply` needs `get`, `create` and `patch` on each kind you let it apply;
grant those for the kinds you mean, never `*`.

A short-lived token for the ServiceAccount, for its own kubeconfig:

```bash
kubectl create token vigyl -n shop --duration=24h
```

## Errors you may see

| Message | Meaning |
|---|---|
| kubectl was not found on PATH | Install kubectl, or start the daemon with it on `PATH` |
| kubectl failed (exit 1) and a fenced message | kubectl's own error: `Forbidden` means the role lacks a verb, `NotFound` a wrong name or namespace |
| did not finish within N seconds | The cluster or an auth plugin was slow; the call was stopped |
| Refused: ... is cluster-scoped | See `KUBE_ALLOW_CLUSTER_SCOPED` above |
