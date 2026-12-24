# Azure DevOps MCP server

`vigyl-mcp-azure-devops` lets Vigyl read Azure DevOps pipelines, runs and their
logs, repositories and work items, and, with your approval, run a pipeline or
create a work item.

Not yet tested against a real Azure DevOps organisation.

## Setup

Add it to `mcp_servers` in `vigyl.config.json`:

```json
{
  "name": "azure-devops",
  "command": "vigyl-mcp-azure-devops",
  "env": {
    "AZDO_ORG_URL": "${AZDO_ORG_URL}",
    "AZDO_PAT": "${AZDO_PAT}"
  }
}
```

| Variable | Meaning |
|---|---|
| `AZDO_ORG_URL` | Required. `https://dev.azure.com/<org>`, or your Azure DevOps Server collection URL. Must be https; plain http only for `127.0.0.1` and `[::1]`. |
| `AZDO_PAT` | A personal access token. Sent only as HTTP basic auth with an empty user name. |

## The PAT: least privilege

Create the PAT for **one organisation**, with a short expiry, and only these scopes:

| Scope | For |
|---|---|
| **Build: Read & execute** | pipelines, runs, run logs, `azdo_run_pipeline` |
| **Work Items: Read & write** | `azdo_list_work_items`, `azdo_create_work_item` (Read is enough without the create tool) |
| **Code: Read** | only if you use `azdo_list_repos` |

Without **execute** and **write**, the PAT is read-only and the write tools fail at
Azure DevOps even if approved. Azure DevOps answers an expired or wrong PAT with a
sign-in page (HTTP 203) rather than a 401; the server reports that as a rejected
PAT.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `azdo_list_pipelines` | read | Pipelines of a project |
| `azdo_list_runs` | read | Recent runs of a pipeline, newest first |
| `azdo_run_log` | read | The last lines of a run's log (default 300, max 2000); without `log_id`, the last failed task's log |
| `azdo_list_repos` | read | Git repositories of a project |
| `azdo_list_work_items` | read | A WIQL `SELECT` (at most 2000 characters) and the matching work items |
| `azdo_run_pipeline` | write | Queue a run, optionally on a branch or tag and with template parameters |
| `azdo_create_work_item` | write | Create a work item with a title, plain-text description and tags; always tagged `vigyl` |

Both write tools always wait for your approval. Work item results show the
assignee's display name only, never an email address.

## Logs

Run logs are streamed, cleaned of terminal codes, cut to their **last** lines (at
most 20 kB) and fenced as untrusted data. Without `log_id`, the server reads the run
timeline, names the failed tasks and returns the log of the last one to fail.

## What the server refuses

- Project names outside letters, digits, space and `_ . -`, or `..`; branch names
  with spaces, `..` or git's forbidden characters; work item types other than
  letters and spaces; WIQL that is not a `SELECT`, too long, or has control
  characters.
- Redirects, and any request that would leave `AZDO_ORG_URL`.
- A base URL that is not https (except loopback), or one without the organisation.
  The server does not start.
