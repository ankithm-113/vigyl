# Plugin permission manifests

Every plugin declares what it may do. You approve that list when you install
it, and the daemon holds the plugin to it. This page says exactly which parts
are **enforced** and which are only **advisory**, because a list that looks like
a sandbox and is not one is worse than no list.

## The manifest

In the registry entry (`plugins/registry.json`), required:

```json
"permissions": {
  "tools": { "vercel_list_projects": "read", "vercel_redeploy": "destructive" },
  "env": ["VERCEL_TOKEN", "VERCEL_TEAM_ID"],
  "network": ["api.vercel.com"],
  "files": "none"
}
```

| Field | Values |
|---|---|
| `tools` | Every tool the plugin offers, each `read`, `write` or `destructive`. |
| `env` | The environment variable names it reads. Must match the entry's `env` list. |
| `network` | `"none"`, or hosts: `api.example.com`, `*.example.com` (subdomains only, not the apex), or `host:port`. A host without a port means 80 and 443. |
| `files` | `"none"`, or workspace-relative globs such as `logs/*.log` (no `/`, `~` or `..` at the start). |

A package may also ship its own `vigyl-plugin.json` at its root:
`{ "permissions": { ... } }`. It may ask for **less** than the registry entry, or
give a tool a **stricter** risk; if it asks for anything more (a tool, a
variable, a host or a glob the registry does not list), the install is refused
and nothing is kept.

## What you see

`vigyl plugin info <name>` and `vigyl plugin install <name>` print the manifest:

```
Permissions (approved on install, enforced by the daemon):
  tools: vercel_deploy_status (read), vercel_redeploy (destructive), ...
  env: VERCEL_TEAM_ID, VERCEL_TOKEN
  network: api.vercel.com (best-effort proxy guard, not a sandbox)
  files: none (advisory: not enforced)
Type yes to approve these permissions and install
```

The approved manifest is written into the plugin's `mcp_servers` entry as
`permissions`.

## What the daemon enforces

| Permission | How | Strength |
|---|---|---|
| **No manifest** | A plugin whose entry has no valid `permissions` is not started at all. `vigyl plugin approve <name>` records the registry's manifest after a yes. | Enforced |
| **tools** | A tool the approved manifest does not name is refused: it is never registered, so nothing can call it. A named tool runs at the **stricter** of its declared risk, the package's own manifest and its runtime annotations (`readOnlyHint`, `destructiveHint`; no annotation counts as `write`). A plugin cannot make a tool look safer at run time than it declared. | Enforced |
| **Approval** | Unchanged from before: every plugin tool asks for approval unless you list it in `trust_tools`. A `destructive` tool asks even when trusted; a trusted tool counts as read-only (for investigations) only when its effective risk is `read`. | Enforced |
| **env** | The process starts with `PATH`, `HOME` and similar basics plus only the declared names. A name in the config entry that the manifest does not declare is dropped (and logged). It never sees `OPENAI_API_KEY`, the bot token or anything else of the daemon's. | Enforced |
| **network** | The process starts with `HTTP_PROXY`, `HTTPS_PROXY`, their lower-case spellings, `ALL_PROXY` and `NODE_USE_ENV_PROXY=1` pointing at a small proxy in the daemon (127.0.0.1, its own port per plugin). `CONNECT host:port` and plain-HTTP requests go through only to declared hosts; everything else gets `403` and a log line. `"none"` refuses everything. | **Best effort: not a sandbox** |
| **files** | The process runs with `<workspace>/.vigyl/plugins/<name>/work` as its working directory. | **Advisory only** |

### Network: what "best effort" means

The proxy stops HTTP clients that honour the proxy variables, which most do by
default: curl, Python `requests`, Go's `net/http`, axios, and Node's own `fetch`
and `http` on Node 24+ (with `NODE_USE_ENV_PROXY`). It does **not** stop code
that opens its own sockets, resolves DNS itself, ignores or unsets the
variables, or uses a client that never reads them (Node 20 and 22's built-in
`fetch` ignore them). If you need a real boundary, run the daemon under an OS
control: a firewall rule for its user, a network namespace or a container with
an egress allow-list.

### Files: what "advisory" means

The declared globs are shown to you and recorded; nothing checks them. The
plugin runs as the daemon's user and can read and write whatever that user can.
The per-plugin working directory only keeps relative paths out of your
workspace. For real isolation use the OS (a separate user, a container, a
read-only mount).

## Changes need approval again

- `vigyl plugin upgrade <name>` installs the registry's new version. If the
  manifest changed, every difference is printed (`+ tool ...`, `~ tool a: read
  -> write`, `+ network ...`) and you must type yes. After a changed manifest
  the plugin is left **disabled**; turning it back on is `vigyl plugin enable`.
  A failed upgrade puts the old version back.
- If an installed package's own `vigyl-plugin.json` changes to ask for more than
  you approved, the daemon does not start it and logs
  `now asks for more than was approved ... Run: vigyl plugin approve <name>`.
- `vigyl plugin list` flags a plugin with no approved manifest.

## Plugins installed before manifests

They have no `permissions` in their entry, so after this update the daemon
does not start them. Run `vigyl plugin approve <name>` (or `upgrade`, if the
registry has a newer version), read the manifest, type yes, restart the daemon.
