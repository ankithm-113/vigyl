# Helm MCP server

`vigyl-mcp-helm` runs your own `helm` (with `execFile`, never a shell) to read
releases and, with your approval, upgrade or roll them back.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `helm_list` | read | Releases in a namespace or all namespaces |
| `helm_status` | read | Revision, state, chart and notes of one release (no values, no manifest) |
| `helm_history` | read | Revisions of one release (default 10, max 50) |
| `helm_get_values` | read | A release's values; any key named like `password`, `token`, `secret` or `key` is redacted |
| `helm_upgrade_preview` | read | `helm upgrade --dry-run` of a chart in the workspace; returns a `preview_id` and a summary |
| `helm_upgrade` | write | Runs the previewed upgrade with `--atomic` |
| `helm_rollback` | write | Rolls back to a revision (or the previous one) and waits |

### How an upgrade is approved

1. `helm_upgrade_preview` runs the dry run and returns `preview_id` and
   `summary`: release, namespace, chart and version, the new revision and the
   Kubernetes objects it renders (kind/name only; values and Secret data never
   leave the server).
2. `helm_upgrade` takes **only** that `preview_id` and the `summary`, quoted
   exactly. Both are in the approval request you see, and the server refuses a
   summary that is not the preview's.
3. The chart (file or whole directory) and the values file are hashed at the
   preview; if either changed, nothing runs. A preview is used once and lasts
   an hour.

Charts and values files must resolve, through symlinks, inside
`VIGYL_WORKSPACE`. Remote charts (`repo/chart`, `oci://`) are not accepted: pull
them into the workspace first.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "helm",
      "command": "vigyl-mcp-helm",
      "env": {
        "KUBECONFIG": "${KUBECONFIG}",
        "HELM_KUBECONTEXT": "${HELM_KUBECONTEXT}"
      }
    }
  ]
}
```

## Least privilege

- Give Vigyl its own kubeconfig with a **dedicated service account**. For the
  read tools it needs `get`/`list` on Secrets in the release namespaces (Helm
  stores releases as Secrets), so scope it to those namespaces with a Role, not
  a ClusterRole.
- Upgrades and rollbacks need write access to every kind the chart creates. Keep
  that in a separate kubeconfig or context if you want Vigyl read-only most of
  the time.
- Vigyl's own keys (`OPENAI_API_KEY`, the bot tokens, `VIGYL_*` other than the
  workspace) are removed from the environment helm runs with.
- Reads stop after 30 seconds. The daemon waits 35 seconds for any tool, so a
  long upgrade keeps running on the server after the daemon reports a timeout;
  check with `helm_status`.
