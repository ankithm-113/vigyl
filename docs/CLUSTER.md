# Clusters

A cluster is a named group of Vigyl servers. `vigyl cluster run` sends one
request to every server in it at once and prints one line per server.

It is built on each server's [REST API](API.md). Every member is reached
with **its own API key**, created on that server, and every member keeps its
own approval rules: **the cluster CLI can never approve anything.**

## Set up each member

On every server that should be in the cluster:

1. Turn the API on (`"api": { "enabled": true }` in `vigyl.config.json`, then
   `vigyl stop && vigyl start`). See [API.md](API.md).
2. Put it behind TLS. The cluster CLI talks to a member only over `https://`
   (plain `http://` is accepted only for `127.0.0.1`), and there is no option
   to skip certificate checks. A reverse proxy (Caddy, nginx) or a tunnel in
   front of `127.0.0.1:8475` does it; see *Exposure* in [API.md](API.md).
3. Create a key for the cluster with only the scopes it needs:

   ```sh
   vigyl api-key create cluster --scope commands:run
   # add --scope commands:read to see the first lines of each command's output
   vigyl api-key create cluster --scope commands:run --scope commands:read
   ```

   Copy the key: it is shown once.

## Set up the machine you run from

Put each member's key in its own environment variable, in your shell profile
or secret store, never in a repository:

```sh
export WEB1_VIGYL_KEY='<the key from web-1>'
export WEB2_VIGYL_KEY='<the key from web-2>'
```

Then make the cluster. `--key-env` takes the **name** of the variable, not the
key:

```sh
vigyl cluster create web
vigyl cluster add web web-1 https://web-1.example.com --key-env WEB1_VIGYL_KEY
vigyl cluster add web web-2 https://web-2.example.com --key-env WEB2_VIGYL_KEY
vigyl cluster show web     # members, URLs, and whether each variable is set (never the key)
```

| Command | What it does |
|---|---|
| `vigyl cluster create <name>` | An empty cluster |
| `vigyl cluster add <cluster> <member> <url> --key-env <VAR>` | Add a server: its API URL and the variable holding its key |
| `vigyl cluster remove-member <cluster> <member>` | Remove a server |
| `vigyl cluster list` | Clusters and their members |
| `vigyl cluster show <name>` | Members, URLs, whether each key variable is set |
| `vigyl cluster delete <name>` | Delete the cluster; the servers and their keys are untouched |
| `vigyl cluster run <name> "<request>" [--parallel N] [--timeout <s>] [--json]` | Run one request on every member |

Clusters are kept in `.vigyl/clusters.json` next to `vigyl.config.json` (the
directory `VIGYL_CONFIG` points into, or the current directory). The file is
owner-only (0600), replaced atomically and validated on every read. It holds
names, URLs and variable names only. Anything in it that looks like an API key
(`vgk_...`) is refused, both when writing and when reading; a URL with a query
string, a fragment or a user name and password is refused too. Two members of
one cluster cannot share a variable, because each server has its own key.

## Run

```sh
vigyl cluster run web "show disk usage"
```

```
Running on web (3 member(s), 4 at a time, timeout 300 s): show disk usage
  web-1  completed  exit 0  $ df -h
      | Filesystem      Size  Used Avail Use% Mounted on
      | /dev/sda1        80G   31G   49G  39% /
  web-3  error  HTTP 401: the server refused the key in $WEB3_VIGYL_KEY (wrong server, revoked or expired)
  web-2  completed  exit 0  $ df -h
2 ok / 0 waiting / 1 failed  (of 3)
```

For each member, the CLI:

1. reads the key from the member's variable (unset, or not a `vgk_` key: that
   member is an `error` and nothing is sent to it);
2. sends `POST <url>/v1/commands` with `Authorization: Bearer <key>` (the only
   place the key goes: never in a URL, and redirects are refused so it cannot
   be carried to another host);
3. on `202`, polls `GET <url>/v1/commands/<id>` every 2 seconds until the
   command finishes, a person decides on its approval, or `--timeout` is up.

Lines are printed as members finish. Each is one of:

| State | Meaning |
|---|---|
| `completed` | Ran; the exit code, the command, and the first lines of output if the key has `commands:read` |
| `failed` | Ran and failed (non-zero exit code, or the self-heal loop gave up) |
| `approval_required` | Waiting: approve it on that server's phone or Telegram |
| `running` | Still running when `--timeout` was up; poll it later on that server |
| `denied` | A person on that server said no; nothing ran |
| `expired` | Nobody on that server approved in time; nothing ran |
| `error` | The server answered with an error: the HTTP status and its reason (never the key), or the command policy refused it |
| `unreachable` | No answer: connection refused, DNS, a TLS certificate that does not check out, or no answer in time |

The summary line counts `ok` (completed with exit code 0), `waiting`
(`approval_required` or `running`) and `failed` (everything else).

Exit code: **0** only when every member completed with exit code 0; **2** when
nothing failed but some members are still waiting; **1** otherwise.

Options:

- `--parallel N`: how many members at once, 1 to 16 (default 4).
- `--timeout <s>`: how long to follow, 1 to 3600 seconds (default 300). The
  command keeps going on the server after the CLI stops following it.
- `--json`: one JSON document instead of lines:

```json
{
  "cluster": "web",
  "request": "show disk usage",
  "results": [
    { "member": "web-1", "url": "https://web-1.example.com", "state": "completed", "ok": true, "waiting": false,
      "httpStatus": 200, "status": "completed", "id": "cmd_...", "command": "df -h", "exitCode": 0,
      "output": "Filesystem ..." }
  ],
  "summary": { "total": 1, "ok": 1, "waiting": 0, "failed": 0 },
  "exitCode": 0
}
```

## The approval rule

A cluster run is just one API request to each server, so each server applies
its own rules: its command policy, `hitl.require_for`, and the model's and the
destructive-command checks. When a server decides a command needs approval:

- nothing runs on it, and its line says `approval_required`;
- the approval goes to **that server's** owner, on that server's Telegram (and
  phone app), with the usual Approve and Deny buttons;
- the CLI keeps polling, and the line becomes the result once a person there
  approves (`completed`/`failed`), says no (`denied`), or nobody answers in
  time (`expired`).

There is no approve command in the cluster CLI and no approve endpoint in the
API; an API key is refused as an approver. So `vigyl cluster run web "restart
nginx"` can restart nginx on each server only after a person responsible for
that server says yes, server by server. A stolen cluster key can run only what
would run on that server without approval.

## Keys

- Each member's key is a normal API key made on that server, with only
  `commands:run` (and `commands:read` if you want output). Revoke it there with
  `vigyl api-key revoke <id>`; that member answers `401` from then on.
- Keys are read from the environment when `run` starts and live only in that
  process. They are masked (`vgk_****`) in every line, error and JSON document
  the CLI prints, including anything a server sends back.
- `NODE_TLS_REJECT_UNAUTHORIZED=0` turns certificate checks off for the whole
  Node process, so `vigyl cluster run` refuses to start while it is set.
- `vigyl cluster show` says whether each variable is set; it never prints it.
