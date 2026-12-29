# Nomad MCP server

Use `vigyl-mcp-nomad` to check a stalled deployment. Ask “Which task groups
are waiting for allocations, and which have failed allocations?”

| Tool | Risk | Minimum Nomad ACL capability |
|---|---|---|
| `nomad_job_summary` | read | `read-job` in the configured namespace |

The tool takes no arguments. It calls Nomad's
[Read Job Summary](https://developer.hashicorp.com/nomad/api-docs/jobs#read-job-summary)
endpoint once, with the configured job ID and namespace. It never lists
jobs, fetches job definitions or logs, or changes cluster state.

## Least privilege

Create a dedicated client token with this policy, replacing `ops` with the
job's namespace. No `list-jobs`, write or management permissions are needed.

```hcl
namespace "ops" {
  capabilities = ["read-job"]
}
```

Nomad grants this capability across the namespace. The server restricts its
own requests to one job. Use a dedicated namespace if the token itself must
only have access to that job.

## Configuration

Set these variables in the daemon's environment. Keep the token value out
of `vigyl.config.json`.

| Variable | Value |
|---|---|
| `NOMAD_ADDR` | HTTPS origin such as `https://nomad.example.com:4646`, without credentials, path, query or fragment |
| `NOMAD_TOKEN` | Secret ID of the ACL token, sent in the `X-Nomad-Token` header |
| `NOMAD_JOB_ID` | Exact job ID, such as `orders`, without slashes |
| `NOMAD_NAMESPACE` | A single namespace such as `ops`. Defaults to `default`. Wildcards are rejected. |

Add this entry to the `mcp_servers` array in `vigyl.config.json` and restart
the daemon.

```json
{
  "name": "nomad",
  "command": "vigyl-mcp-nomad",
  "env": {
    "NOMAD_ADDR": "${NOMAD_ADDR}",
    "NOMAD_TOKEN": "${NOMAD_TOKEN}",
    "NOMAD_JOB_ID": "${NOMAD_JOB_ID}",
    "NOMAD_NAMESPACE": "${NOMAD_NAMESPACE}"
  }
}
```

To run from a checkout, build with `npm run build -w packages/mcp-servers`.
Set `command` to `node` and `args` to an array containing the absolute path
to `packages/mcp-servers/dist/nomad/index.js`.

## Reading a result

Each task group has its own allocation counts. For example, the API group
below is running, while the worker group has three queued allocations and
two failed allocations. `Unknown` is included when Nomad reports it.

```json
{
  "jobId": "orders",
  "namespace": "ops",
  "taskGroups": [
    { "name": "api", "Queued": 0, "Starting": 0, "Running": 2, "Failed": 0, "Complete": 0, "Lost": 0 },
    { "name": "worker", "Queued": 3, "Starting": 1, "Running": 0, "Failed": 2, "Complete": 4, "Lost": 1, "Unknown": 1 }
  ]
}
```

An empty summary produces an empty list. A missing job (404), a rejected
token (401), denied access (403), an invalid summary or a timeout produces
a tool error. The server refuses redirects, limits each request to 15
seconds and each response to 1,000,000 bytes, and wraps the result in
Vigyl's size-limited untrusted data fence.
