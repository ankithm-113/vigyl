# ArgoCD

`vigyl-mcp-argocd` lets Vigyl read your ArgoCD applications (sync and health
status, drift from Git, deployment history) and, with your approval, sync or
roll one back. It talks to the ArgoCD API over HTTPS with a bearer token. It has
no dependencies beyond the MCP SDK, and it has not yet been tested against a
real ArgoCD.

## Tools

| Tool | Risk | Does |
|---|---|---|
| `argocd_list_apps` | read | Applications with sync, health, revision and source; filter by project or label selector |
| `argocd_app_status` | read | One application: health message, last operation, conditions, the resources that are out of sync or unhealthy |
| `argocd_app_diff` | read | Managed resources that differ from Git: missing, extra (a prune would delete them) or modified, with the field paths that differ |
| `argocd_app_history` | read | Past deployments, newest first, with the history ids `argocd_rollback` takes |
| `argocd_sync` | write | Sync to the target revision, or to a revision you name. Never prunes |
| `argocd_sync_prune` | destructive | Sync and delete every live resource the application manages that is no longer in Git |
| `argocd_rollback` | destructive | Redeploy an earlier history id. Does not prune. ArgoCD refuses it while auto-sync is on |

Only the read tools run without a person. `argocd_sync`, `argocd_sync_prune`
and `argocd_rollback` are on the daemon's always-approve list, so they ask
even if a server were to claim otherwise. Pruning is a separate tool on
purpose: asking to prune is what makes a sync destructive.

What the server never returns:

- **Values from a diff.** `argocd_app_diff` names the paths that changed
  (`spec.replicas`, `spec.template.spec.containers[0].image`), never what they
  changed to or from: a manifest can hold a secret.
- **Who started a deployment.** ArgoCD records a user name, often an email
  address; the history shows only whether the deploy was automated.

Every result is fenced as untrusted data, a reply is capped at 8 MB before it
is parsed, a request gives up after 15 seconds, and redirects are never
followed, so the token cannot be sent anywhere else.

## Setup

Add the server to `vigyl.config.json` under `mcp_servers`:

```json
{
  "mcp_servers": [
    {
      "name": "argocd",
      "command": "vigyl-mcp-argocd",
      "env": {
        "ARGOCD_SERVER": "${ARGOCD_SERVER}",
        "ARGOCD_AUTH_TOKEN": "${ARGOCD_AUTH_TOKEN}"
      }
    }
  ]
}
```

and set the two variables in the daemon's environment or its `.env`:

| Variable | Meaning |
|---|---|
| `ARGOCD_SERVER` | `https://argocd.example.com`, or a bare host (taken as https). A root path is kept: `https://example.com/argocd`. Plain `http` is accepted only to `127.0.0.1`, for `kubectl port-forward svc/argocd-server -n argocd 8080:443` |
| `ARGOCD_AUTH_TOKEN` | A project role token (below). Sent as `Authorization: Bearer`; never logged or returned |

A server that is set but not https (or carries a user name, password, query or
fragment) stops the MCP server at start. A missing variable makes each tool say
which one is missing.

## Least privilege: an ArgoCD project role

Give Vigyl a token for a project role, not an admin account or a personal
token. A project role can only reach that project's applications, and its
tokens can be revoked one by one.

Read only (enough for the four read tools):

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: team-a
  namespace: argocd
spec:
  # ... your existing sourceRepos, destinations ...
  roles:
    - name: vigyl-read
      description: Vigyl, read only
      policies:
        - p, proj:team-a:vigyl-read, applications, get, team-a/*, allow
```

To let Vigyl sync and roll back (each still approved by a person), add the
`sync` action. ArgoCD checks rollback against `sync` too:

```yaml
    - name: vigyl-sync
      description: Vigyl, read and sync (every sync is approved in Vigyl)
      policies:
        - p, proj:team-a:vigyl-sync, applications, get, team-a/*, allow
        - p, proj:team-a:vigyl-sync, applications, sync, team-a/*, allow
```

Do not grant `create`, `update`, `delete`, `override` or `action/*`: no tool
needs them. Narrow `team-a/*` to named applications (`team-a/shop`) to limit it
further. Depending on your ArgoCD version, syncing to a revision other than the
application's target may be refused without `override`; that refusal is
reported as it comes.

Create a token for the role, with an expiry:

```bash
argocd proj role create-token team-a vigyl-read --expires-in 720h
```

Put it in `.env` as `ARGOCD_AUTH_TOKEN`. To revoke it:
`argocd proj role delete-token team-a vigyl-read <issued-at>`.

## Errors you may see

| Message | Meaning |
|---|---|
| HTTP 401 | The token is wrong or expired |
| HTTP 403 | The application does not exist, or the role lacks the permission. ArgoCD answers both the same way, on purpose |
| HTTP 400 with a message | ArgoCD refused the operation, for example a rollback while auto-sync is on; the message is shown, fenced |
| redirect, not followed | `ARGOCD_SERVER` points at a login page or proxy; use the API host |
