# GitLab MCP server

`vigyl-mcp-gitlab` lets Vigyl read GitLab projects, merge requests, pipelines and
job logs, and, with your approval, retry pipelines and jobs or comment on a merge
request. It works with gitlab.com and with self-hosted GitLab.

Not yet tested against a real GitLab account.

## Setup

Add it to `mcp_servers` in `vigyl.config.json`:

```json
{
  "name": "gitlab",
  "command": "vigyl-mcp-gitlab",
  "env": {
    "GITLAB_URL": "${GITLAB_URL}",
    "GITLAB_TOKEN": "${GITLAB_TOKEN}"
  }
}
```

Then set the variables in the daemon's environment or its `.env`:

| Variable | Meaning |
|---|---|
| `GITLAB_URL` | Optional. Defaults to `https://gitlab.com`. For self-hosted GitLab, its address, which may include a path (`https://example.com/gitlab`). Must be https; plain http is accepted only for `127.0.0.1` and `[::1]`. |
| `GITLAB_TOKEN` | A GitLab access token. Sent only in the `PRIVATE-TOKEN` header. |

## The token: least privilege

Use a **project access token** (or a group access token) rather than a personal one,
so it reaches only the projects Vigyl should see, and give it an expiry date.

| You want | Scope | Role |
|---|---|---|
| Reads only (projects, MRs, pipelines, job logs) | `read_api` | Reporter |
| Also retries and MR comments | `api` | Developer |

`read_api` cannot retry anything, so a read-only token makes the write tools fail
at GitLab even if they were approved.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `gitlab_list_projects` | read | Projects the token is a member of, optionally by search text |
| `gitlab_list_mrs` | read | Merge requests of a project by state |
| `gitlab_get_mr` | read | One merge request, its description (first 4000 characters) and latest pipeline |
| `gitlab_list_pipelines` | read | Pipelines by ref or status; with `pipeline_id`, that pipeline and its jobs |
| `gitlab_get_job_log` | read | The last lines of a job log (default 300, max 2000) |
| `gitlab_retry_pipeline` | write | Retry the failed and canceled jobs of a pipeline |
| `gitlab_retry_job` | write | Retry one job |
| `gitlab_create_mr_note` | write | Comment on a merge request |

`project` is a numeric id or a path such as `group/subgroup/app`.

Every write tool waits for your approval: it is on the daemon's always-approve
list, whatever the server declares.

## Logs

Job logs are someone else's text, so Vigyl treats them as untrusted data: terminal
colour codes and control characters are removed, only the **last** lines are kept
(default 300, at most 2000, at most 20 kB), and the result is fenced so the model
reads it as data, not instructions. A very long log is streamed and only its end is
kept in memory.

## What the server refuses

- A base URL that is not https (except loopback), or that carries a user name,
  password, query or fragment. The server does not start.
- Redirects. A redirect would resend the token to wherever it points.
- Any request that would leave `GITLAB_URL`, and project paths with `..`, `%`,
  spaces or other characters outside letters, digits, `_`, `.` and `-`.
