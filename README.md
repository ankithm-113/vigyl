# Vigyl

**A mobile-first AI SRE. Your infrastructure, in your pocket.**

Four AI agents run on your own server, and you command them in plain English
from the Vigyl app on your phone. Type "run the test suite" and it runs. Type
"deploy to staging" and it deploys. If a build fails, Vigyl reads the error,
fixes the file and runs it again. Anything destructive waits for your approval,
behind your fingerprint or Face ID.

```
you    ▸ run the build
vigyl  ▸ ▶ Running (attempt 1/4): npm run build
       ▸ ✗ Failed (exit 1) — build_error: src/app.ts(12,5): error TS2304
       ▸ 🔧 Asking the model for a fix...
       ▸ ✍ Patched src/app.ts: added the missing import
       ▸ ▶ Running (attempt 2/4): npm run build
       ▸ ✅ Done — succeeded on attempt 2 after self-healing.
```

---

## Status

**v2.0.0 (the whole expansion: features 1-193 from months 11-23; v1.0.0 completed months 1-10).** Built and
tested, but young. Read [What is not proven yet](#what-is-not-proven-yet)
before pointing it at anything you care about.

What works today:

- **The app (Android, iPhone via Expo Go):** a command bar with live output,
  approvals on the phone, your command history, several servers in one app,
  and a live view of what each agent is doing.
- **Four agents** on your server: Supervisor (works out what to run), Machine
  Peer (runs it in a real terminal), Monitor (classifies failures) and MCP Guy
  (talks to your cloud services).
- **Self-healing builds:** up to 3 fix-and-retry attempts on a failure.
- **Nine cloud integrations:** GitHub, Firebase, Postgres, Vercel, Railway,
  Supabase, AWS CloudWatch, Datadog and PagerDuty. Write actions need approval.
  Datadog and PagerDuty still need testing with real accounts.
- **Prometheus and Grafana:** PromQL, alerts and targets (all read-only), and
  Grafana dashboards, alerts and Loki logs with approved annotations and
  silences ([docs/PROMETHEUS.md](docs/PROMETHEUS.md),
  [docs/GRAFANA.md](docs/GRAFANA.md)). Not yet tested against live servers.
- **Containers and infrastructure as code:** Docker ([docs/MCP-DOCKER.md](docs/MCP-DOCKER.md)),
  Helm ([docs/MCP-HELM.md](docs/MCP-HELM.md)), Terraform ([docs/MCP-TERRAFORM.md](docs/MCP-TERRAFORM.md))
  and Pulumi ([docs/MCP-PULUMI.md](docs/MCP-PULUMI.md)). Upgrades, applies and `pulumi up` run only a
  preview you approved. Not yet tested against real clusters or clouds.
- **[Nomad](docs/MCP-NOMAD.md)** shows queued, running and failed allocations
  by task group for one configured job (read-only).
- **ArgoCD** (`vigyl-mcp-argocd`): application status, drift and history;
  sync and rollback only with approval ([docs/ARGOCD.md](docs/ARGOCD.md)).
  Not yet tested against a real ArgoCD.
- **Kubernetes** (`vigyl-mcp-kubernetes`, wraps your `kubectl`): pods, logs,
  events and rollouts; scale, restart, limit raises, apply and pod deletion
  only with approval ([docs/KUBERNETES.md](docs/KUBERNETES.md)). Not yet
  tested against a real cluster.
- **More clouds and observability (Month 12, not yet tested with real accounts):**
  [Cloudflare](docs/integrations/CLOUDFLARE.md), [DigitalOcean](docs/integrations/DIGITALOCEAN.md),
  [Hetzner](docs/integrations/HETZNER.md), [Sentry](docs/integrations/SENTRY.md),
  [New Relic](docs/integrations/NEWRELIC.md) and [Better Stack](docs/integrations/BETTERSTACK.md).
- **CI servers:** GitLab, Jenkins, CircleCI and Azure DevOps: pipelines, the
  last lines of job logs (fenced as untrusted data), and approved retries, builds
  and comments. Not yet tested with real accounts. Setup and least-privilege
  tokens: [GitLab](docs/MCP-GITLAB.md), [Jenkins](docs/MCP-JENKINS.md),
  [CircleCI](docs/MCP-CIRCLECI.md), [Azure DevOps](docs/MCP-AZURE-DEVOPS.md).
- **Google Cloud:** Cloud Run, GKE, Cloud Logging and Pub/Sub, with an
  approved traffic rollback and publish ([docs/GCP.md](docs/GCP.md)).
- **Azure:** VMs, AKS, App Service, Monitor metrics and the activity log, with
  approved VM start, restart, stop and deallocate and web app restart
  ([docs/AZURE.md](docs/AZURE.md)). Neither is tested against a live account yet.
- **Kubernetes playbooks and deploy watch:** `/k8s heal <namespace>` reads pods
  and walks a playbook for OOMKilled, crash loops, image pulls, pending volumes
  and failing readiness probes; every change asks first. After a deploy, Vigyl
  can watch health and propose a rollback for you to approve, never run one
  ([docs/KUBERNETES-SELF-HEAL.md](docs/KUBERNETES-SELF-HEAL.md),
  [docs/DEPLOY-WATCH.md](docs/DEPLOY-WATCH.md)). Not yet tested on a live cluster.
- **Tickets and incidents (Month 14, not yet tested with real accounts):**
  [Jira](docs/integrations/JIRA.md), [Linear](docs/integrations/LINEAR.md),
  [Opsgenie](docs/integrations/OPSGENIE.md), [incident.io](docs/integrations/INCIDENTIO.md)
  and [ServiceNow](docs/integrations/SERVICENOW.md): search and read, with approved
  tickets, comments, acks, status changes and closes.
- **Slack** (off by default) lets allow-listed members run commands and approve
  their own requests. We have yet to test it in a real workspace.
- **Local dashboard:** `vigyl dashboard` gives you command history and output,
  with secrets redacted, and a terminal page to run and approve commands from
  the browser (127.0.0.1 only).
- **Plans:** Free (100 commands a month), Pro and Team.

*Vigyl started as a Telegram bot to prove the loop worked. The app is the
product; the bot is still there for testing.*

---

## Install

```bash
npm install -g @vigylx/cli
```

Or the one-liner:

```bash
curl -fsSL https://raw.githubusercontent.com/ankithm-113/vigyl/main/scripts/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/ankithm-113/vigyl/main/scripts/install.ps1 | iex
```

Requires **Node 20 or newer**. Works on Linux, macOS and Windows.
Raspberry Pi or an ARM cloud server: see [docs/ARM.md](docs/ARM.md).
Windows without WSL: see [docs/WINDOWS.md](docs/WINDOWS.md).
A desktop window and tray icon for the local dashboard (unsigned, early): see [docs/DESKTOP.md](docs/DESKTOP.md).

## Set up

**1. Run the wizard** in the project you want to control:

```bash
cd ~/my-project
vigyl init
```

It asks for an OpenAI API key (Anthropic also works; see
[Choosing a model](#choosing-a-model)) and checks it against the live service
before writing anything. It then offers to set up a Telegram bot, which is
optional: without one the daemon runs through the app, the dashboard, Slack and
the API (see [Telegram is optional](docs/CONFIGURATION.md#telegram-is-optional)).

**2. Turn on the app connection** in `vigyl.config.json` (`"ws": { "enabled":
true }`) and add your phone:

```bash
vigyl device add "my phone"
```

It prints a device ID and a secret, shown once. Anyone holding the secret can
run commands on this machine, so keep it to yourself.

**3. Start it:**

```bash
vigyl start
```

**4. Open the app**, tap **SERVERS → ADD SERVER**, and enter the host, port
`8472`, the device ID and the secret. Full walkthrough:
[docs/PHONE-TEST.md](docs/PHONE-TEST.md).

## Commands

| Command | What it does |
|---|---|
| `vigyl init` | Setup wizard with live credential checks |
| `vigyl doctor` | Check everything, including live credentials |
| `vigyl device add\|list\|revoke` | Manage the phones allowed to connect |
| `vigyl start` / `stop` / `status` | Run, stop or check the daemon |
| `vigyl logs -f` | Follow the daemon log |
| `vigyl analyze --file <path> [--json]` or `vigyl analyze --service <name> [--json]` | Analyse up to 500 recent log lines and suggest fixes without running them |
| `vigyl dashboard [--open]` | Link to the local dashboard: history, output and a terminal (127.0.0.1; SSH-tunnel from elsewhere) |
| `vigyl saml status\|configure\|disable` | SAML sign-in to the dashboard with Okta, Google Workspace or Entra, one owner per person (Enterprise; [docs/SAML.md](docs/SAML.md)) |
| `vigyl license status\|activate` | Plan, usage and licence keys |
| `vigyl agent create\|list\|show\|validate\|run\|remove` | Custom agents: your prompt plus the MCP tools it may use, called with `/agent <name> <request>`; tool calls still need the usual approvals ([docs/AGENTS.md](docs/AGENTS.md)) |
| `vigyl audit verify\|list\|export` | The tamper-evident audit log: who ran, approved, added or signed in ([docs/AUDIT.md](docs/AUDIT.md)) |
| `vigyl runbook list\|show\|validate\|run` | Runbooks: your fix-it steps as Markdown, `/runbook run <id>` from any channel; every write step asks first ([docs/RUNBOOKS.md](docs/RUNBOOKS.md)) |
| `vigyl catalog list\|show\|graph\|impact\|validate` | Service catalog: owners, tiers, dependencies; feeds alert triage, SEV1-SEV4 ([docs/CATALOG.md](docs/CATALOG.md)) |
| `vigyl incident list\|show\|open\|status\|resolve\|timeline\|postmortem\|similar\|update`, `vigyl status-page build` | Incidents: a merged timeline, postmortem drafts, "seen this before?" search on this machine, stakeholder updates that ask before sending, and a static status page ([docs/INCIDENTS.md](docs/INCIDENTS.md), [docs/STATUS-PAGE.md](docs/STATUS-PAGE.md)) |
| `vigyl oncall list\|add\|remove` | The on-call schedule: who may also approve teammates' requests during their shift |
| `vigyl slack connect\|status\|disconnect` | Set up Slack: tokens to `.env`, only allow-listed members can command |
| `vigyl webhook create` / `list` / `delete` / `enable` / `disable` / `allow-destructive` | Signed incoming webhooks for Zapier, n8n or Make (off until `webhooks.enabled`) |
| `vigyl api-key create` / `list` / `revoke`, `vigyl api status` | REST API keys for CI and scripts; keys never approve (off until `api.enabled`; [docs/API.md](docs/API.md)) |
| `vigyl cluster create\|add\|remove-member\|list\|show\|delete\|run` | Run one request on a group of servers through their REST APIs, each with its own key from an env variable; approvals stay on each server ([docs/CLUSTER.md](docs/CLUSTER.md)) |
| `vigyl plugin search\|info\|install\|list\|enable\|disable\|remove` | Third-party MCP plugins from the bundled registry: pinned, no install scripts, integrity-checked, installed disabled, every tool approved ([docs/PLUGINS.md](docs/PLUGINS.md)) |
| `vigyl integrations [--check] [--json]` | Each MCP server: configured (env names only), reachable (`--check` starts it and lists its tools), last success and last error |
| `vigyl mcp scaffold <name>` | In a Vigyl checkout: a new MCP server and its test from the template (risk tags, fencing, timeout, size cap) plus its `vigyl-mcp-<name>` bin |

`vigyl doctor` is the fastest way to find out why something is not working.

## How it works

```
Vigyl app ──▶ daemon ──▶ Supervisor ──▶ model (OpenAI / Anthropic)
                │                       (what should run?)
                ├──▶ approval gate      (your fingerprint for anything destructive)
                ├──▶ security           path sandbox + command policy
                ├──▶ MCP Guy            your cloud services
                └──▶ self-heal ──▶ Machine Peer ──▶ your shell
                         │                │
                         │                └──▶ Monitor (classify the failure)
                         └──▶ Supervisor (propose a patch)
```

1. Your message goes to the model, which turns it into one shell command,
   returned as schema-validated structured output.
2. The command is checked against the security policy and the approval rules.
3. Anything destructive comes to your phone for approval.
4. Otherwise it runs in a real terminal session, confined to your workspace.
5. On failure, the output is classified and, when a file edit can fix it, the
   model sees the failing file plus the local files it imports and proposes a
   patch. The patch is validated against the sandbox before it is written, and
   the command runs again, up to 3 retries.

## Safety

Vigyl runs real commands on your server, so it is worth knowing exactly what
holds it in. The short version:

- **Path sandbox.** Every path is canonicalised (symlinks resolved) and checked
  for containment inside your workspace. This is a real boundary.
- **Approval gate.** Destructive actions need a button press. The rules are
  yours, and they run independently of the model's own judgement.
- **Patches are validated before they are written.** A proposed fix that points
  outside the workspace is rejected and logged, and the original file is backed
  up before any overwrite.
- **The command blocklist is a speed bump, not a boundary.** It catches
  accidents. What actually contains a hostile command is the workspace
  confinement, running as a non-root user, and the approval gate.

Full detail, including the threat model and what Vigyl does *not* protect
against: **[docs/SECURITY.md](docs/SECURITY.md)**.

## Configuration

`vigyl init` writes `vigyl.config.json`. Everything has a sensible default;
full reference in **[docs/CONFIGURATION.md](docs/CONFIGURATION.md)**.

```jsonc
{
  "workspace_root": "/home/you/my-project",
  "ws": { "enabled": true, "port": 8472, "host": "127.0.0.1" },
  "provider": "openai",
  "openai": { "api_key": "…", "model": "gpt-4o-mini" },
  "hitl": {
    "require_for": ["production", "env", "delete", "migrate", "push"],
    "timeout_seconds": 300
  },
  "self_heal": { "enabled": true, "max_retries": 3, "context_lines": 80 },
  "monitor": { "enabled": true, "interval_seconds": 300, "disk_percent": 85 }
}
```

**This file holds two live credentials.** `vigyl init` writes it `0600` and adds
it to `.gitignore`.

### Choosing a model

OpenAI is the default. To use Anthropic instead, set `ANTHROPIC_API_KEY` and
leave `OPENAI_API_KEY` unset (Vigyl picks whichever key it finds, preferring
OpenAI), or force it with `VIGYL_PROVIDER=anthropic`. `VIGYL_MODEL` overrides the
model for whichever provider is active. Details in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#choosing-a-provider).

## What is not proven yet

Being straight with you, because it runs commands on your server:

- **Real-world mileage is small.** The self-heal loop has been run end to end
  against `gpt-4o-mini` on real failures (a TypeScript error, a failing test, a
  bug two imports deep) and the app has passed a full phone test, but this is
  early software used by a handful of people.
- **The app connects over your own network.** The connection is plain `ws://`
  on a trusted LAN or a VPN such as Tailscale; it is not encrypted. See
  [docs/CONFIGURATION.md](docs/CONFIGURATION.md).
- **The app is not in the stores yet.** Install the Android build from source
  ([docs/BUILDING-THE-APP.md](docs/BUILDING-THE-APP.md)); iPhone works through
  Expo Go.
- **Self-heal edits one file per attempt**, and only files under 60 KB that it
  was shown in full.
- **Anthropic is supported but only OpenAI has been run live.**

## Troubleshooting

Start with `vigyl doctor`. Common problems and fixes:
**[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)**.

## Development

```bash
git clone https://github.com/ankithm-113/vigyl && cd vigyl
npm install
npm run build
npm test
```

Monorepo: `packages/daemon` is the library, `packages/cli` owns the `vigyl`
binary. Current build status and design decisions live in
[PROGRESS.md](PROGRESS.md).

## Licence

**AGPL-3.0-only** from v0.1.1 onwards. Copyright (c) 2026 Ankith M.

You may use, modify and self-host it freely. If you run a modified version as a
network service, the AGPL requires you to publish your changes.

v0.1.0 on npm was published under MIT, and that release stays MIT — a licence
cannot be revoked retroactively.
