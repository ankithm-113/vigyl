# CircleCI MCP server

`vigyl-mcp-circleci` lets Vigyl read CircleCI pipelines, workflows, jobs and job
logs, and, with your approval, rerun a workflow from its failed jobs.

Not yet tested against a real CircleCI account.

## Setup

Add it to `mcp_servers` in `vigyl.config.json`:

```json
{
  "name": "circleci",
  "command": "vigyl-mcp-circleci",
  "env": {
    "CIRCLECI_URL": "${CIRCLECI_URL}",
    "CIRCLECI_TOKEN": "${CIRCLECI_TOKEN}"
  }
}
```

| Variable | Meaning |
|---|---|
| `CIRCLECI_URL` | Optional. Defaults to `https://circleci.com`. For a CircleCI server install, its address. Must be https; plain http only for `127.0.0.1` and `[::1]`. |
| `CIRCLECI_TOKEN` | A CircleCI API token. Sent only in the `Circle-Token` header. |

## The token: least privilege

CircleCI has two kinds of token:

- A **project API token** (Project Settings, API Permissions) reaches one project
  and can be **Read Only**. Use one where it is enough. At the time of writing,
  CircleCI accepts project tokens only on its v1.1 API, which `circleci_job_log`
  uses; the other tools use API v2.
- A **personal API token** carries everything its user can do. If you need the v2
  tools (pipelines, workflows, job details, rerun), create it for a dedicated
  machine user that can see only the projects Vigyl should, and rotate it.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `circleci_pipelines` | read | Recent pipelines of a project, optionally for one branch |
| `circleci_workflows` | read | With `pipeline_id`, its workflows; with `workflow_id`, that workflow and its jobs |
| `circleci_job_details` | read | One job: status, timing, executor, parallelism, messages |
| `circleci_job_log` | read | The last lines of a job's output (default 300, max 2000), read from its steps |
| `circleci_rerun_failed` | write | Rerun a workflow from its failed jobs |

`project_slug` is `gh/org/repo`, `bb/org/repo` or `circleci/<org id>/<project id>`.
Step output is only served by the v1.1 API, which has no `circleci/` projects, so
`circleci_job_log` works for `gh/` and `bb/` projects.

`circleci_rerun_failed` always waits for your approval.

## Logs

CircleCI keeps each step's output behind a separate, pre-signed address. The
server reads them newest step first, at most 25 per call, until it has enough lines.
Those requests carry **no** CircleCI token, follow no redirects, and must be https
to a named host (never an IP address or `localhost`), so a reply cannot point the
server at your network. Output is cleaned of terminal codes, cut to its **last**
lines (at most 20 kB) and fenced as untrusted data.

## What the server refuses

- Project slugs with anything but letters, digits, `_`, `.` and `-` in the org and
  repo parts, or any `..`; ids that are not UUIDs.
- Redirects, and any request that would leave `CIRCLECI_URL`.
- A base URL that is not https (except loopback). The server does not start.
