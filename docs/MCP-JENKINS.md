# Jenkins MCP server

`vigyl-mcp-jenkins` lets Vigyl read Jenkins jobs, build status, console logs and
nodes, and, with your approval, trigger a build.

Not yet tested against a real Jenkins.

## Setup

Add it to `mcp_servers` in `vigyl.config.json`:

```json
{
  "name": "jenkins",
  "command": "vigyl-mcp-jenkins",
  "env": {
    "JENKINS_URL": "${JENKINS_URL}",
    "JENKINS_USER": "${JENKINS_USER}",
    "JENKINS_API_TOKEN": "${JENKINS_API_TOKEN}"
  }
}
```

| Variable | Meaning |
|---|---|
| `JENKINS_URL` | Required. Your Jenkins address, with its path if it has one (`https://ci.example.com/jenkins`). Must be https; plain http only for `127.0.0.1` and `[::1]`. |
| `JENKINS_USER` | The Jenkins user Vigyl acts as. |
| `JENKINS_API_TOKEN` | That user's API token (user menu, Security, API Token). Sent only as HTTP basic auth. Never use the password. |

## The user: least privilege

Create a dedicated Jenkins user for Vigyl. With Matrix or Role-based authorization,
give it only:

- **Overall/Read**
- **Job/Read** (job lists, status, console logs, nodes)
- **Job/Build**, only if you want `jenkins_trigger_build`, and only on the jobs it
  may start (project-based matrix or a role pattern).

It needs no Job/Configure, Job/Delete, Credentials or Agent permissions.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `jenkins_list_jobs` | read | Jobs at the top level or in a folder, with state and last build |
| `jenkins_job_status` | read | A job's state, health and last builds; with `build`, that build's result, causes and parameters |
| `jenkins_build_log` | read | The last lines of a build's console log (default 300, max 2000) |
| `jenkins_nodes` | read | The controller and agents: online or offline (with the reason), executors |
| `jenkins_trigger_build` | write | Queue a build, with string parameters for a parameterized job |

`job` is a name such as `my-job` or `team/api build` (folders separated by `/`).
`build` is a number or `lastBuild`, `lastFailedBuild`, `lastSuccessfulBuild`,
`lastCompletedBuild`.

`jenkins_trigger_build` always waits for your approval. It fetches a CSRF crumb
first (and the session cookie it is tied to) when your Jenkins issues one.
Password parameters are never returned by `jenkins_job_status`.

## Logs

Console logs are read from `logText/progressiveText`, streamed, and cut to their
**last** lines (default 300, at most 2000, at most 20 kB), with terminal codes
removed. They are fenced as untrusted data. The result says when the build is still
running.

## What the server refuses

- Job names that could leave `/job/...`: `..`, `.`, empty segments, `%`, `?`, `#`,
  `;`, backslashes, leading or trailing spaces, and anything outside letters,
  digits, space and `_ . - + @ ( ) ,`. These are refused before any request.
- Redirects (for example to the login page): the credentials are never resent.
- A base URL that is not https (except loopback). The server does not start.
