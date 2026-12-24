# Feature flags

Four MCP servers check, toggle and roll back feature flags: LaunchDarkly,
Unleash, GrowthBook and Flagsmith. Each offers the same five tools (the
prefix is `ld`, `unleash`, `gb` or `flagsmith`):

| Tool | Risk | What it does |
|---|---|---|
| `<p>_list_flags` | read | Flags and whether each is on, per environment |
| `<p>_flag_state` | read | One flag, per environment |
| `<p>_toggle_flag` | write | On or off in a **non-production** environment; refuses production by itself |
| `<p>_toggle_flag_production` | destructive | On or off in any environment, production included |
| `<p>_rollback_flag` | destructive | Roll back by turning the flag off (the kill switch) |

Every change tool is in the daemon's `ALWAYS_APPROVE`, so a person approves it
whatever the server says. The two destructive ones can only be approved in the
Vigyl app; Telegram, Slack, Discord and Teams refuse them.

**Production** is an environment whose key or name has a word `prod`,
`production`, `prd` or `live`, or (Unleash) whose type is `production`, or one
you list in `FLAG_PRODUCTION_ENVIRONMENTS` (comma separated) in the server's
`env`. If your production is called `main`, list it.

## During an incident

A flag change that runs while an incident is open is added to that incident's
timeline, for example:

> Feature flag change (LaunchDarkly): new-checkout in production (production): on -> off, via ld_rollback_flag.

With no incident open nothing is written.

## Set up

Add the servers you use to `mcp_servers`:

```json
{
  "mcp_servers": [
    { "name": "launchdarkly", "command": "vigyl-mcp-launchdarkly",
      "env": { "LAUNCHDARKLY_API_TOKEN": "${LAUNCHDARKLY_API_TOKEN}", "LAUNCHDARKLY_PROJECT": "shop" } },
    { "name": "unleash", "command": "vigyl-mcp-unleash",
      "env": { "UNLEASH_URL": "https://unleash.example.com", "UNLEASH_API_TOKEN": "${UNLEASH_API_TOKEN}" } },
    { "name": "growthbook", "command": "vigyl-mcp-growthbook",
      "env": { "GROWTHBOOK_API_KEY": "${GROWTHBOOK_API_KEY}" } },
    { "name": "flagsmith", "command": "vigyl-mcp-flagsmith",
      "env": { "FLAGSMITH_API_KEY": "${FLAGSMITH_API_KEY}", "FLAGSMITH_PROJECT": "12" } }
  ]
}
```

| Server | Host | Credential | Project |
|---|---|---|---|
| LaunchDarkly | `https://app.launchdarkly.com/api/v2` (fixed) | `LAUNCHDARKLY_API_TOKEN` (an access token with writer role for changes) | `LAUNCHDARKLY_PROJECT` (key) |
| Unleash | `UNLEASH_URL` (required; your instance or Unleash Cloud), `/api/admin` | `UNLEASH_API_TOKEN` (admin or personal access token) | `UNLEASH_PROJECT` (default `default`) |
| GrowthBook | `https://api.growthbook.io`, or `GROWTHBOOK_API_URL` for self-hosted | `GROWTHBOOK_API_KEY` (secret key) | none |
| Flagsmith | `https://api.flagsmith.com`, or `FLAGSMITH_API_URL` for self-hosted | `FLAGSMITH_API_KEY` (organisation API key, sent as `Api-Key`) | `FLAGSMITH_PROJECT` (numeric id); environments by their environment key |

Self-hosted URLs must use https and carry no user name, password or query.
The servers never follow a redirect, cap response size, time out after 15
seconds and never relay the credential.

The request shapes follow each vendor's published Admin/REST API; check them
against your own instance once before relying on them in an incident.
