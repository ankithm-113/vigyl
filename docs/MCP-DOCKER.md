# Docker MCP server

`vigyl-mcp-docker` lets Vigyl look at the containers on the machine it runs on
and, with your approval, restart them or run Docker Compose.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `docker_ps` | read | Containers (running, or all), image, state, ports, Compose project |
| `docker_logs` | read | The last lines of a container log (default 100, max 1000) |
| `docker_stats` | read | One sample: CPU %, memory, network, block I/O, processes |
| `docker_inspect` | read | State, health, restart count, command, mounts, networks. Environment variable **names only**, never values |
| `docker_start` / `docker_stop` / `docker_restart` | write | Start, stop or restart one container |
| `docker_compose_up` | write | `docker compose up -d` in a directory inside the workspace |
| `docker_prune` | destructive | Delete unused objects of **one** kind you choose: `containers`, `images` (dangling, or all unused with `all_images`) or `volumes` |
| `docker_compose_down` | destructive | `docker compose down`, with `remove_volumes` also deleting the project's volumes |

Only `read` tools run without asking. Every write and destructive tool waits
for your approval, and Vigyl always asks for them whatever the server says.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "docker",
      "command": "vigyl-mcp-docker",
      "env": { "DOCKER_HOST": "${DOCKER_HOST}" }
    }
  ]
}
```

- No `DOCKER_HOST`: the local socket, `/var/run/docker.sock` (Windows: the
  `docker_engine` named pipe).
- `unix:///path/to/docker.sock` (rootless Docker, Colima, Podman's Docker socket).
- `npipe:////./pipe/docker_engine` on Windows.
- `tcp://` is **refused** unless `DOCKER_TLS_VERIFY=1` and `DOCKER_CERT_PATH`
  (holding `ca.pem`, `cert.pem`, `key.pem`) are set. Plain tcp hands root on
  the host to anyone who can reach the port.
- `ssh://` and anything else are refused.

Compose runs your own `docker` binary (with `execFile`, never a shell) in a
`project_dir` that must resolve, through symlinks, to a directory inside
`VIGYL_WORKSPACE`.

## Least privilege

- The Docker socket is root-equivalent: anyone who can write to it can start a
  privileged container. Prefer **rootless Docker** for the daemon's user, or run
  Vigyl on a host where Docker access is already part of that user's job.
- To give Vigyl only the read tools, leave the server's write tools
  unapproved: they cannot run without you. A read-only socket proxy (such as one
  that allows only `GET /containers/*`) in front of the real socket, set as
  `DOCKER_HOST=unix:///...`, makes the read-only limit hold even if a write
  were approved.
- Logs can contain secrets your app printed. They are passed to the model as
  fenced data, capped at about 20 KB.
