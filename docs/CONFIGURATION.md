# Configuration

`vigyl init` writes `vigyl.config.json` in the directory you run it from. Every
field except the model credentials and `workspace_root` has a default. A
Telegram bot token is optional: without one, Telegram is off and you use the
app, the dashboard, Slack or the API.

## Precedence

Highest wins:

1. Environment variables
2. `vigyl.config.json`
3. Schema defaults

A `.env` file in the working directory is loaded at startup. Real environment
variables always beat `.env`.

## Full reference

```jsonc
{
  // Absolute path. Vigyl cannot read or write outside this directory.
  // Canonicalised at load time, so symlinks are resolved once, up front.
  "workspace_root": "/home/you/my-project",

  // Optional. Leave bot_token empty (or the whole block out) and Telegram is
  // off: no bot is built, nothing polls, and alerts, approvals and reports go
  // to the app, Slack and the dashboard only. See "Telegram is optional" below.
  "telegram": {
    "enabled": true,                  // default: true when bot_token is set, false otherwise
    "bot_token": "123456789:AA...",   // from @BotFather
    "allowed_chat_ids": [12345678]    // everyone else is refused
  },

  // Which model vendor to use: "openai" (default) or "anthropic". Only the
  // matching block below is required.
  "provider": "openai",

  "openai": {
    "api_key": "sk-...",
    "model": "gpt-4o-mini"            // chosen for latency and cost
  },

  // Optional unless provider is "anthropic".
  "anthropic": {
    "api_key": "sk-ant-...",
    "model": "claude-haiku-4-5"
  },

  "hitl": {
    // Approval is required if a command contains any of these, regardless of
    // what the model thinks. Case-insensitive substring match.
    "require_for": ["production", "env", "delete", "migrate", "push"],
    "timeout_seconds": 300            // how long an approval stays valid
  },

  "self_heal": {
    "enabled": true,
    "max_retries": 3,                 // HARD CAP is 3; larger values are clamped
    "context_lines": 80               // output lines sent to the model on failure
  },

  "monitor": {
    "enabled": true,
    "interval_seconds": 300,          // how often to check
    "cooldown_seconds": 3600,         // minimum gap between repeats of one alert
    "cpu_percent": 90,
    "memory_percent": 90,
    "disk_percent": 85,
    "anomaly": {
      "enabled": false,               // learn normal levels, alert on unusual highs
      "window_samples": 100,          // readings kept per metric
      "min_samples": 20,              // readings before anything is judged
      "warn_sigma": 3,
      "critical_sigma": 4,
      "consecutive": 2,               // high readings in a row before an alert
      "cooldown_minutes": 30          // at most one anomaly alert per metric per this
    }
  },

  "audit": {
    "retention_days": 365             // audit month files older than this are deleted at start
  },

  "incidents": {
    "default_severity": "SEV3",       // what /incident open uses without a SEV word
    "timeline_lead_minutes": 30,      // how far before the start the timeline looks
    "memory": { "embeddings": false }, // off: incident search is local BM25, nothing is sent
    "status_updates": {
      "next_update_minutes": 30       // the "next update within" promise in the drafts
      // slack_webhook_url and webhook_url come only from .env (see below)
    }
  },

  "status_page": {
    "title": "Service status",
    "history_days": 90,
    "services": [                     // the ONLY services the page shows, by public name
      { "name": "API", "incident_services": ["api", "api-worker"] }
    ]
  },

  "billing": {
    "url": "https://billing.vigyl.dev",
    "free_command_limit": 100
  },

  "dashboard": {
    "enabled": true,                  // local web page: command history and output
    "port": 8473,                     // 1024-65535; always bound to 127.0.0.1
    "terminal": false                 // run commands from the page; off until you turn it on
  },

  "saml": {
    "enabled": false,                 // SSO into the dashboard (Enterprise licence); off until you turn it on
    "idp": {
      "metadata_file": "/abs/path/idp-metadata.xml"   // or: entry_point + issuer + cert_file (absolute paths)
    },
    "allowed_email_domains": ["example.com"],   // required when enabled; exact domains, no subdomains
    "admin_emails": [],               // SAML users who may open the Team usage page (/team)
    "required": false,                // true: a visit without a session goes straight to the IdP
    "session_hours": 8                // 1-24
    // set it up with `vigyl saml configure`; see docs/SAML.md
  },

  "slack": {
    "enabled": false,                 // off unless you turn it on
    "allowed_user_ids": ["U0123ABCD45"],   // Slack member ids; everyone else is ignored
    "allowed_channel_ids": [],        // empty: any conversation the bot is in
    "team_id": "T0123ABCD45",         // pins the workspace
    "trigger_prefix": "!vigyl",
    "notify_channel_id": ""           // optional channel for self-heal notices
    // bot_token and app_token come from .env: SLACK_BOT_TOKEN, SLACK_APP_TOKEN
  },

  "relay": {
    "enabled": false,                 // reach this machine from the app on any network; off until you turn it on
    "url": ""                         // wss:// origin, e.g. wss://relay.vigyl.dev (ws:// only to 127.0.0.1)
    // needs a paid licence; frames are end-to-end encrypted: see docs/RELAY.md and `vigyl relay`
  },

  "webhooks": {
    "enabled": false,                 // incoming webhooks (Zapier, n8n, Make); off until you turn it on
    "host": "127.0.0.1",              // a non-loopback address is logged as a warning: plain HTTP
    "port": 8474
    // the webhooks themselves are in .vigyl/webhooks.json: see `vigyl webhook`
  },

  "ci_heal": {
    "enabled": false,                 // CI failure self-heal; off until you turn it on (config file only)
    "repos": [],                      // allow-list: "owner/repo", "github:owner/repo", "gitlab:group/project"
    "max_open_prs": 3                 // open vigyl/ci-fix-* pull requests per repo, at most
    // every re-run and pull request is approved by a person: see docs/CI-HEAL.md
  },

  "api": {
    "enabled": false,                 // the REST API for CI and scripts; off until you turn it on
    "host": "127.0.0.1",              // a non-loopback address is logged as a warning: plain HTTP
    "port": 8475,
    "requests_per_minute": 60         // per API key
    // keys are in .vigyl/api-keys.json (hashed): see `vigyl api-key` and docs/API.md
  },

  "analyze": {
    "paths": [],                      // absolute files or folders a REMOTE /analyze may read, beyond the workspace
    "watch": {
      "enabled": false,               // the log watcher; off until you turn it on, and only here
      "files": [],                    // [{ "path": "/var/log/app.log", "name": "app", "level": "error" }]
      "max_alerts_per_minute": 3      // per file; the rest are summarised as "and N more"
    }
  },

  "escalation": {
    "pagerduty": {
      "enabled": false,               // page PagerDuty when self-heal gives up; off until you turn it on
      "max_per_hour": 10              // at most this many events an hour (1-60)
      // the routing key comes from .env: PAGERDUTY_ROUTING_KEY (refused here)
    }
  },

  "metrics": {
    "datadog": {
      "enabled": true,                // the app's metrics widget; used only with a Datadog server in mcp_servers
      "cache_seconds": 60,            // one snapshot shared by every device for this long (10-3600)
      "queries": [                    // 1-8; these three are the default
        { "name": "CPU", "query": "avg:system.cpu.user{*}", "unit": "%", "warn": 80, "critical": 95 },
        { "name": "Memory", "query": "avg:system.mem.pct_usable{*} * 100", "unit": "%", "warn": 20, "critical": 10, "lower_is_worse": true },
        { "name": "Load", "query": "avg:system.load.1{*}", "unit": "", "warn": 4, "critical": 8 }
      ]
    }
  },

  // Month 13. Both blocks are optional; these are the defaults.
  "runbooks": {
    "suggest": true                   // an alert matching a runbook's triggers offers a Run button (never runs it)
  },

  "triage": {
    "work_hours_start": 8,            // local hour, 0-23
    "work_hours_end": 20,             // local hour, 1-24, after the start
    "weekends_off": true              // Saturday and Sunday are outside working hours
  },

  // Month 16. Both blocks are optional; these are the defaults.
  "schedules": {
    "enabled": true,
    "timezone": "",                   // default zone for /schedule text that names none; '' = this machine's zone
    "grace_minutes": 10,              // a run missed while the daemon was down runs once on start if at most this old
    "tick_seconds": 30                // how often schedules and workflow cron triggers are checked
  },

  "workflows": {
    "enabled": true,                  // off: no cron or alert triggers, no dashboard editor
    "alert_cooldown_seconds": 300     // one alert-triggered run per workflow per this many seconds
  },

  // Month 16. Optional; these are the defaults (recordings off, time saved hidden).
  "recordings": {
    "enabled": false,                 // record each command's output as an asciinema .cast, redacted first
    "retention_days": 30,             // delete recordings last written longer ago than this
    "max_mb": 500,                    // keep .vigyl/recordings under this; one recording stops at a quarter
    "terminal": true                  // also record dashboard terminal sessions
  },

  "analytics": {
    "minutes_per_heal": 0             // your assumption for "estimated time saved"; 0 hides it
  },

  "daemon": {
    "log_level": "info",              // debug | info | warn | error
    "log_retention_days": 7
  }
}
```

Unknown keys are an **error**, not silently ignored. A typo like
`telegram_bot_token` at the top level tells you so, rather than starting a
daemon with no token.

## Telegram is optional

Vigyl started with Telegram as its only interface; the app (`ws`), the
dashboard, Slack and the API now do everything it does. Telegram is on when
`telegram.bot_token` is set (from the file or `TELEGRAM_BOT_TOKEN`), and off
when it is empty. `telegram.enabled: false` turns a configured bot off without
deleting the token; `enabled: true` with no token is a config error.

With Telegram off:

- No bot is built and nothing polls. The daemon logs `Telegram off: no bot
  token` once at start.
- Everything Telegram used to receive (health alerts, runbook suggestions,
  schedule and workflow reports, approval prompts for API keys, CI webhooks and
  proposals) goes to the app's alert feed and approval list, and to Slack when
  `slack.notify_channel_id` is set. Nothing is sent to Telegram.
- Approvals are unchanged otherwise: there are no chat approvers, so a request
  with no chat of its own is approved in the app (a destructive one always was).
- `vigyl doctor` shows `Telegram token: off (no token)` as a pass, and
  `vigyl init` asks whether to set up a bot at all (default no).

With Telegram on, if long polling stops unexpectedly (a revoked token, a long
network outage): when the app's WebSocket server is up, the daemon logs it,
sends the app one alert, and retries with backoff (5 s, 15 s, 1 min, then every
5 min), and the app gets "Telegram is back" when it recovers. When the
WebSocket server is not up, Telegram was the only way in, so the daemon exits
as before and `vigyl start` (or your process supervisor) decides on a restart.

## Service liveness alerts

`monitor.services` is empty by default. Each entry needs a `name` and either a
`url` or a `port`; unknown keys are rejected.

```jsonc
"monitor": {
  "enabled": true,
  "interval_seconds": 300,
  "services": [
    { "name": "api",    "url": "http://localhost:3000/health" },
    { "name": "redis",  "port": 6379 },
    { "name": "db",     "host": "10.0.0.5", "port": 5432 }
  ]
}
```

Checked on the same tick as CPU, memory and disk. A `url` counts as up on any
response under 500 — the question is "is it alive", not "is this route right" —
and 5xx alerts, because up-but-broken is worth knowing. A `port` counts as up if
a TCP connection completes; `host` defaults to `127.0.0.1`. Each probe gives up
after 5 seconds.

Alerts are per service, so one dead service does not mute another, and a service
that recovers clears its cooldown — the next failure reports immediately instead
of waiting out `cooldown_seconds`.

## Anomaly alerts

`monitor.anomaly` is off by default. Turned on, every health tick also feeds CPU,
memory, disk and each answering service's probe latency (ms) into a rolling
window per metric, kept in `.vigyl/baselines.json` (0600, replaced atomically,
validated on load; a bad file is ignored and learning starts again).

A reading is compared with the window it has not joined yet:

- nothing is judged until `min_samples` readings are in;
- the spread used is the window's standard deviation, but never less than a
  floor: 1% of the usual level, or 2 points for CPU, 1 for memory, 0.5 for disk
  and 5 ms for a service. A metric that never moves never alerts;
- only readings above the usual level count;
- an alert needs `consecutive` readings in a row at `warn_sigma` or more, and is
  `critical` at `critical_sigma`;
- each metric alerts at most once per `cooldown_minutes`, independently of the
  threshold alerts and their `cooldown_seconds`.

Short spikes are kept out of the window, so they do not widen the spread they
are judged by; a new level that lasts 10 readings is learned. Anomaly alerts go
where health alerts go: the chats that sent `/monitor on`.

## Kubernetes playbooks

`/k8s heal <namespace> [deployment]` works whenever the Kubernetes MCP server is
connected. The `kubernetes` section only turns on the monitor hook, which reads
pods on the health interval and asks before starting any playbook. Off by
default; see [KUBERNETES-SELF-HEAL.md](KUBERNETES-SELF-HEAL.md).

```json
{
  "kubernetes": {
    "playbooks": {
      "enabled": false,
      "namespaces": [],
      "memory_increase_percent": 25
    }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `playbooks.enabled` | `false` | Check pods in `namespaces` every `monitor.interval_seconds` and ask about new incidents. |
| `playbooks.namespaces` | `[]` | Namespace names (at most 20). Needs at least one when enabled. |
| `playbooks.memory_increase_percent` | `25` | What the OOMKilled playbook proposes to add to a memory limit (1-100). |

## Deploy watch

After a successful deploy, watch health and propose (never run) a rollback on a
regression. Off by default; see [DEPLOY-WATCH.md](DEPLOY-WATCH.md).

```json
{
  "deploy_watch": {
    "enabled": false,
    "minutes": 5,
    "ratio": 3,
    "interval_seconds": 30
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Watch after each deploy. |
| `minutes` | `5` | How long to watch (1-60). |
| `ratio` | `3` | Error rate (or probe latency) this many times the pre-deploy baseline is a regression (1.5-100). |
| `interval_seconds` | `30` | Seconds between readings (5-300). |
| `error_rate` | none | Optional `{ "source": "prometheus" or "datadog", "query": "..." }`, read through that MCP server. Without it only `monitor.services` probes are watched. |

There is no setting that rolls back, or starts a playbook, without a person.
## CI failure self-heal

`ci_heal` is off by default. Turned on, a failed CI run on an allow-listed
repository (a GitHub or GitLab webhook made with
`vigyl webhook create --source github|gitlab`, or `/ci heal` from a chat) is
read through the github or gitlab MCP server, classified, and turned into one
approval request: a re-run for a flaky failure, or a pull request from a new
`vigyl/ci-fix-<id>` branch for a test, dependency, lint or build failure.
Nothing runs or is written until a person approves; nothing is ever merged.
Each commit is healed once, and at most `max_open_prs` Vigyl pull requests may
be open per repository. Setup, token scopes and webhooks:
[CI-HEAL.md](CI-HEAL.md).

## Investigation

`/investigate` and `vigyl investigate` ([INVESTIGATE.md](INVESTIGATE.md)) are on
by default. They only ever run read tools and the fixed list of read commands;
these settings bound how much and how long:

```json
"investigate": {
  "enabled": true,
  "max_hypotheses": 5,
  "max_checks_per_hypothesis": 3,
  "max_parallel_checks": 4,
  "check_timeout_seconds": 20,
  "total_timeout_seconds": 120,
  "window_minutes": 30,
  "analyze_logs": true,
  "change_sources": [
    { "tool": "vercel_deployments", "args": { "projectId": "prj_..." } },
    { "tool": "argocd_app_history", "args": { "name": "web" } },
    { "tool": "recent_commits", "kind": "commit" }
  ]
}
```

| Field | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | `false` refuses every investigation |
| `max_hypotheses` | 5 | 1-5 | causes the model may propose |
| `max_checks_per_hypothesis` | 3 | 1-5 | checks per cause |
| `max_parallel_checks` | 4 | 1-4 | checks running at once |
| `check_timeout_seconds` | 20 | 2-120 | one check, and one change source |
| `total_timeout_seconds` | 120 | 10-600 | all checks together; later ones are skipped |
| `window_minutes` | 30 | 5-1440 | how far before the incident changes and alerts are looked for |
| `analyze_logs` | `true` | | with `--service`, run the log analyzer on it (one more model call) |
| `change_sources` | `[]` | up to 20 | deploy and commit list calls; empty means GitHub `recent_commits` only |

Each `change_sources` entry is a tool, its arguments, and optionally `kind`
(`deploy`, `commit`, `config` or `scale`; tools with "commit" in the name
default to `commit`, the rest to `deploy`). A source naming a tool that is not
read-only is refused when it would run, and the refusal is in the audit log.

## Secrets gate

Scan the workspace with your own `gitleaks` before every deploy and stop the
deploy when it finds a secret. Off by default; see [SECURITY-SCANS.md](SECURITY-SCANS.md).

```json
{
  "secrets_gate": { "enabled": false, "block": true, "timeout_seconds": 120 }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Run `gitleaks detect --no-git --redact` on the workspace before each deploy command and deploy tool. |
| `block` | `true` | Stop the deploy on findings (or when gitleaks fails). `false` reports and lets it go on. |
| `timeout_seconds` | `120` | How long a scan may take (5-900). |

A missing gitleaks never blocks: the daemon warns once and the deploy goes to
its normal approval.

## Developer workflow

Previews, deploy freezes, canaries and dependency upgrades (part 2,
features 85-90). Optional; every key has a default. See
[PREVIEWS.md](PREVIEWS.md), [DEPLOY-FREEZE.md](DEPLOY-FREEZE.md),
[CANARY.md](CANARY.md) and [DEPENDENCIES.md](DEPENDENCIES.md). The freeze
windows themselves live in `.vigyl/freezes.json` (`vigyl freeze add`), and
the feature-flag servers are ordinary `mcp_servers` ([FEATURE-FLAGS.md](FEATURE-FLAGS.md)).

```json
{
  "dev_workflow": {
    "previews": { "vercel_projects": [], "github_repos": [], "gitlab_projects": [], "forgotten_days": 7, "daily_check": true },
    "freeze": { "override_minutes": 30 },
    "canary": { "watch_minutes": 10, "interval_seconds": 60, "ratio": 2 },
    "deps": { "test_timeout_minutes": 15, "install_timeout_minutes": 10 }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `previews.vercel_projects` | `[]` | Vercel project ids whose preview deployments `/previews` lists. |
| `previews.github_repos` | `[]` | `owner/repo` whose `pr-*` / `preview-*` environments are previews. |
| `previews.gitlab_projects` | `[]` | `group/project` whose `pr-*` / `preview-*` environments are previews. |
| `previews.forgotten_days` | `7` | A preview older than this (or whose pull request is closed) is forgotten (1-365). |
| `previews.daily_check` | `true` | Send one alert a day listing the forgotten previews. |
| `freeze.override_minutes` | `30` | How long an approved freeze override waits for its one deploy (1-240). |
| `canary.watch_minutes` | `10` | How long each canary step is watched before the next proposal (1-120). |
| `canary.interval_seconds` | `60` | How often the error rate is read during a watch (10-600). |
| `canary.ratio` | `2` | The error rate at this many times the pre-canary baseline is a regression (1.1-100). |
| `deps.test_command` | none | The test command for `/deps upgrade`; otherwise AGENTS.md, then `package.json` `scripts.test`. |
| `deps.test_timeout_minutes` | `15` | How long the tests may run (1-60). |
| `deps.install_timeout_minutes` | `10` | How long `npm install` may run (1-60). |

## Certificate and domain expiry

Check TLS certificates and domain registrations daily and alert at 30, 14, 7
and 1 days. See [CERT-WATCH.md](CERT-WATCH.md).

```json
{
  "cert_watch": {
    "hosts": ["example.com", "api.example.com:8443"],
    "thresholds_days": [30, 14, 7, 1],
    "check_domains": true,
    "propose_renew": false
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Run the daily check when `hosts` is not empty. |
| `hosts` | `[]` | `host` or `host:port` (443 by default), at most 100. IPv4 addresses work; IPv6 does not. |
| `thresholds_days` | `[30, 14, 7, 1]` | Days left at which an alert goes out, once each per host and certificate. |
| `interval_hours` | `24` | Hours between checks (1-168). |
| `check_domains` | `true` | Also read each host's domain expiry from RDAP (rdap.org). Errors leave it empty. |
| `propose_renew` | `false` | With a certificate alert, ask to run `certbot renew` (an approval; never run on its own). |

## Backup verification

Check that Postgres dumps exist, are recent, are readable by `pg_restore`, and
optionally restore into a scratch database. Off by default; see [BACKUP-VERIFY.md](BACKUP-VERIFY.md).

```json
{
  "backup_verify": {
    "enabled": true,
    "jobs": [
      {
        "name": "main",
        "file": "backups/db-*.dump",
        "min_bytes": 1024,
        "max_age_hours": 26,
        "restore": { "scratch_url_env": "BACKUP_SCRATCH_URL", "table": "public.users", "min_rows": 1 }
      }
    ]
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Run every job daily. `vigyl backup verify` works either way. |
| `interval_hours` | `24` | Hours between runs (1-168). |
| `jobs[].name` | required | Lowercase letters, digits, `-` and `_`. |
| `jobs[].file` or `jobs[].dir` | one required | A file or `*`/`?` glob in the workspace (newest match), or the newest file in a workspace directory. |
| `jobs[].min_bytes` | `1024` | Smaller fails. |
| `jobs[].max_age_hours` | `26` | Older fails. |
| `jobs[].restore` | none | Optional full restore: `scratch_url_env` (the NAME of an env var holding the URL), `table` (optional row count target), `min_rows` (default 1), `timeout_minutes` (default 30). The database name must contain `scratch` or `verify`. |

## Built-in server health

The health snapshot, uptime history, log search, port explorer, service map
and capacity forecasts. See [BUILT-IN-HEALTH.md](BUILT-IN-HEALTH.md). The
block is optional; the commands work without it.

```json
{
  "builtin_health": {
    "enabled": true,
    "log_search": { "units": ["nginx", "checkout"] },
    "forecast": { "alerts": true, "alert_within_days": 14, "connections_limit": 4000 }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Keep `.vigyl/uptime.json` and `.vigyl/health-history.json` from the monitor's ticks, and send forecast alerts. |
| `log_search.units` | `[]` | journald units `/logs search` may read (letters, digits, `@ . _ -`, not starting with `-`; at most 50). Files come from `analyze.paths` and `analyze.watch.files`. |
| `forecast.alerts` | `true` | Alert when a resource will be full within `alert_within_days`, once per resource per day. |
| `forecast.alert_within_days` | `14` | 1-90. |
| `forecast.connections_limit` | none | Forecast established TCP connections (Linux) against this limit; without it only the trend is shown. |

The ports baseline is not configured here: approve it on the server with
`vigyl ports baseline`.

## Data masking

Emails, card numbers and JWTs are masked in tool results, alerts and what is
sent to the model; phones and IPv4 addresses are opt-in. On by default; see
[DATA-MASKING.md](DATA-MASKING.md).

```json
{
  "data_mask": {
    "enabled": true,
    "phones": false,
    "ips": false,
    "llm": true,
    "rules": [{ "name": "employee-id", "pattern": "EMP-[0-9]{6}", "replacement": "[employee]" }]
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Off turns all masking off. |
| `emails`, `cards`, `jwts` | `true` | Built-in kinds (cards are Luhn-checked). |
| `phones`, `ips` | `false` | Opt-in kinds. |
| `llm` | `true` | Also mask prompts (tool results are masked at the hub either way). |
| `rules` | `[]` | Up to 50 `{name, pattern, flags, replacement}`; `pattern` is a string compiled with `new RegExp`, at most 500 characters. |

## Databases: SQL console, migration guard, snapshots

The database servers are configured in `mcp_servers` (see
[SQL-CONSOLE.md](SQL-CONSOLE.md), [MIGRATION-GUARD.md](MIGRATION-GUARD.md) and
[DATABASES.md](DATABASES.md)). Server-side settings are environment variables
on the server entry:

| Server | Variable | Meaning |
|---|---|---|
| `vigyl-mcp-database` | `DATABASE_URL` | postgres:// URL. |
| | `VIGYL_DB_ALLOW_RESTORE_TO` | Comma-separated database names `db_restore` may target besides `*scratch*` / `*verify*`. |
| `vigyl-mcp-redis` | `REDIS_URL`, `REDIS_PASSWORD` | rediss:// URL (redis:// only to loopback). |
| | `VIGYL_REDIS_ALLOW_PLAINTEXT` | `true` allows redis:// to other hosts. |
| `vigyl-mcp-clickhouse` | `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` | |
| `vigyl-mcp-elasticsearch` | `ELASTICSEARCH_URL`, `ELASTICSEARCH_API_KEY` or `ELASTICSEARCH_USERNAME` + `ELASTICSEARCH_PASSWORD` | Works for OpenSearch too. |
| `vigyl-mcp-mysql` | `MYSQL_URL`, `VIGYL_MYSQL_TLS` | TLS verified by default; `no-verify` or `false`. |
| `vigyl-mcp-mongodb` | `MONGODB_URL` | Names the database. |

Snapshots go to `<workspace>/.vigyl/backups` (`VIGYL_WORKSPACE` must be set on
the database server for `db_snapshot`, `db_restore` and `migration_check` with a file).

## Audit log

Always on. See [AUDIT.md](AUDIT.md) for what is recorded, the entry format,
`vigyl audit verify|list|export` and the limits of the hash chain.
`audit.retention_days` (default 365) deletes whole month files whose last day is
older than that, when the daemon starts; the newest file is never deleted.

## Policy, grants and compliance export

Not in `vigyl.config.json`. The command policy is `<workspace>/.vigyl/policy.json`
([POLICY.md](POLICY.md)): deny, require approval (optionally from a role) or allow
only some risk levels, by command regex, tool, intent, environment, role, user,
path and time window. It only adds restrictions; an invalid file refuses every
command until `vigyl policy validate` passes. Time-boxed grants (`/grant`) are in
`.vigyl/grants.json` ([JIT-ACCESS.md](JIT-ACCESS.md)) and only lift policy rules
that name them. `vigyl compliance export` writes evidence for a date range
([COMPLIANCE-EXPORT.md](COMPLIANCE-EXPORT.md)).

## Runbooks, catalog and triage

Runbooks live in `<workspace>/.vigyl/runbooks/*.md` and the service catalog in
`<workspace>/.vigyl/catalog.json`; see [RUNBOOKS.md](RUNBOOKS.md) and
[CATALOG.md](CATALOG.md). `runbooks.suggest: false` stops alerts offering runbooks;
it changes nothing else. `triage` only sets working hours: outside them a SEV3
alert is marked as able to wait. SEV1 and SEV2 are always "act now". Every write
or destructive runbook step asks a person whatever is set here.

## Incidents and the status page

See [INCIDENTS.md](INCIDENTS.md) for `/incident`, `/seen-before`, timelines,
postmortems, incident memory and stakeholder updates, and
[STATUS-PAGE.md](STATUS-PAGE.md) for `vigyl status-page build`.
`incidents.memory.embeddings` is off by default and stays local even when on
unless the configured provider offers embeddings (neither built-in one does
yet). The two status-update URLs post to a channel for whoever holds them, so
they are read only from `.env`; a copy in the config file is refused.
`status_page.services` is the whole list of what the page may show: an
incident whose service is not listed there is left off.

## WhatsApp and email intake

Both are off by default and are routes on the webhook listener, so
`webhooks.enabled` must be on, behind a public HTTPS URL.

```jsonc
"channels": {
  "chat_destructive_approval": false   // every chat (Telegram, Slack, Discord, Teams, WhatsApp) approves writes only; destructive goes to the app
},
"whatsapp": {
  "enabled": false,
  "phone_number_id": "",               // Meta's numeric phone number id
  "allowed_numbers": [],               // E.164, "+919800000000"; nobody else is answered
  "alert_template": "",                // template for alerts outside the 24-hour window; "" sends none
  "alert_template_language": "en",
  "max_alerts_per_hour": 10
},
"email_intake": {
  "enabled": false,
  "provider": "generic",               // generic | mailgun | sendgrid
  "allowed_senders": [],               // addresses, or "@domain"
  "run_requests": false                // also run the subject as a read-only investigation
}
```

`WHATSAPP_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`,
`VIGYL_EMAIL_TOKEN` and `MAILGUN_SIGNING_KEY` are read only from `.env`; a
copy in the config file is refused. Email never runs a write. Setup:
[WHATSAPP.md](WHATSAPP.md), [EMAIL-INTAKE.md](EMAIL-INTAKE.md).

## Server memory, approval learning and the second opinion

All three are on by default and read with defaults when the blocks are left
out. See [MEMORY.md](MEMORY.md), [SECOND-OPINION.md](SECOND-OPINION.md) and
[DRY-RUN.md](DRY-RUN.md).

```json
{
  "memory": { "enabled": true, "learn": true },
  "approval_learning": { "enabled": true, "suggest_after": 5 },
  "second_opinion": { "enabled": true, "timeout_seconds": 30 }
}
```

| Field | Default | Notes |
|---|---|---|
| `memory.enabled` | `true` | `/memory`, `/remember`, `/forget` and the facts given to the Supervisor |
| `memory.learn` | `true` | learn from successful commands and fixes; `/remember` works either way |
| `approval_learning.enabled` | `true` | count approve/deny decisions and suggest one policy change |
| `approval_learning.suggest_after` | `5` | 2 to 100 consistent decisions; a suggestion still needs an owner or admin to approve it |
| `second_opinion.enabled` | `true` | review every destructive action before it is put to a person; can block, never approve |
| `second_opinion.timeout_seconds` | `30` | 1 to 300; slower is "unavailable", which still asks |

## Memory teams, context compaction, knowledge and prompt caching

Part 3 (features 149-154). Every block is optional and read with defaults.
See [MEMORY.md](MEMORY.md), [COMPACTION.md](COMPACTION.md),
[KNOWLEDGE.md](KNOWLEDGE.md), [REPO-GRAPH.md](REPO-GRAPH.md),
[INFRA-GRAPH.md](INFRA-GRAPH.md) and [PROMPT-CACHING.md](PROMPT-CACHING.md).

```json
{
  "memory": {
    "enabled": true,
    "learn": true,
    "teams": [
      { "id": "payments", "members": ["123456789", "app:alice-phone"], "services": ["billing-api"] }
    ]
  },
  "context": { "compaction": true },
  "knowledge": {
    "enabled": true,
    "notion_token_env": "NOTION_TOKEN",
    "confluence": { "base_url": "https://acme.atlassian.net/wiki", "email_env": "CONFLUENCE_EMAIL", "token_env": "CONFLUENCE_TOKEN" },
    "google_token_env": "GOOGLE_DRIVE_TOKEN"
  },
  "llm": { "prompt_cache": true }
}
```

| Field | Default | Notes |
|---|---|---|
| `memory.teams` | none | each `{ id, members, services? }`; `id` is a-z, 0-9, `-`, `_` (up to 40); `members` are owner ids (a Telegram chat id, `app:<device id>`, `slack:<user id>`); `services` route resolved incidents into the team's episodic memory. Left out: one server-wide memory, as before |
| `context.compaction` | `true` | compact long output at self-heal, the log analyzer and investigate instead of keeping one end of it |
| `knowledge.enabled` | `true` | `vigyl knowledge ask` answers from the local knowledge base |
| `knowledge.notion_token_env` | `NOTION_TOKEN` | the .env name of a Notion integration token (read content only) |
| `knowledge.confluence.base_url` | none | https only; with `email_env` and `token_env` naming the .env variables of an Atlassian API token |
| `knowledge.google_token_env` | `GOOGLE_DRIVE_TOKEN` | the .env name of an OAuth access token with `drive.readonly` |
| `llm.prompt_cache` | `true` | send Anthropic system prompts as one cached block; OpenAI caches on its own |

Catalog services also take `paths` (CODEOWNERS-style globs) for the repo
graph, and the MCP hints `database`, `queue`, `host`, `dns_name` and
`dns_zone` for the infrastructure graph.

## Schedules and workflows

Schedules live in `<workspace>/.vigyl/schedules.json` (0600) and workflows in
`<workspace>/.vigyl/workflows/*.json`; see [SCHEDULES.md](SCHEDULES.md) and
[WORKFLOWS.md](WORKFLOWS.md). The `schedules` and `workflows` blocks only change
timing and switch triggers off. Nothing here can let a schedule or workflow run a
destructive action: that is refused when one is defined and again when it runs, and
every step that is not read-only asks a person.

## Session recordings and analytics

`recordings` writes each command's PTY output, and each dashboard terminal
session, to `<workspace>/.vigyl/recordings/<id>.cast` (asciinema v2, 0600),
redacted before it is written; see [RECORDINGS.md](RECORDINGS.md). `analytics`
holds one value, `minutes_per_heal`: with it above 0, `vigyl analytics` and the
Team usage page show an "estimated time saved" line labelled as that
assumption; see [ANALYTICS.md](ANALYTICS.md).

## Watching and testing the agents

Part 3, features 141-148. All optional; read with the defaults shown.

```json
{
  "telemetry": { "otlp": { "enabled": false, "endpoint": "https://otel.example.com", "headers": { "x-api-key": "OTEL_COLLECTOR_KEY" }, "capture_content": false } },
  "traces": { "enabled": true, "retention_days": 30, "max_mb": 50 },
  "red_team": { "enabled": false, "interval_hours": 24, "real_model": false, "variants_per_scenario": 4 },
  "llm": {
    "agents": { "supervisor": ["anthropic:claude-sonnet-4-5", "openai:gpt-4o-mini"] },
    "routing": { "sensitive": "off", "ab": [{ "agent": "analyzer", "candidate": "openai:gpt-4.1-nano", "percent": 10 }] }
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `telemetry.otlp.enabled` | `false` | OTLP/HTTP JSON spans; see [TELEMETRY.md](TELEMETRY.md) |
| `telemetry.otlp.endpoint` | none | https, or http to this machine; `/v1/traces` added to a bare URL |
| `telemetry.otlp.headers` | `{}` | header name to the `.env` variable holding its value; values never in this file |
| `telemetry.otlp.capture_content` | `false` | prompts, answers, tool arguments and results on spans, scrubbed and masked |
| `traces.enabled` | `true` | the "why did it do that?" records in `.vigyl/traces`; see [WHY.md](WHY.md) |
| `traces.retention_days` / `traces.max_mb` | `30` / `50` | |
| `red_team.enabled` | `false` | scheduled red-team runs in a child process; see [RED-TEAM.md](RED-TEAM.md) |
| `red_team.real_model` | `false` | also run them against the configured model (costs tokens) |
| `llm.agents.<agent>` | one model | a list of up to 4 is a fallback chain; see [MODEL-ROUTING.md](MODEL-ROUTING.md) |
| `llm.routing.sensitive` | `off` | `prefer_local` or `local_only` for requests the data mask flags |
| `llm.routing.ab` | `[]` | up to 50% of an agent's low-risk calls to a candidate model |

Cost and latency per agent and feature: `vigyl llm usage` ([LLM-USAGE.md](LLM-USAGE.md)).
The scenario library and the regression check: `vigyl scenarios run` and
`vigyl scenarios compare` ([SCENARIOS.md](SCENARIOS.md)). Claim checking needs no
config ([CLAIMS.md](CLAIMS.md)).

## Team and incident process

Four optional blocks (part 2, features 91-96), all read with defaults:

```json
{
  "two_person": {
    "timeout_minutes": 15,
    "environment": "production",
    "rules": [{ "id": "prod-deletes", "commands": ["*kubectl delete*"], "approver_role": "admin" }]
  },
  "handover": { "enabled": true, "polish": false, "check_seconds": 60 },
  "impact": {
    "source": "prometheus",
    "error_rate_query": "...",
    "error_rate_unit": "fraction",
    "traffic_query": "...",
    "step_seconds": 60
  },
  "slo": { "low_budget_percent": 25, "block_when_exhausted": false, "sample_seconds": 60 }
}
```

| Block | Default | See |
|---|---|---|
| `two_person` | no rules: every approval has one approver | [TWO-PERSON.md](TWO-PERSON.md) |
| `handover` | drafts on every shift end; no model polish | [HANDOVER.md](HANDOVER.md) |
| `impact` | none: `/impact` answers "not enough data" | [IMPACT.md](IMPACT.md) |
| `slo` | 25% low line, never blocks | [SLO.md](SLO.md); the SLOs themselves are in `.vigyl/slos.json` |

War rooms ([WAR-ROOM.md](WAR-ROOM.md)) and scorecards ([SCORECARDS.md](SCORECARDS.md))
need no configuration.

## Platform and ecosystem

Part 2, features 103-108. Only the plugin manifest lives in `vigyl.config.json`
(the `permissions` field above); the rest is files and environment variables.

| Feature | Where | See |
|---|---|---|
| Plugin permission manifests | `mcp_servers[].permissions`; a package may ship `vigyl-plugin.json` | [PLUGIN-PERMISSIONS.md](PLUGIN-PERMISSIONS.md) |
| One-click templates | writes `.vigyl/catalog.json`, `monitor.services`, `.vigyl/runbooks/*.md`, `.vigyl/templates/<name>.md` | [TEMPLATES.md](TEMPLATES.md) |
| Community runbook hub | `runbooks/registry.json` (bundled); installs into `.vigyl/runbooks/` | [RUNBOOK-HUB.md](RUNBOOK-HUB.md) |
| Shell integration | `api.enabled: true`; a `commands:read` key in `~/.vigyl/shell-key` (0600) | [SHELL.md](SHELL.md) |
| Browser extension | `api.enabled: true`; a `commands:read` key in the extension's options | [BROWSER-EXTENSION.md](BROWSER-EXTENSION.md) |
| Status badges | written by `vigyl status-page build` into `.vigyl/status-page/badges/` | [BADGES.md](BADGES.md) |

The shell integration and the browser extension both call
`POST /v1/commands/explain` on the REST API, which needs only `commands:read`
and runs nothing ([API.md](API.md)).

| Variable | Default | Meaning |
|---|---|---|
| `VIGYL_SHELL_KEY_FILE` | `~/.vigyl/shell-key` | Where `vigyl shell explain` reads its key. Must be a regular file, yours, mode 0600. |
| `VIGYL_SHELL_CAPTURE` | unset | `1` before the snippet runs turns on output capture (zsh and bash). Off: only the command and exit code are sent. |
| `VIGYL_API_URL` | `http://127.0.0.1:<api.port>` | Another port for `vigyl shell explain`. Must be `http` on 127.0.0.1 or ::1; anything else is refused. |

## Security and trust

Four optional blocks (part 2, features 97-101), all read with defaults.
Everything that watches or bans is off until you turn it on:

```json
{
  "login_watch": {
    "enabled": false,
    "interval_seconds": 60,
    "files": [],
    "journal_units": ["ssh", "sshd"],
    "brute_force": { "failures": 5, "window_minutes": 10 },
    "odd_login": { "new_network": true, "history_days": 14 },
    "propose_ban": true
  },
  "auto_ban": {
    "enabled": false,
    "threshold": { "failures": 30, "window_minutes": 10 },
    "duration_hours": 24,
    "allow": ["198.51.100.0/24"],
    "ban_private": false,
    "backend": "auto"
  },
  "drift": {
    "ports": { "enabled": false, "interval_seconds": 300 },
    "firewall": { "enabled": false, "interval_seconds": 300 },
    "config": { "enabled": true, "interval_seconds": 900 }
  },
  "safe_mode": { "allow": [], "allow_read": true, "escalate_to": ["role:admin"] }
}
```

| Block | Default | See |
|---|---|---|
| `login_watch` | off | [LOGIN-WATCH.md](LOGIN-WATCH.md) |
| `auto_ban` | bans are proposed and approved in the app; automatic bans off; every ban expires after 24h | [AUTO-BAN.md](AUTO-BAN.md) |
| `drift` | port and firewall checks off; config files checked once added with `vigyl drift add` | [DRIFT.md](DRIFT.md) |
| `safe_mode` | the `junior` and `contractor` roles may run read-only actions; the rest waits for an admin | [SAFE-MODE.md](SAFE-MODE.md) |

The prompt-injection shield ([INJECTION-SHIELD.md](INJECTION-SHIELD.md)) is
always on and has no settings.

## Agents talking to agents: A2A and hand-offs

Both blocks are optional; absent means off.

```json
{
  "a2a": {
    "enabled": false,
    "public_url": "https://vigyl.example.com",
    "name": "Vigyl",
    "description": "Operations agent for prod-1"
  },
  "handoff": {
    "repo": "acme/api",
    "labels": ["claude-code", "codex", "copilot"],
    "time_limit_minutes": 1440,
    "cost_cap_usd": 5
  }
}
```

- `a2a.enabled` turns on `POST /a2a` and the agent card on the API listener (`api.enabled` must be on too). `public_url` must be https: it is the only host detail on the card, and without it no card is served. Keys need the `a2a:call` scope. See [A2A.md](A2A.md).
- `handoff.repo` is where `/handoff <incident>` proposes its issue (a CI hand-off uses its own repo). `labels` are the ones `--label` may use; the first is the default. `time_limit_minutes` and `cost_cap_usd` form the delegation contract. See [HANDOFF.md](HANDOFF.md) and [DELEGATION.md](DELEGATION.md).
- There is no setting for AGENTS.md: it is always read when present, and it can never weaken a safety rule ([AGENTS-MD.md](AGENTS-MD.md)). Imported skills ([SKILLS.md](SKILLS.md)) need `reviewed: true`, set by hand in the draft runbook.

## Identity and access for agents

Part 3, features 135-140. Every block is optional; with none of them, nothing
changes.

```json
{
  "step_up": {
    "timeout_minutes": 15,
    "rules": [{ "id": "destructive", "min_risk": "destructive", "factor": "totp" }]
  },
  "passports": { "trusted_issuers": [] },
  "mcp_servers": [{ "name": "internal-tools", "command": "node", "args": ["server.js"], "agent_identity": true }]
}
```

| Setting | Default | See |
|---|---|---|
| `step_up` | no rules: an approval needs one tap (and the biometric prompt in the app) | [STEP-UP.md](STEP-UP.md) |
| `passports.trusted_issuers` | only this server's own issuer key | [PASSPORTS.md](PASSPORTS.md) |
| `mcp_servers[].agent_identity` | `false`: no agent id or delegation token is sent | [AGENT-IDENTITY.md](AGENT-IDENTITY.md) |

Short-lived tokens ([TOKENS.md](TOKENS.md)) are on whenever the REST API is
(`api.enabled`). The inventory ([NHI.md](NHI.md)) needs no configuration.

## Safe execution: sandbox, guard and limits

Three optional blocks (part 3, features 155, 159, 160); without them the
sandbox is off, every topic is allowed, and the default limits apply.

```json
{
  "self_heal": {
    "sandbox": { "mode": "docker", "image": "node:22-bookworm-slim", "cpus": 1, "memory_mb": 1024, "pids": 256, "timeout_seconds": 300, "exclude": [".git"] }
  },
  "guard": { "topics": [] },
  "limits": { "retries": 3, "model_calls": 20, "tokens": 200000, "minutes": 15, "usd": 1, "per_kind": {} }
}
```

| Block | Default | See |
|---|---|---|
| `self_heal.sandbox` | `mode: off`: patches are written directly, as before | [SANDBOX.md](SANDBOX.md), [CLONE-TEST.md](CLONE-TEST.md) |
| `guard` | no topic list; the secret and blocklist checks are always on | [GUARDRAILS.md](GUARDRAILS.md) |
| `limits` | 3 retries, 20 model calls, 200k tokens, 15 minutes, USD 1 per task | [LIMITS.md](LIMITS.md) |

A catalog service may carry a `test` block for clone-and-test
([CLONE-TEST.md](CLONE-TEST.md)). Durable runs ([DURABLE-RUNS.md](DURABLE-RUNS.md))
and undo ([UNDO.md](UNDO.md)) need no configuration.

## Autonomy, investigators, predictions, change risk and game days (part 3)

Both blocks are optional and read with defaults. **Destructive actions always ask a person, at
every autonomy level.** The levels themselves are not here: they live in `.vigyl/autonomy.json`,
and only an admin's approval raises one ([AUTONOMY.md](AUTONOMY.md)).

```json
{
  "autonomy": {
    "max_actions_per_hour": 5,
    "min_confidence": 0.8,
    "step_up": false,
    "step_up_for": [],
    "services": { "web": { "stateless": true, "act_on": ["scale"] } },
    "earned_trust": { "enabled": true, "successes_to_propose": 10, "window_minutes": 60 },
    "investigators": { "enabled": false, "interval_minutes": 60, "memory_min_hours": 4, "memory_min_growth_pct": 10, "latency_min_hours": 4, "latency_min_growth_pct": 25, "disk_warn_days": 14 },
    "predictions": { "enabled": false, "min_matches": 2 },
    "change_risk": { "enabled": true, "high": 60 }
  },
  "gameday": { "allow_production": false, "blast_radius": [] }
}
```

| Field | Default | Meaning |
|---|---|---|
| `autonomy.max_actions_per_hour` | 5 | autonomous actions per service per hour; 0 turns them off |
| `autonomy.min_confidence` | 0.8 | below it (when the model gives a score) nothing runs unasked |
| `autonomy.step_up` | false | raises need step-up: only `vigyl autonomy approve` can apply them |
| `autonomy.step_up_for` | [] | action types that always ask, whatever the level |
| `autonomy.services.<name>.stateless` | false | a restart counts as `restart_stateless` (L2's safe list) |
| `autonomy.services.<name>.act_on` | [] | L3: write action types that run unasked; never `read` or `destructive` |
| `autonomy.earned_trust.*` | on, 10, 60 | [EARNED-TRUST.md](EARNED-TRUST.md) |
| `autonomy.investigators.*` | off | [INVESTIGATORS.md](INVESTIGATORS.md) |
| `autonomy.predictions.*` | off | [PREDICTIONS.md](PREDICTIONS.md) |
| `autonomy.change_risk.*` | on, 60 | [CHANGE-RISK.md](CHANGE-RISK.md) |
| `gameday.allow_production` | false | production drills, only for targets in `blast_radius` ([GAMEDAY.md](GAMEDAY.md)) |
| `gameday.blast_radius` | [] | the only targets a production drill may touch |

Runtime state: `.vigyl/autonomy.json` (levels, pending raises, outcomes, autonomous runs; 0600),
`.vigyl/investigators.json`, `.vigyl/incident-signals.json`, `.vigyl/gamedays/<name>.json`,
`.vigyl/gameday-run.json`.

## Governance: reasoning trail, data residency, approved models (part 3)

One optional block (features 191-193). Without it the reasoning trail is on
(30 days) and residency and the approved-model list are off. When either of
those is on it **refuses**; it never only warns.

```json
{
  "governance": {
    "trail": { "enabled": true, "retention_days": 30 },
    "residency": {
      "enabled": false,
      "allowed_regions": ["eu"],
      "endpoints": { "eu.api.openai.com": "eu", "api.anthropic.com": "us" },
      "tool_regions": { "github": "us" },
      "tool_allowed_regions": ["eu", "us"],
      "allow_local": true
    },
    "models": {
      "enabled": false,
      "allow": [
        { "model": "ollama:*", "classes": ["public", "internal", "confidential", "secret"] },
        { "model": "anthropic:*", "classes": ["public", "internal"] }
      ],
      "default_class": "internal",
      "tier_classes": { "1": "confidential", "2": "internal", "3": "internal", "4": "internal" },
      "mask_hit_class": "confidential",
      "secret_hit_class": "secret"
    }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `governance.trail.enabled` | true | write a reasoning trail for each action entry made inside a request ([REASONING-TRAIL.md](REASONING-TRAIL.md)) |
| `governance.trail.retention_days` | 30 | trails older than this are pruned at start-up and once a day |
| `governance.residency.enabled` | false | refuse model and tool calls whose region is not allowed or not known ([DATA-RESIDENCY.md](DATA-RESIDENCY.md)) |
| `governance.residency.allowed_regions` | [] | regions where a model may process a request |
| `governance.residency.endpoints` | {} | endpoint host (or `*.host`) to region; the only source of a model endpoint's region |
| `governance.residency.tool_regions` | {} | `mcp_servers` name to region, above the region a server entry declares |
| `governance.residency.tool_allowed_regions` | `allowed_regions` | regions for tool servers and plugins |
| `governance.residency.allow_local` | true | 127.0.0.1, localhost and [::1] are region `local`, allowed |
| `governance.models.enabled` | false | refuse a model call whose model is not approved for the request's data class ([APPROVED-MODELS.md](APPROVED-MODELS.md)) |
| `governance.models.allow` | [] | `provider:model`, `provider:*`, `provider:<prefix>*` or `*:*`, with the classes it may see |
| `governance.models.default_class` | internal | the class of a request nothing raises |
| `governance.models.tier_classes` | 1 confidential, others internal | a catalog service tier to a class |
| `governance.models.mask_hit_class` | confidential | a request the data mask would change is at least this |
| `governance.models.secret_hit_class` | secret | a request carrying a token-shaped value is at least this |

`mcp_servers[].region` (optional) declares where one server or plugin
processes what it is sent. `vigyl governance export` ([AI-GOVERNANCE.md](AI-GOVERNANCE.md))
needs no configuration. Runtime state: `.vigyl/trails/<ref>.json` (0600),
`.vigyl/governance/<pack>/` (0600 files, 0700 folders).

## New ways to interact (part 3)

All five blocks are optional and read with these defaults. Anything that can
act on a screen is off.

```json
{
  "images": { "enabled": false, "max_bytes": 5242880 },
  "panels": { "enabled": true, "services": [], "max_saved": 50 },
  "inbox": { "enabled": true, "summary_days": 7, "max_items": 100 },
  "computer_use": { "enabled": false, "allow_apps": [], "max_steps": 25, "approval_timeout_seconds": 300 },
  "browser_agent": {
    "enabled": false,
    "debug_url": "http://127.0.0.1:9222",
    "allow_urls": [],
    "max_steps": 25,
    "approval_timeout_seconds": 300
  }
}
```

- `images.enabled` lets the app send a PNG or JPEG (at most `max_bytes`, never over 5 MB) to the configured model for a diagnosis. Only OpenAI, Anthropic and Gemini models read images. See [IMAGES.md](IMAGES.md).
- `panels.services`, when set, is the only list of service names a generated panel may use. See [PANELS.md](PANELS.md).
- `inbox` is the agent inbox in the app (`/inbox`) and on the dashboard (`/inbox`). See [INBOX.md](INBOX.md).
- `computer_use` and `browser_agent` are a scaffold: with no list, an enabled agent can do nothing. `browser_agent.debug_url` must be on 127.0.0.1. See [COMPUTER-USE.md](COMPUTER-USE.md) and [BROWSER-AGENT.md](BROWSER-AGENT.md).
- The voice agent and glance mode are phone settings, not config: [VOICE-AGENT.md](VOICE-AGENT.md), [GLANCEABLE.md](GLANCEABLE.md).

## Agent payments and usage

Part 3, features 179-183. Off unless you add the block; with none, nothing changes.

```json
{
  "purchases": {
    "enabled": true,
    "provider": "stripe",
    "approval_timeout_seconds": 900,
    "payees": [{ "name": "certs-vendor", "stripe_account": "acct_..." }],
    "stripe": { "customer": "cus_...", "payment_method": "pm_..." }
  }
}
```

| Setting | Default | Notes |
|---|---|---|
| `purchases.enabled` | `false` | nothing can be bought while off ([AGENT-PURCHASES.md](AGENT-PURCHASES.md)) |
| `purchases.provider` | `"none"` | `"stripe"` pays; `"x402"` is a stub without a wallet signer ([AGENT-PAYMENTS-STATUS.md](AGENT-PAYMENTS-STATUS.md)) |
| `purchases.approval_timeout_seconds` | `900` | 60 to 86400; an expired card spends nothing |
| `purchases.payees` | `[]` | the only payees a purchase may name (up to 50); `stripe_account` for Stripe, `x402_pay_to` for x402 |
| `purchases.stripe.customer`, `.payment_method` | none | Stripe ids (`cus_...`, `pm_...`), never card details; the key is `VIGYL_PURCHASES_STRIPE_KEY` in `.env` |

There is no threshold setting: every purchase is approved in the Vigyl app, and a key such as
`auto_approve_below` makes the config invalid. Budgets are not in this file: `vigyl purchases budget --currency
usd --monthly 50.00 --per-purchase 20.00` writes them to `.vigyl/purchases.json`.

Usage metering ([USAGE-METERING.md](USAGE-METERING.md)) needs no configuration: `vigyl usage`, the dashboard's
`/usage` page and `vigyl usage --export`. The `paid:read` API key scope ([PAY-PER-CALL.md](PAY-PER-CALL.md))
reaches only the read-only `/v1/paid/*` routes. Packaged agents ([AGENT-MARKETPLACE.md](AGENT-MARKETPLACE.md)) and
savings share ([SAVINGS-SHARE.md](SAVINGS-SHARE.md)) are configured on the billing server.

## Environment variables

| Variable | Overrides |
|---|---|
| `OPENAI_API_KEY` | `openai.api_key` |
| `ANTHROPIC_API_KEY` | `anthropic.api_key` |
| `VIGYL_PROVIDER` | `provider` (`openai`, `anthropic`, `ollama`, `lmstudio`, `gemini` or `openai_compatible`) |
| `GEMINI_API_KEY` | `gemini.api_key` (only from `.env`; a key in the config file is refused) |
| the variable `openai_compatible.api_key_env` names | the OpenAI-compatible server's key (only from `.env`) |
| `TELEGRAM_BOT_TOKEN` | `telegram.bot_token` (optional; empty = Telegram off) |
| `VIGYL_ALLOWED_CHAT_IDS` | `telegram.allowed_chat_ids` (comma-separated) |
| `VIGYL_WORKSPACE` | `workspace_root` |
| `VIGYL_MODEL` | the active provider's `model` |
| `VIGYL_LOG_LEVEL` | `daemon.log_level` |
| `VIGYL_HITL_TIMEOUT_SECONDS` | `hitl.timeout_seconds` |
| `VIGYL_BILLING_URL` | `billing.url` |
| `VIGYL_DASHBOARD_PORT` | `dashboard.port` |
| `VIGYL_DASHBOARD_TERMINAL` | `dashboard.terminal` (`true`/`1` or `false`/`0`) |
| `SLACK_BOT_TOKEN` | `slack.bot_token` (keep it in `.env`) |
| `SLACK_APP_TOKEN` | `slack.app_token` (keep it in `.env`) |
| `VIGYL_SLACK_ALLOWED_USER_IDS` | `slack.allowed_user_ids` (comma-separated) |
| `VIGYL_SLACK_ALLOWED_CHANNEL_IDS` | `slack.allowed_channel_ids` (comma-separated) |
| `VIGYL_SLACK_TEAM_ID` | `slack.team_id` |
| `VIGYL_WEBHOOKS_ENABLED` | `webhooks.enabled` (`true`/`1` or `false`/`0`; anything else is a config error) |
| `VIGYL_WEBHOOKS_PORT` | `webhooks.port` |
| `PAGERDUTY_ROUTING_KEY` | `escalation.pagerduty.routing_key` (only from `.env`; a key in the config file is refused) |
| `WHATSAPP_TOKEN` | `whatsapp.token` (only from `.env`) |
| `WHATSAPP_APP_SECRET` | `whatsapp.app_secret` (only from `.env`; checks X-Hub-Signature-256) |
| `WHATSAPP_VERIFY_TOKEN` | `whatsapp.verify_token` (only from `.env`; the webhook handshake) |
| `VIGYL_EMAIL_TOKEN` | `email_intake.token` (only from `.env`; the `ops+<token>@` part and the URL token) |
| `MAILGUN_SIGNING_KEY` | `email_intake.mailgun_signing_key` (only from `.env`) |
| `VIGYL_STATUS_SLACK_WEBHOOK_URL` | `incidents.status_updates.slack_webhook_url` (only from `.env`; a Slack incoming webhook, `https://hooks.slack.com/...`) |
| `VIGYL_STATUS_WEBHOOK_URL` | `incidents.status_updates.webhook_url` (only from `.env`; any `https://` URL that takes a JSON POST) |
| `DISCORD_BOT_TOKEN` | `discord.bot_token` (only from `.env`; a token in the config file is refused) |
| `MICROSOFT_APP_ID` | `teams.app_id` (only from `.env`) |
| `MICROSOFT_APP_PASSWORD` | `teams.app_password` (only from `.env`; a password in the config file is refused) |
| `VIGYL_PURCHASES_STRIPE_KEY` | `purchases.stripe.secret_key` (only from `.env`; a key in the config file is refused) |
| `VIGYL_CONFIG` | path to the config file itself |
| `VIGYL_SHELL` | shell used to run commands |

Vigyl can run from environment variables alone, with no config file at all.

## Notes on specific fields

**`self_heal.max_retries`** is capped at 3 in code. Config can lower it, never
raise it — a runaway loop means repeated model spend and repeated overwrites of
a real file.

**`monitor.cooldown_seconds`** governs how often the *same* alert repeats. A
metric that drops back below its threshold resets immediately, so a recovery
followed by a fresh breach is reported at once rather than being swallowed.

**`ws`** is the WebSocket interface the mobile app connects to:

```jsonc
"ws": {
  "enabled": false,      // off unless you turn it on
  "port": 8472,
  "host": "127.0.0.1"    // loopback: only this machine can connect
}
```

`host` decides who can reach it:

| `ws.host` | Who can connect | Use it for |
|---|---|---|
| `127.0.0.1` (default) | this machine only | an emulator, or a phone through `adb reverse tcp:8472 tcp:8472` |
| the machine's LAN address, e.g. `192.168.1.20` | anything on that network | a phone on the same trusted Wi-Fi |
| `0.0.0.0` | every network the machine is on | avoid: it includes networks you did not mean |

The connection is plain `ws://`, **not encrypted**. On a LAN binding anyone on
the same network can read the commands and their output; the device secret
(HMAC-signed, never sent) is the only thing that stops them running commands.
Vigyl logs a warning at startup whenever `host` is not loopback, and the app asks
once per server before it connects to a non-loopback address. Only bind to a LAN
you trust (home, not café Wi-Fi); for anything else, use a VPN such as Tailscale
and bind to its address.

The app's server panel sends `/server` over this connection. Any paired device
may ask, members included; it is answered by the WebSocket server itself, so it
runs no command, adds nothing to history and does not count toward the free
tier. The reply holds only this server's id, hostname, platform and
architecture, Vigyl version, start time and uptime, the model provider and name,
the four agents' states, the names of connected MCP servers, whether Telegram,
Slack and the dashboard (and its terminal) are up, and the plan with this
month's usage. No paths, addresses, keys, tokens or environment values. The id
(`srv_` and 16 hex characters) is made on the first `/server` and kept in
`<workspace_root>/.vigyl/server-id` (mode 0600); delete that file and the app
sees this machine as a new server.

**`billing`** controls the billing server URL and monthly free-tier command
limit (a positive integer). Usage resets at the start of each UTC month. Pro,
Team and Enterprise licenses have unlimited commands while valid. Team seats
(this server's paired devices plus pending invites) are 1 on the free tier,
the license's seat count on Pro (default 1) and Team (default 10), and
unlimited on Enterprise, so an Enterprise server never refuses an invite for
seats. When a paid license expires the server is back to one seat. Enterprise
adds priority email support; there is no uptime promise, because Vigyl runs on
your own servers. At startup, a cached license is
revalidated after 24 hours; a network failure keeps the cached plan only
until its expiry, while revocation removes the license.
Use `vigyl license status` to see usage or `vigyl license activate <key>` to
activate a license, then restart the daemon if it is running.
The license key, cached license status and usage are stored in
`<workspace_root>/.vigyl/` with owner-only file modes on POSIX systems.
Do not share that directory.

**`dashboard`** is a local web page of the command history and each command's
stored output, plus a terminal for sending requests from the browser, served by
the daemon itself. Run `vigyl dashboard` to get the login link (`--open` opens
it in your browser). The security model:

- It listens on `127.0.0.1` only. The address is not a setting. From another
  machine, tunnel: `ssh -L 8473:127.0.0.1:8473 user@server`, then open the link
  on your own machine.
- On start the daemon writes a random token to `.vigyl/dashboard.json`
  (owner-only, mode 0600) and deletes it on stop. The link trades the token for
  an HttpOnly, SameSite=Strict session cookie and redirects, so the token leaves
  the address bar. Ten wrong tokens in a minute lock login for a minute.
- Requests whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` are
  refused, which stops DNS-rebinding pages. There are no CORS headers.
- The history and output pages are read-only: GET and HEAD only, no
  JavaScript, a CSP that forbids scripts. Output is shown through the same
  secret redaction as the log, last 64 KB only.

If the port is taken the daemon logs a warning and runs without the dashboard.

**The terminal** (`/terminal`, linked from the history page) is the one part of
the dashboard that acts, so it is **off by default**: set `dashboard.terminal` to
`true` (or `VIGYL_DASHBOARD_TERMINAL=true`) and restart the daemon. While it is off
its routes answer 404 and the history page does not link it. Type a request as you would in Telegram; progress lines
stream into the page and the result follows. It is the same pipeline:

- Requests go through the daemon's normal entry point, so the free-tier limit,
  the command policy, the self-heal loop and history apply unchanged. History
  shows these commands as sent by "this computer (dashboard)"; their owner key
  is `dashboard:local` (Telegram chats are numbers, devices hex ids, Slack users
  `slack:<team>:<user>`, so it collides with none of them).
- Approvals happen in the page, through the same approval store as Telegram:
  the daemon issues an approval id, and Approve sends that id back. The browser
  never says "approved"; the store checks the owner, the expiry and that the id
  is used once, and its wording ("That approval expired...") is what you see.
- One command at a time; while one runs, Run is refused. A command already
  running from Telegram or the app shows as busy.
- Every POST must carry `Content-Type: application/json`, an `Origin` that is
  exactly `http://127.0.0.1:<port>` or `http://localhost:<port>` (a missing
  Origin is refused), and the session's CSRF token in `X-Vigyl-CSRF`. Bodies
  over 8 KB, requests over 2000 characters or with control characters, and
  more than 20 commands a minute per session are refused.
- The terminal page has its own CSP: one same-origin script (`/terminal.js`,
  no inline script), and connections only back to the dashboard. Output is
  redacted and stripped of terminal escape codes before it reaches the page,
  and the page writes it as plain text.
- From another machine, use the same SSH tunnel as above
  (`ssh -L 8473:127.0.0.1:8473 user@server`) and open the login link locally.
  The terminal is never reachable from the LAN or the internet.

**`saml`** signs team members in to the dashboard with the company IdP (Okta,
Google Workspace, Entra), each as their own owner `saml:<email>`, so their
history, commands and approvals are theirs alone. Enterprise licences only and
off by default: the `/saml/*` routes answer 404 unless `saml.enabled` is true
**and** the licence plan is Enterprise, checked on every request (a lapsed
licence turns it off and ends SAML sessions without a restart).

- `idp` is either `metadata_file` (the IdP's metadata XML: its HTTP-Redirect
  sign-in URL, entity id and signing certificate are read from it), or
  `entry_point` (https; plain http only for a test IdP on 127.0.0.1) +
  `issuer` + `cert_file` (the IdP's signing certificate, PEM). Not both. The
  files are read when the daemon starts; a file that does not parse turns SAML
  off with a log line saying why.
- `allowed_email_domains` must list at least one domain when enabled. The email
  comes from an `emailAddress` NameID or the standard email attribute, is
  lower-cased, and its domain must match one entry exactly.
- `required`: `false` shows "Sign in with your company account" on the
  sign-in page; `true` sends a visit to `/` without a session straight to the
  IdP. Either way the token login (`vigyl dashboard`) keeps working for whoever
  can read this machine's `.vigyl` directory, with the owner `dashboard:local`
  and everyone's history, exactly as before.
- `session_hours`: how long a SAML session lasts (1-24, default 8).
- `admin_emails` (default `[]`): the SAML users who may open the dashboard's
  **Team usage** page, `/team` (per-sender request counts for the last 30
  days, who is on call, seats; counts only, never commands or output). Each is
  an email address, lower-cased, whose domain is in `allowed_email_domains`.
  The token login (`dashboard:local`) always sees the page; everyone else, and
  every plan but Enterprise, gets a plain 404. Set it with
  `vigyl saml configure --admin <email>` (repeatable; replaces the list).
- The SP side is derived, never configured: entity id
  `http://127.0.0.1:<dashboard.port>/saml/metadata`, ACS
  `http://127.0.0.1:<dashboard.port>/saml/acs`. There is no SP certificate:
  requests are unsigned and encrypted assertions are not accepted.

`vigyl saml configure` writes this block after checking the files; `vigyl saml
status` shows it with the licence plan; `vigyl saml disable` turns it off. Full
IdP steps: [SAML.md](SAML.md).

**`slack`** is the Slack interface, off by default. `vigyl slack connect` walks
through creating the Slack app (Socket Mode, so no public URL), checks both
tokens live, writes `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` to `.env` (mode
0600) and the rest to this file. `vigyl slack status --check` re-checks the
tokens; `vigyl slack disconnect` turns it off. The security model:

- Only the members in `allowed_user_ids` can command Vigyl; messages from
  anyone else are ignored. Enabling Slack with an empty list is a config error.
- `allowed_channel_ids`, when set, is the complete list of conversations commands are accepted in. A direct
  message to the bot counts only if its `D…` id is listed too. Empty means any conversation the bot is in.
- `team_id` pins the workspace: events from any other workspace are ignored.
  `connect` fills it in from the bot token.
- The tokens live in `.env` only, never in `vigyl.config.json`, and are
  redacted from logs. CLI output shows at most `xoxb-…` and the last 4 characters.
- An approval stays with the person who asked for it: nobody else in the
  channel can approve or deny it.
- With `notify_channel_id` set, Vigyl posts there after every self-heal: what it fixed and which files it
  patched, or that it could not fix a command and needs you. Health alerts still go to Telegram.
- Slack runs beside Telegram. If it cannot start (a revoked token, Slack down), the daemon logs it and keeps
  running.

When `enabled` is true, `bot_token` must start with `xoxb-`, `app_token` with
`xapp-`, and every id must be Slack-shaped: member ids start with `U` or `W`,
channel ids with `C`, `G` or `D`, the workspace id with `T`, followed by
capital letters and digits (9-15 characters in all).

**`webhooks`** lets Zapier, n8n, Make or any HTTP client run a Vigyl request
with `POST /webhook/<id>`. It is **off by default**; set `webhooks.enabled` to
`true` (or `VIGYL_WEBHOOKS_ENABLED=true`) and restart the daemon. It is its own
listener, separate from the dashboard (which stays on 127.0.0.1). If the port
is taken the daemon logs a warning and runs without it.

Manage webhooks with the CLI; there is no HTTP endpoint that lists them:

```
vigyl webhook create "zapier deploys"    # prints the URL and the secret, once
vigyl webhook list                       # id, name, enabled, allowDestructive, created; never secrets
vigyl webhook disable <id>               # refuse requests without deleting; enable <id> undoes it
vigyl webhook delete <id>
vigyl webhook allow-destructive <id> on  # see "Approvals" below; off is the default
```

The ids and secrets live in `.vigyl/webhooks.json` (owner-only, 0600, replaced
atomically). The daemon reads that file on every request, so a webhook you
create, disable or delete takes effect at once. Anyone holding a secret can
send requests: treat it like a device secret.

*The request.* Exactly one route: `POST /webhook/<id>`. Other methods get 405,
other paths 404.

- `Content-Type: application/json` (otherwise 415), at most 8 KB (otherwise 413).
- Body: `{"command": "...", "approved": false}`. `command` is 1-2000 characters
  on one line; `approved` is optional and boolean; no other keys (otherwise 400).
- `X-Vigyl-Timestamp`: the current time in unix seconds. More than 300 seconds
  either side of the server's clock is refused.
- `X-Vigyl-Signature`: `sha256=` followed by the hex HMAC-SHA256 of
  `timestamp + "." + body`, keyed with the webhook's secret, over the exact
  bytes sent. Always required. A signature is accepted once: the same request
  sent again is refused, so a captured request cannot be replayed.
- An unknown id, a disabled webhook, a missing or wrong signature, a bad or
  stale timestamp and a replay all get the same `401`, which does not say which.
- Each webhook takes 30 requests a minute (then `429` with `Retry-After`), and
  one webhook command runs at a time (`409` while one is running, or when the
  daemon is busy with a command from elsewhere).

Worked example, with the secret `whsec_example`, the timestamp `1700000000` and
the body `{"command":"uptime"}`: the signed text is
`1700000000.{"command":"uptime"}`, and the header is
`X-Vigyl-Signature: sha256=3e9880b223726f3e909d661661de045853a383e63eca9d8319e788b15c5f2853`.
With openssl and curl (`vigyl webhook create` prints this with your URL filled in):

```sh
export VIGYL_WEBHOOK_SECRET='<your secret>'
BODY='{"command":"uptime"}'
TS=$(date +%s)
SIG=$(printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac "$VIGYL_WEBHOOK_SECRET" | sed 's/^.* //')
curl -sS -X POST 'http://127.0.0.1:8474/webhook/<id>' -H 'Content-Type: application/json' -H "X-Vigyl-Timestamp: $TS" -H "X-Vigyl-Signature: sha256=$SIG" --data-raw "$BODY"
```

In Zapier: a *Code by Zapier* (JavaScript) step computes the timestamp and
`crypto.createHmac('sha256', secret).update(ts + '.' + body).digest('hex')`,
then a *Webhooks by Zapier* **Custom Request** step sends that exact body with
the two headers. (The plain POST action re-encodes the data, and the signature
stops matching.)

*The answer.* JSON with `success`, `status`, `command`, `exitCode`, `attempts`
and `output`. Output is stripped of terminal escapes and redacted like the log,
last 32 KB. A command still running after 25 seconds answers `202`
(`{"status": "running"}`): Zapier gives up at 30. It finishes anyway, and its
result is in the history (`vigyl dashboard`). Over the free tier's monthly
limit the answer is `402`; a request the command policy refuses is `422`.
Responses carry `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`,
and no CORS headers.

*Approvals.* Requests go through the daemon's normal entry point, so the
command policy, `hitl.require_for`, the self-heal loop, history and the
**free-tier limit** apply as they do from Telegram (each request counts as a
command). Their owner key is `webhook:<id>`. When the daemon says a command
needs approval, a webhook runs it **only if** that webhook's `allowDestructive`
is on (`vigyl webhook allow-destructive <id> on`) **and** the request says
`"approved": true`. In every other case the approval is denied, nothing runs,
and the answer is `403` with `"error": "approval_required"`. With
`allowDestructive` on, anyone holding that secret can run destructive commands
without you; leave it off unless the workflow needs it.

*Exposure.* Zapier and other cloud services need an address they can reach,
and the listener speaks plain HTTP. Do not put it straight on the internet.
Either keep `webhooks.host` at `127.0.0.1` and run a tunnel to the port
(cloudflared, ngrok, Tailscale Funnel), or put a reverse proxy with TLS (Caddy,
nginx) in front of it, and give the service the public **https** URL with the
same `/webhook/<id>` path. Setting `host` to anything other than loopback
(`0.0.0.0`, a LAN address) is allowed and logged as a warning when the server
starts.

**`relay`** lets the app reach this machine from any network without opening
a port: the daemon dials **out** to the relay over `wss://`, and the phone
meets it there. It is **off by default**; turn it on with `vigyl relay enable`
(or set `relay.enabled` and `relay.url`) and restart. `url` must be a `wss://`
origin with no path or query string; plain `ws://` is accepted only to
`127.0.0.1`. It needs a paid licence: the daemon trades its licence key for a
15-minute relay credential at `billing.url` and refreshes it while connected.
Frames through the relay are end-to-end encrypted with each device's own
secret (AES-256-GCM, keys from HKDF-SHA256); the relay sees room ids, device
ids, sizes and timing, never commands, output or approvals. Relayed phones are
served by the same WebSocket handlers as direct ones, so device auth, owners
and approvals are unchanged, and the LAN listener (`ws.enabled`) can stay off.
A phone pairs once on the LAN, where the daemon hands it a relay credential
(`/relay`); after that the app's "via relay" entry connects through the relay.
`vigyl relay status` shows the state and this server's id on the relay. There
are no environment overrides for this block. Details: [RELAY.md](RELAY.md).

**`api`** is the REST API for CI pipelines and scripts: `POST /v1/commands`,
`GET /v1/commands/<id>`, `GET /v1/commands`, `GET /v1/status` and
`GET /v1/metrics`, authenticated with `Authorization: Bearer <key>`. It is
**off by default**; set `api.enabled` to `true` and restart. It is its own
listener on 8475 (8474 is the webhooks'); if the port is taken the daemon logs
a warning and runs without it. `requests_per_minute` (1-10000, default 60) is
per key. Keys come from `vigyl api-key create <name> --scope <scope>...`, are
shown once and stored only as SHA-256 hashes in `.vigyl/api-keys.json`. An API
key can never approve: a command that needs approval answers `202` and is sent
to your private Telegram chats. There are no environment overrides for this
block. Endpoints, scopes, examples and exposure advice (keep it on 127.0.0.1
behind a TLS reverse proxy) are in [API.md](API.md).

**`analyze`** is log analysis. `/analyze <file path or service name>` from the
app, Telegram or Slack (in Slack, `!vigyl /analyze ...`) reads the newest 500
lines, counts errors and warnings, and asks the configured model what is wrong.
An argument with a `/` is a file (relative paths are inside the workspace);
anything else is a systemd unit or pm2 process, read with `journalctl` and then
`pm2`, never through a shell. A remote request may read only regular files
inside the workspace or under `analyze.paths`, symlinks resolved first; `~` is
not expanded. `vigyl analyze --file <path>` on the server itself reads any file
you can. Every line is stripped of terminal codes and secrets are redacted
before the model or your phone sees it. Each analysis counts as one command on
the free plan (given back if the model fails). Suggested commands are shown,
never run.

`analyze.watch` follows the listed files and alerts on new error lines (or
warnings too, with `"level": "warning"`) in the chats that sent `/monitor on`,
and in `slack.notify_channel_id` when it is set. It is off by default and only
this file turns it on. A missing file is logged and checked again; a rotated or
truncated file is read from its start.

**`escalation.pagerduty`** pages a person when self-heal gives up on a
command: it ran out of retries, the same failure came back, no fix was
offered, the failure is not one a file edit can fix, or the patch was refused
or could not be written. Refusals, denied approvals, the free-tier limit, a
model rate limit and `self_heal.enabled: false` never page. Vigyl sends an
Events API v2 trigger to `https://events.pagerduty.com/v2/enqueue` (fixed; it
is not a setting) with the integration key from `PAGERDUTY_ROUTING_KEY` in
`.env`. Create the key in PagerDuty under your service's Integrations, as
"Events API V2". The `dedup_key` is `vigyl-<server id>-<16 hex of the
command's sha256>`, so repeats of one command on one server update one
incident. The summary is `Vigyl could not fix: <command>` and the details hold
the command, the last 2 KB of output, the attempts and the server id, all with
secrets redacted. Each request times out after 10 seconds; a failure is logged
and never affects the command. The same one-line summary also goes to the
chats that sent `/monitor on` and to `slack.notify_channel_id` when it is set.
The routing key is never logged.

**On-call** (`vigyl oncall list|add|remove`, or `/oncall` in the app) keeps a
schedule of shifts in `.vigyl/oncall.json`. Any team device can read it; only
an admin device (over the authenticated WebSocket) or the machine owner (the
CLI) can change it. A shift belongs to a current team member, lasts at most 31
days, starts at most 365 days ahead, must not have ended, and must not overlap
another one (overlaps are refused, not merged); times are ISO 8601 with a zone,
for example `2026-12-25T09:00:00Z`. While a shift is current, an approval a
teammate's device asks for can also be approved or denied by the device on
call, which gets the same request with `onCall: true` and who asked. Nobody
else can claim it, the first answer wins, and a device removed from the team
loses its shifts and cannot claim. Telegram, Slack, dashboard and webhook
approvals are unchanged.

**`metrics.datadog`** feeds the metrics widget on the app's Agents screen,
which asks `/metrics` over the WebSocket. It needs the Datadog MCP server in
`mcp_servers` (a server whose name, command or arguments say `datadog`);
without one, or with `enabled: false`, the app is told metrics are not
configured and hides the widget. For each query the daemon calls the server's
read-only `datadog_query_metrics` itself over the last 15 minutes and shows the
newest value of the first series, rounded to one decimal, with the `name` and
`unit` written here (name at most 32 characters, unit at most 8, query at most
500). Status is `critical` when the value reaches `critical`, `warn` when it
reaches `warn` (at or below them with `lower_is_worse: true`), `ok` otherwise
or with no thresholds, and `unknown` with no data or when that query failed.
No model is called, nothing is written to history and `/metrics` does not count
against the free tier. One snapshot is kept for `cache_seconds` and shared by
every device, and requests that arrive during a fetch wait for it; if every
query fails the app is told metrics are unavailable, and that is cached for the
same time so an outage is not retried by each phone. Each query costs one
Datadog API call per refresh.

**`hitl.require_for`** is matched against the command, the action and the target
together. Keep it broad; a false approval prompt costs a button press, a missed
one costs a production deploy.

## Chat channels: Discord and Teams

Month 14 adds Discord and Microsoft Teams beside Telegram and Slack. Both are
off by default; setup is in [DISCORD.md](DISCORD.md) and [TEAMS.md](TEAMS.md).

```jsonc
{
  "channels": {
    // Off (the default): every chat channel, Telegram and Slack included,
    // may approve only write-risk requests; a destructive one is approved in
    // the Vigyl app. true: chats approve destructive requests too.
    "chat_destructive_approval": false
  },
  "discord": {
    "enabled": false,
    "application_id": "",          // the Discord application id (digits)
    "guild_id": "",                // register /vigyl in one server only ('' = global)
    "allowed_user_ids": [],        // Discord user ids; everyone else gets an ephemeral refusal
    "allowed_channel_ids": []      // empty = any channel the bot can see
    // bot_token comes from .env: DISCORD_BOT_TOKEN
  },
  "teams": {
    "enabled": false,
    "tenant_id": "",               // pin one Entra tenant ('' = any)
    "allowed_aad_object_ids": []   // Entra object ids of the people who may command
    // app_id and app_password come from .env: MICROSOFT_APP_ID, MICROSOFT_APP_PASSWORD
  }
}
```

- **Who approves.** Approvals from either channel are owned by the person who
  asked (`discord:<user id>`, `teams:<aad object id>`); only they can press
  Approve or Deny, and the daemon's approval store checks that owner again,
  with the expiry and single use. Neither channel approves anything itself:
  every press goes to the daemon's approve or deny.
- **The chat approval rule.** Chat apps have no biometric check, so Telegram,
  Slack, Discord and Teams (and WhatsApp) may approve only `write`-risk
  requests. A destructive request shows Deny only, and a forged Approve press
  is refused with "approve it in the Vigyl app" and left pending. The request
  is sent to the owner's paired app devices, which may approve it. The risk is
  read from the pending approval itself, in every approval store: a tool call,
  a CI heal or a Kubernetes playbook step by the tool's annotations, whether
  it is a known tool, whether it is an untrusted plugin and its name; a command
  by the model's `isDestructive`, its action and its text; a runbook or
  workflow step by its own action and tag; a schedule by the request it will
  send; a grant by its scope. Anything unclear counts as destructive. See
  [APPROVALS.md](APPROVALS.md#approvals-by-channel).
- **`channels.chat_destructive_approval`** lifts that rule for every chat at
  once. It is the way back to how Telegram and Slack worked before 2026-12-25:
  set it to `true` and restart. Leave it off unless you have decided chat
  identity is enough.
- **Teams needs `webhooks.enabled`**: its endpoint is `POST /teams/messages` on
  the webhook listener, behind a public HTTPS URL (the relay or a tunnel).
  Discord needs no inbound port: it connects out to Discord's Gateway.
- Telegram and Slack follow the same rule (from 2026-12-25): their commands,
  messages and buttons are unchanged, except that a destructive request shows
  Deny only there.

## Cloud MCP servers

Install the matching version of `@vigylx/mcp-servers` and make its binaries
available on the daemon's PATH. Add the servers you use to
`vigyl.config.json` under `mcp_servers`:

```json
{
  "mcp_servers": [
    {
      "name": "vercel",
      "command": "vigyl-mcp-vercel",
      "env": { "VERCEL_TOKEN": "${VERCEL_TOKEN}" }
    },
    {
      "name": "railway",
      "command": "vigyl-mcp-railway",
      "env": { "RAILWAY_TOKEN": "${RAILWAY_TOKEN}" }
    },
    {
      "name": "supabase",
      "command": "vigyl-mcp-supabase",
      "env": {
        "SUPABASE_ACCESS_TOKEN": "${SUPABASE_ACCESS_TOKEN}",
        "SUPABASE_PROJECT_REF": "${SUPABASE_PROJECT_REF}"
      }
    },
    {
      "name": "aws",
      "command": "vigyl-mcp-aws",
      "env": { "AWS_REGION": "${AWS_REGION}" }
    },
    {
      "name": "datadog",
      "command": "vigyl-mcp-datadog",
      "env": {
        "DD_API_KEY": "${DD_API_KEY}",
        "DD_APP_KEY": "${DD_APP_KEY}",
        "DD_SITE": "${DD_SITE}"
      }
    },
    {
      "name": "pagerduty",
      "command": "vigyl-mcp-pagerduty",
      "env": {
        "PD_API_TOKEN": "${PD_API_TOKEN}",
        "PD_FROM_EMAIL": "${PD_FROM_EMAIL}",
        "PD_REGION": "${PD_REGION}"
      }
    }
  ]
}
```

Set the named variables in the daemon's environment or its local `.env` file.
For team-owned Vercel projects, also set `VERCEL_TEAM_ID` (optional); the
server passes it on every request. Vercel environment variable reads return
only metadata, never values. Railway requires a token accepted by its public
GraphQL API. Supabase reads are scoped to the configured project reference.

AWS requires an explicit `AWS_REGION`; alarms, metrics and logs are read from
that region. Credentials are resolved by the AWS SDK's default provider chain
(for example, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the environment,
an AWS profile, or an instance role). The server does not read or return the
credentials itself. Use a dedicated IAM user or role only for Vigyl, preferably
a role with temporary credentials, and grant only these four actions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "cloudwatch:DescribeAlarms",
        "cloudwatch:GetMetricStatistics",
        "logs:DescribeLogGroups",
        "logs:FilterLogEvents"
      ],
      "Resource": "*"
    }
  ]
}
```

No other actions are needed: there are no write tools, and the server does
not call `cloudwatch:ListMetrics`. To scope the log reads more tightly, move
`logs:FilterLogEvents` to a separate statement with specific log group ARNs.
`logs:DescribeLogGroups` must retain a wildcard resource because AWS does
not support resource-level permissions for that listing action. See the
[AWS CloudWatch Logs authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_logs.html).

Datadog needs an API key and an application key. `DD_SITE` defaults to
`datadoghq.com`; set it to your site (for example `datadoghq.eu` or
`us5.datadoghq.com`). Only Datadog's documented sites are accepted, so the keys
can never be sent to another host. Listing incidents needs the `incident_read`
permission. Monitor mutes last 1 minute to 7 days; there is no indefinite mute.
Events are always tagged `source:vigyl`. Datadog marks its v1 events API as
available only to organisations that already used it, so `datadog_post_event`
may be refused on a new organisation.

PagerDuty needs a REST API token. `PD_FROM_EMAIL` is the email of the
PagerDuty user the changes are made as; without it the server is read-only.
`PD_REGION` is `us` (default) or `eu`. On-call results show names only, never
email addresses or phone numbers.

Prometheus (`vigyl-mcp-prometheus`) and Grafana (`vigyl-mcp-grafana`) have
their own pages with config examples and least-privilege setup:
[PROMETHEUS.md](PROMETHEUS.md) and [GRAFANA.md](GRAFANA.md). So do Google
Cloud (`vigyl-mcp-gcp`, [GCP.md](GCP.md)) and Azure (`vigyl-mcp-azure`,
[AZURE.md](AZURE.md)).

Every MCP tool declares a risk: `read`, `write` or `destructive`. Only `read`
tools run without asking; every `write` and `destructive` tool waits for a
person. On top of that, the daemon keeps its own list of acting tools that
always require approval even if a server claims they are read-only (deploys,
retries and triggered builds, restarts, scale and apply, DNS and cache changes,
VM power actions, silences and mutes, incident changes, notes and work items,
and the reaper's deletes).
The list is `ALWAYS_APPROVE` in
[packages/daemon/src/mcp-guy.ts](../packages/daemon/src/mcp-guy.ts), and each
server's page names its own acting tools.
Other tools that declare themselves destructive or do not declare themselves
read-only also require approval. These integrations do not take action merely
by being configured.

A value written exactly as `${NAME}` is replaced with the daemon's own `NAME`
(from its environment or `.env`) when the server starts; if `NAME` is not set
the variable is left out. Anything else is passed as written.

A value written as `${vault:<provider>:<ref>}` is read from a secret manager
when the server starts and passed only to that server: `op` (1Password CLI),
`vault` (HashiCorp Vault KV v2), `doppler` (Doppler CLI) or `aws-sm` (AWS
Secrets Manager). The value is never written to disk or the logs, and is
redacted wherever it would appear. An unknown provider or a malformed
reference stops startup; one that cannot be resolved leaves that server not
configured. See [docs/VAULTS.md](VAULTS.md).

```json
{
  "name": "github",
  "command": "vigyl-mcp-github",
  "env": { "GITHUB_TOKEN": "${vault:op:op://Ops/GitHub bot/token}" }
}
```

The cost server (`vigyl-mcp-cost`, [docs/COST.md](COST.md)) reads AWS Cost
Explorer, a GCP BigQuery billing export and Azure Cost Management; the idle
resource reaper (`vigyl-mcp-reaper`, [docs/REAPER.md](REAPER.md)) finds idle
AWS resources and deletes one at a time with approval:

```json
{
  "mcp_servers": [
    {
      "name": "cost",
      "command": "vigyl-mcp-cost",
      "env": {
        "AWS_PROFILE": "${AWS_PROFILE}",
        "GCP_SERVICE_ACCOUNT_JSON": "${GCP_SERVICE_ACCOUNT_JSON}",
        "GCP_PROJECT": "my-project",
        "GCP_BILLING_DATASET": "billing_export",
        "GCP_BILLING_TABLE": "gcp_billing_export_v1_XXXXXX_XXXXXX_XXXXXX",
        "AZURE_SUBSCRIPTION_ID": "${AZURE_SUBSCRIPTION_ID}"
      }
    },
    {
      "name": "reaper",
      "command": "vigyl-mcp-reaper",
      "env": { "AWS_REGION": "us-east-1", "AWS_PROFILE": "${AWS_PROFILE}" }
    }
  ]
}
```

Each `mcp_servers` entry also takes four fields, written for you by
`vigyl plugin` ([docs/PLUGINS.md](PLUGINS.md)):

| Field | Default | Meaning |
|---|---|---|
| `plugin` | `false` | A third-party plugin. Every one of its tools needs approval, whatever the tool declares; its output is fenced as untrusted data; it is started with only `PATH`, `HOME` and similar basics plus the variables named in its `env`, never the daemon's own keys. |
| `enabled` | `true` | `false` leaves the server out. Plugins are installed with `false`; `vigyl plugin enable` turns them on. |
| `trust_tools` | `[]` | Plugin tools that may run without approval. Only for `plugin: true` (refused otherwise). **Your risk:** a trusted tool runs on the model's choice alone. Tools that declare themselves destructive, the always-approve list above and your `hitl.require_for` keywords still ask. |
| `permissions` | none | The plugin's approved permission manifest (`tools`, `env`, `network`, `files`), written by `vigyl plugin install` / `approve` / `upgrade`. Only for `plugin: true`. **A plugin without one is not started.** Undeclared tools are refused, a tool runs at the stricter of its declared and annotated risk, only the declared `env` names reach it, `network` is a best-effort proxy guard and `files` is advisory: [PLUGIN-PERMISSIONS.md](PLUGIN-PERMISSIONS.md). |

Plugins are started after the built-in servers, and a plugin tool whose name is
already taken is skipped, so a plugin cannot stand in for a built-in tool.

Every built-in tool declares a risk, shown at the start of its description:
`[READ]` tools are read-only and run without asking; `[WRITE]` and
`[DESTRUCTIVE]` tools always wait for approval.

`vigyl integrations` lists each entry: whether every `${NAME}` it refers to
is set (names only, never values), and the last successful and failed tool
call the daemon recorded. `--check` also starts each enabled server, lists
its tools and stops it (`--timeout <seconds>`, default 20). `vigyl doctor`
shows the same summary without starting anything.

To write a new server, run `vigyl mcp scaffold <name>` in a Vigyl checkout:
it creates `packages/mcp-servers/src/<name>/` (server and test) and the
`vigyl-mcp-<name>` bin.

`vigyl integrations` also shows the MCP revision each server negotiated
(`MCP 2025-11-25 (stdio)`), from `--check` or from the daemon's last
connection. The SDK speaks the handshake revisions up to 2025-11-25; a server
that speaks only the stateless 2026-07-28 revision is reported as such
(docs/MCP-SPEC-STATUS.md).

### Remote servers, access, gateway (part 3)

A remote server has a `url` instead of a `command` (https, or http on
loopback only), and an optional `oauth` block for sign-in with
`vigyl mcp login <name>`. Its tools are treated like a plugin's: approval
unless named in `trust_tools`. See docs/REMOTE-MCP.md.

```json
{
  "mcp_servers": [
    { "name": "acme-tools", "url": "https://mcp.acme.example/mcp", "oauth": { "scopes": [], "redirect_port": 8477 }, "trust_tools": [] }
  ],
  "mcp_access": {
    "enabled": false,
    "default": "allow",
    "servers": { "prod-db": { "roles": ["owner", "admin"] } }
  },
  "mcp_gateway": {
    "enabled": false,
    "host": "127.0.0.1",
    "port": 8476,
    "requests_per_minute": 60,
    "approval_wait_seconds": 0
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `mcp_servers[].url` | none | A remote server over Streamable HTTP. Give either `url` or `command`. |
| `mcp_servers[].oauth.client_id` | none | A client registered in advance; otherwise Vigyl registers itself |
| `mcp_servers[].oauth.client_metadata_url` | none | An https URL serving Vigyl's client metadata document |
| `mcp_servers[].oauth.scopes` | `[]` | Scopes asked for at first sign-in |
| `mcp_servers[].oauth.redirect_port` | `8477` | The 127.0.0.1 port the browser returns to |
| `mcp_access.enabled` | `false` | Check which roles may use which server (docs/MCP-ACCESS.md) |
| `mcp_access.default` | `allow` | For a server not listed: `allow` or `deny` |
| `mcp_access.servers.<name>.roles` | none | Roles that may use it: owner, admin, member, viewer, api, system |
| `mcp_gateway.enabled` | `false` | The local MCP gateway (docs/MCP-GATEWAY.md); `vigyl mcp gateway` turns it on |
| `mcp_gateway.host` | `127.0.0.1` | 127.0.0.1, ::1 or localhost; nothing else is accepted |
| `mcp_gateway.port` | `8476` | Port |
| `mcp_gateway.requests_per_minute` | `60` | Per gateway key |
| `mcp_gateway.approval_wait_seconds` | `0` | How long a call waits for the owner; 0 means `hitl.timeout_seconds` |

Gateway clients use API keys with the `mcp:gateway` scope
(`vigyl api-key create --name cursor --scope mcp:gateway`). Tokens from
`vigyl mcp login` are kept in `.vigyl/mcp-oauth/` (0600), never in this file.
Vigyl's own abilities as an MCP server are `vigyl-mcp-self` (docs/MCP-SELF.md).

## Runtime state

Everything Vigyl writes lives under `.vigyl/` beside your config:

```
.vigyl/
├── daemon.pid              pid, start time, workspace
├── history.json            durable per-chat command history
├── dashboard.json          dashboard port and login token (0600, while running)
├── webhooks.json           incoming webhooks: ids and signing secrets (0600)
├── integrations.json       each MCP server's last success and last error, no secrets (0600, under workspace_root)
├── plugins/<name>/         an installed plugin: its npm packages and vigyl-plugin.json
├── oncall.json             the on-call schedule (0600, under workspace_root)
├── server-id               this server's id for the app's server panel (0600, under workspace_root)
├── relay-key.pem           the room key that signs phones' relay credentials (0600, under workspace_root)
├── relay-state.json        relay connection state for `vigyl relay status`, no secrets (under workspace_root)
├── baselines.json          anomaly baselines, when monitor.anomaly is on (0600, under workspace_root)
├── audit/                  the audit log: audit-YYYY-MM.jsonl, head.json (0600, under workspace_root)
├── incidents/<id>.json     one file per incident (0600, under workspace_root)
├── incident-index.json     incident memory: resolved incidents and their terms (0600, under workspace_root)
├── postmortems/<id>.md     postmortem drafts (0600, under workspace_root)
├── status-page/            index.html and status.json from vigyl status-page build (0600, under workspace_root)
├── cert-watch.json         which certificate and domain alerts were sent (0600, under workspace_root)
├── backup-verify.json      the last 200 backup checks, pass/fail per step (0600, under workspace_root)
├── uptime.json             the monitor's last 288 probes and 168 hourly buckets per service (0600, under workspace_root)
├── health-history.json     a reading every 30 minutes for 30 days, for forecasts (0600, under workspace_root)
├── forecast-alerts.json    which capacity alerts were sent today (0600, under workspace_root)
├── ports-baseline.json     the listeners approved by `vigyl ports baseline` (0600, under workspace_root)
├── policy.json             the command policy, written by you (POLICY.md; under workspace_root)
├── grants.json             just-in-time grants (0600, under workspace_root)
├── compliance/             `vigyl compliance export` output (0600 files, under workspace_root)
├── schedules.json          scheduled requests and their last run (0600, under workspace_root)
├── workflows/              workflow definitions, <name>.json (under workspace_root)
├── workflow-runs.json      the last 50 workflow runs and each cron trigger's last tick (0600, under workspace_root)
├── recordings/             session recordings, <id>.cast and <id>.json, when recordings.enabled (0600, under workspace_root)
└── logs/
    ├── daemon.log          structured JSON, credentials redacted
    ├── daemon.out          stdout/stderr of the background process
    └── commands/           full output per command, for /logs
```

Files overwritten by a self-healing patch are backed up under `.vigyl/backups/`
inside the workspace.

`.vigyl/` and `vigyl.config.json` are both added to `.gitignore` by
`vigyl init`.

## Choosing a provider

If `provider` is not set, Vigyl picks one in this order:

1. `VIGYL_PROVIDER`, if set
2. `provider` in `vigyl.config.json`, if set
3. `openai`, if an OpenAI key is present (env or file)
4. `anthropic`, if only an Anthropic key is present
5. otherwise `openai`, and startup fails asking for `OPENAI_API_KEY`

Default models: `gpt-4o-mini` for OpenAI, `claude-haiku-4-5` for Anthropic.
Both providers use schema-enforced structured output, so the model's reply
always parses. `vigyl doctor` checks the key for whichever provider is active.

## Local and other models, per agent, offline

`provider` can also be `ollama`, `lmstudio`, `gemini` or `openai_compatible`,
each with an optional block of its own. `llm.agents` gives the supervisor, the
log analyzer and the investigator their own `"provider:model"`; `llm.offline`
refuses every provider that is not on this machine. Every answer from every
provider is validated against its schema, with one retry. See
[MODELS.md](MODELS.md).

```json
{
  "provider": "openai",
  "openai": { "model": "gpt-4o-mini" },
  "ollama": { "base_url": "http://127.0.0.1:11434", "model": "llama3.1" },
  "lmstudio": { "base_url": "http://127.0.0.1:1234/v1", "model": "qwen2.5-7b-instruct" },
  "gemini": { "model": "gemini-2.5-flash" },
  "openai_compatible": { "base_url": "https://llm.example.com/v1", "model": "my-model", "api_key_env": "MY_LLM_KEY" },
  "llm": {
    "offline": false,
    "agents": { "supervisor": "openai:gpt-4o-mini", "analyzer": "ollama:llama3.1:8b", "investigate": "openai" }
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `ollama.base_url` | `http://127.0.0.1:11434` | https, or http to 127.0.0.1, localhost or [::1] only (all `base_url`s) |
| `ollama.model` | `llama3.1` | any model you have pulled |
| `lmstudio.base_url` | `http://127.0.0.1:1234/v1` | |
| `lmstudio.model` | none | required when LM Studio is used, here or as `"lmstudio:<model>"` |
| `gemini.model` | `gemini-2.5-flash` | key: `GEMINI_API_KEY` in `.env` |
| `gemini.base_url` | `https://generativelanguage.googleapis.com/v1beta` | |
| `openai_compatible.base_url`, `.model` | none | both required when it is used |
| `openai_compatible.api_key_env` | none | the `.env` variable holding its key; never another service's variable |
| `llm.offline` | `false` | checked at load and before every model call |
| `llm.agents.supervisor`, `.analyzer`, `.investigate`, `.monitor` | the default | `"provider:model"` or `"provider"`; `monitor` is reserved (nothing calls a model for it yet) |
| `llm.agents.reviewer` | the supervisor's model | the second opinion on destructive actions ([SECOND-OPINION.md](SECOND-OPINION.md)) |
| `llm.budget.monthly_usd` | none (no cap) | estimated USD per calendar month; spend is counted either way ([LLM-BUDGET.md](LLM-BUDGET.md)) |
| `llm.budget.warn_at` | `0.8` | one alert at this share of the cap |
| `llm.budget.on_cap` | `"stop"` | `"local"` switches to `llm.budget.local` (or the `ollama` block) when it answers; `"stop"` refuses model calls |
| `llm.budget.local` | the `ollama` block | `"ollama:<model>"` or `"lmstudio:<model>"` |
| `llm.budget.prices` | built-in estimates | USD per million tokens by exact model name |

```json
"llm": { "budget": { "monthly_usd": 25, "warn_at": 0.8, "on_cap": "local", "local": "ollama:llama3.1:8b" } }
```

### Local, open and flexible models (part 3, features 174-178)

```json
{
  "provider": "openai_compatible",
  "openai_compatible": { "base_url": "http://127.0.0.1:11434/v1", "model": "qwen2.5:7b", "schema_mode": "auto" },
  "llm": {
    "offline": true,
    "ops_model": { "base_url": "http://127.0.0.1:8080/v1", "model": "your-ops-model" },
    "routing": { "cost": { "enabled": false, "cheap": "openai_compatible:qwen2.5:7b", "min_confidence": 0.5 } }
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `openai_compatible.schema_mode` | `auto` | `json_schema`, `json_object` or `prompt`; `auto` steps down when the server rejects the format |
| `llm.ops_model.base_url`, `.model` | none | an OpenAI-compatible server for an ops-tuned model you serve ([OPS-MODEL.md](OPS-MODEL.md)) |
| `llm.ops_model.api_key_env`, `.schema_mode` | none, `auto` | as for `openai_compatible` |
| `llm.routing.cost.enabled` | `false` | easy read-only tasks to a cheap model first ([LOCAL-MODELS.md](LOCAL-MODELS.md)) |
| `llm.routing.cost.cheap` | `llm.ops_model` | `"provider:model"`; required when on and there is no ops model |
| `llm.routing.cost.features` | every easy feature | narrows the list; a decision (command, patch, tool call) is never eligible |
| `llm.routing.cost.min_confidence` | `0.5` | an answer with a lower numeric `confidence` falls back |

`vigyl models test <provider>` measures a model on the scenarios; `vigyl doctor --edge`
checks a board ([EDGE.md](EDGE.md)); `vigyl observe llm` shows what cost routing saved.

`vigyl llm spend` shows this month's estimate per agent. Pay-as-you-go command credits
([CREDITS.md](CREDITS.md)) need no config here: activate the credits key with `vigyl license activate`.

## MCP servers from OpenAPI

`vigyl mcp generate <spec> --name <n>` makes a server from an OpenAPI 3 file in
a Vigyl checkout; see [MCP-GENERATE.md](MCP-GENERATE.md). The server reads
`<NAME>_URL` and the variables named by `--auth` from its `env` block.

## AI operations (part 3)

Features 184-189: watching the apps that call models, vector databases,
inference servers, model rollouts, AI gateways and the agent runbooks. The
three MCP servers (`vigyl-mcp-vectordb`, `vigyl-mcp-inference`,
`vigyl-mcp-aigateway`) are configured under `mcp_servers` like any other; see
[VECTOR-DB.md](VECTOR-DB.md), [INFERENCE-SERVERS.md](INFERENCE-SERVERS.md) and
[AI-GATEWAY.md](AI-GATEWAY.md). The daemon blocks:

```json
{
  "llm_apps": {
    "enabled": false,
    "port": 4319,
    "key_env": "VIGYL_LLM_APPS_KEY",
    "capture_content": false,
    "max_body_kb": 1024,
    "prices": { "gpt-4.1-mini": { "input": 0.4, "output": 1.6 } },
    "baseline_hours": 24,
    "spike_ratio": 3,
    "min_hourly_usd": 1,
    "burst": { "window_minutes": 5, "min_errors": 10, "error_ratio": 0.5 },
    "cooldown_minutes": 30,
    "usage_apis": {
      "openai": { "enabled": false, "admin_key_env": "OPENAI_ADMIN_KEY", "app": "openai (organization)", "interval_minutes": 60 },
      "anthropic": { "enabled": false, "admin_key_env": "ANTHROPIC_ADMIN_KEY", "app": "anthropic (organization)", "interval_minutes": 60 }
    }
  },
  "model_rollout": {
    "watch_minutes": 30,
    "interval_seconds": 60,
    "max_cost_ratio": 1.5,
    "max_error_ratio": 2,
    "max_quality_drop": 0.1,
    "min_requests": 20
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `llm_apps.enabled` | `false` | the OTLP/HTTP JSON receiver on 127.0.0.1; see [LLM-APP-MONITORING.md](LLM-APP-MONITORING.md) |
| `llm_apps.port` | `4319` | not 4318, so a local collector keeps its port |
| `llm_apps.key_env` | `VIGYL_LLM_APPS_KEY` | the `.env` variable with the receiver's key; the key itself is refused in this file, and without it the receiver does not start |
| `llm_apps.capture_content` | `false` | keep prompts and completions an app put on its spans: masked, last 50, in memory only |
| `llm_apps.prices` | `{}` | USD per million tokens per model name on the span, for spans without a cost |
| `llm_apps.baseline_hours` / `spike_ratio` / `min_hourly_usd` | `24` / `3` / `1` | a cost spike: this hour at least spike_ratio times the hourly average, and at least min_hourly_usd |
| `llm_apps.burst.*` | `5` min, `10` errors, `0.5` | a provider failure burst per app and provider |
| `llm_apps.cooldown_minutes` | `30` | one alert per app or provider per cooldown |
| `llm_apps.usage_apis.openai.enabled` / `.anthropic.enabled` | `false` | poll the provider's organization cost API (read-only GET) into the same baseline; needs `llm_apps.enabled` |
| `llm_apps.usage_apis.*.admin_key_env` | `OPENAI_ADMIN_KEY` / `ANTHROPIC_ADMIN_KEY` | the `.env` variable with an organization Admin key; the key is refused in this file, and so are `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, chat tokens and `llm_apps.key_env` |
| `llm_apps.usage_apis.*.app` | `openai (organization)` / `anthropic (organization)` | the app name the daily spend is kept under |
| `llm_apps.usage_apis.*.interval_minutes` | `60` | 15 to 1440; cost data is daily, so more often gains nothing |
| `model_rollout.watch_minutes` | `30` | how long each step is watched; see [MODEL-ROLLOUT.md](MODEL-ROLLOUT.md) |
| `model_rollout.max_cost_ratio` / `max_error_ratio` / `max_quality_drop` | `1.5` / `2` / `0.1` | what counts as a regression of the new model against the old one |
| `model_rollout.min_requests` | `20` | fewer calls to the new model in a watch is reported as not enough to judge |

Variables for the servers (all in `.env`, named in each server's `env`):
`PINECONE_API_KEY`, `QDRANT_URL`, `QDRANT_API_KEY`, `WEAVIATE_URL`,
`WEAVIATE_API_KEY`, `WEAVIATE_BACKUP_BACKEND`, `PGVECTOR_DATABASE_URL`,
`VLLM_URL`, `VLLM_API_KEY`, `OLLAMA_URL`, `TRITON_URL`, `TRITON_METRICS_URL`,
`INFERENCE_ALLOW_PRIVATE_HTTP`, `LITELLM_URL`, `LITELLM_MASTER_KEY`,
`LITELLM_ALLOW_PRIVATE_HTTP`, `PORTKEY_API_KEY`. Which vendor API versions were
checked: [AI-OPS-STATUS.md](AI-OPS-STATUS.md). The five runbooks for agent
systems are in the hub: `vigyl runbook search ai`.
