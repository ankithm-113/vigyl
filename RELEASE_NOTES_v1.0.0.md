# Vigyl v1.0.0 - teams, automation and every platform

This release brings together three months of work since v0.7.0: a desktop
app, company sign-in, Windows proven in CI, a public REST API, plugins,
custom agents, a tamper-evident audit log, alerts in the phone app, and
an end-to-end encrypted relay for servers behind NAT, and `vigyl cluster`
for running one request on many servers.

Everything new that can run commands or accept connections is off by
default. Nothing new can approve a destructive command on its own: a
person still says yes.

## What is new

### Desktop app

A Vigyl window around the local dashboard and terminal, with a menu-bar
(tray) icon to see, start and stop the daemon. It has no shell of its own,
only shows your local dashboard, and `vigyl://` links can only open
screens. Builds for macOS, Linux and Windows come from the Desktop
workflow; they are not signed with a paid certificate, so macOS asks you
to Open Anyway and Windows SmartScreen asks you to Run anyway. See
[docs/DESKTOP.md](docs/DESKTOP.md).

### SAML sign-in (Enterprise)

Team members sign in to a server's dashboard, terminal and the desktop
app with Okta, Google Workspace or Microsoft Entra ID. Each person gets
their own history and approvals. `vigyl saml status|configure|disable`.
The sign-in addresses are on `http://127.0.0.1`; some identity providers
may need https there (see [docs/SAML.md](docs/SAML.md)).

### Team usage (Enterprise)

A dashboard page for the machine owner and listed admins: requests and
commands per person over 30 days, who is on call, and seats. Counts
only, never command text.

### Public REST API

Off by default on `127.0.0.1:8475`. Create keys with
`vigyl api-key create <name> --scope <scope>`; keys are shown once and
stored only as hashes. `POST /v1/commands` runs a request; one that needs
approval answers 202 and the Approve/Deny goes to your Telegram. **An API
key can never approve.** See [docs/API.md](docs/API.md).

### Plugins

Third-party MCP servers from a registry in this repository, each pinned
to an exact version and checksum: `vigyl plugin install <name>` (you
type `yes`), installed with npm's install scripts off and disabled until
`vigyl plugin enable`. Every plugin tool needs approval unless you list it
in `trust_tools`, and a plugin only sees the environment variables it
names. See [docs/PLUGINS.md](docs/PLUGINS.md).

### Custom agents

Your own agents as JSON files: a prompt plus the MCP tools they may use,
called with `/agent <name> <request>` from the app, Telegram, Slack or the
terminal. Their tool calls go through the usual approvals. See
[docs/AGENTS.md](docs/AGENTS.md).

### Audit log and anomaly detection

Every command, approval, sign-in and device, team or webhook change is
written to a hash-chained log in the workspace. `vigyl audit verify`
shows the first entry that was edited, removed or reordered; `list` and
`export` (CSV or JSON lines) read it. Entries never contain keys or
secrets. Anomaly detection learns each server's normal CPU, memory, disk
and service response times and alerts on spikes; it is off by default.
See [docs/AUDIT.md](docs/AUDIT.md).

### Alerts in the phone app

Log-watcher, health and PagerDuty escalation alerts now reach the app: a
banner for errors and an Alerts list on the Agents tab. At most 20 a
minute per phone.

### An end-to-end encrypted relay

The daemon can dial out to a relay, so the phone reaches a server behind
NAT with no open port. The phone and the daemon keep their existing
signed handshake and then encrypt every frame with AES-256-GCM, using
keys derived from that device's secret, which the relay never has: the
relay sees only who connects to which room, sizes and timing. Credentials
travel in headers, never the URL. The relay is a separate package
(`packages/relay`, not on npm) to deploy yourself; `vigyl relay
status|enable|disable` on the daemon. See [docs/RELAY.md](docs/RELAY.md).

### vigyl cluster

Group servers and run one request on all of them:
`vigyl cluster run web "df -h"`. Each member is called on its own REST
API with its own `commands:run` key, read from an environment variable
named in the cluster file (the file never holds a key). https is
required except on this machine, redirects are refused, and anything
destructive waits for each server's own people: the cluster command can
never approve. See [docs/CLUSTER.md](docs/CLUSTER.md).

### Windows and ARM, proven in CI

A Platforms workflow installs and tests Vigyl on Linux x64, Linux ARM64,
macOS and Windows x64, including a fresh global install and
`vigyl doctor --pty`. See [docs/WINDOWS.md](docs/WINDOWS.md) and
[docs/ARM.md](docs/ARM.md).

## What changed

- On Windows, a command Vigyl kills now stops with its whole process tree
  (`taskkill`), even where node-pty's own kill fails.
- `vigyl doctor --pty` returns on hosts with no console.
- Self-heal can now fix a Node `ReferenceError` (`x is not defined`) and
  "is not a function": it finds the file and line in the workspace.
- A config value that is exactly `${NAME}` now takes that environment
  variable instead of being passed as literal text.
- `vigyl doctor` adds read-only security checks (file modes, listeners on
  non-loopback addresses).

## Security, plainly

The app's direct connection still has no TLS: use a trusted network or a
VPN, or the relay. Through the relay, frames are end-to-end encrypted. Everything listed above that
listens on the network or runs commands is off until you turn it on.

## Install or upgrade the daemon

```bash
npm install -g @vigylx/cli
```

On Linux, install the build tools first (`sudo apt install -y
build-essential python3` on Debian, Ubuntu or Raspberry Pi OS). If you are
upgrading, restart the daemon after the install.

```bash
vigyl stop
vigyl start
```

The public npm packages are `@vigylx/cli`, `@vigylx/daemon`, `@vigylx/slm`
and `@vigylx/mcp-servers`. The website, billing server, desktop app and
relay are not on npm.

## Known limits

- vigyl.dev, the billing server and the relay are not deployed yet, so the
  portal, Enterprise checkout, referrals and relay connections are not
  reachable.
- Team features, SAML, PagerDuty, Datadog metrics, plugins and the API
  have not yet been tested against real accounts end to end.
- The app is not in any store.

## Open source

Vigyl is licensed under AGPL-3.0. The code is at
https://github.com/ankithm-113/vigyl.

- Ankith
