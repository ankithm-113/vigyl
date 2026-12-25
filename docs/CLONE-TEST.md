# Clone-and-test

Prove a fix on a copy of a service before it touches the real one.

Give a catalog service (`.vigyl/catalog.json`, [CATALOG.md](CATALOG.md)) a `test`:

```json
{
  "services": [
    {
      "name": "api",
      "tier": 1,
      "test": {
        "command": "node server.js",
        "requests": ".vigyl/requests/api.json",
        "ready_seconds": 20
      }
    }
  ]
}
```

| Key | Meaning |
|---|---|
| `command` | Without `requests`: a check that passes with exit 0 (a test suite). With `requests`: the command that starts the service. It gets `PORT` (a random free loopback port) and `HOST=127.0.0.1`. |
| `requests` | Optional, workspace-relative: recorded requests to replay. |
| `ready_seconds` | How long the started service has to open its port (default 20, at most 120). |

The requests file:

```json
{
  "requests": [
    { "method": "GET", "path": "/health", "status": 200, "contains": "ok" },
    { "method": "POST", "path": "/orders", "status": 201, "body": "{}" }
  ]
}
```

At most 200 requests. A `path` must start with a single `/` (`//host` would send
the replay elsewhere). Redirects are not followed.

## Running it

Send `/clonetest api` in a chat.

1. A temporary copy of the workspace is made (the same copy as the
   [sandbox](SANDBOX.md): `.vigyl` and `exclude` left out).
2. The test runs there. With requests, the service is started on its random
   port, Vigyl waits for the port, replays each request, compares the status (and
   `contains`), then stops the whole process group.
3. If it fails, the self-heal machinery proposes a fix and tests it in a fresh
   copy, up to the usual 3 retries. Nothing is written to the real workspace.
4. When a fix passes, you get an approval: **apply to the real one**, listing the
   files. Only a yes writes them (backed up, and refused if a file changed since
   it was tested). The result offers `/undo` for it ([UNDO.md](UNDO.md)).

## Modes

Clone-and-test uses `self_heal.sandbox.mode`; when that is `off` it uses `copy`.
Recorded requests need `copy`: a docker sandbox has `--network none`, so nothing
can reach the service in it. With docker and requests, the replay is refused with
that reason rather than skipped. Without requests, docker mode runs the check in
a container.
