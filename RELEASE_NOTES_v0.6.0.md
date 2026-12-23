# Vigyl v0.6.0 - a local terminal, signed webhooks, Enterprise and docs

You can now run commands from a terminal in the local dashboard, and let
Zapier, n8n or Make trigger Vigyl with signed webhooks. The app shows the
server it is connected to. The billing server gains an Enterprise plan and
a customer portal with Sign in with GitHub, and the website has a full
documentation section. Neither the website nor the billing server is live
yet.

## What is new

### A terminal in the local dashboard

The dashboard at `127.0.0.1:8473` can now run commands as well as show
them. It is off by default. Turn it on with `dashboard.terminal: true` or
`VIGYL_DASHBOARD_TERMINAL=true`, restart the daemon, and use the link that
`vigyl dashboard` prints.

Commands go through the same checks as every other channel. Anything that
needs approval shows an Approve / Deny card, and output has secrets
redacted. The terminal keeps a short recall list in the page's memory only
and stores nothing in the browser. It listens on `127.0.0.1` only; from
another machine, use an SSH tunnel.

### Signed incoming webhooks

```bash
vigyl webhook create zapier
vigyl webhook list
vigyl webhook disable <id>
vigyl webhook enable <id>
vigyl webhook allow-destructive <id> on|off
vigyl webhook delete <id>
```

Webhooks are off by default (`webhooks.enabled`, or
`VIGYL_WEBHOOKS_ENABLED=true`) and listen on `127.0.0.1:8474`. Every request
must be signed: `X-Vigyl-Timestamp` and `X-Vigyl-Signature: sha256=<HMAC>`
over `timestamp.body` with the webhook's secret. Requests older than five
minutes and replays are refused. `create` prints the secret once, with a
ready-to-run `curl` test.

A command that needs approval is refused unless that webhook has
allow-destructive on **and** the request says `"approved": true`. Zapier
runs in the cloud, so reaching your server means putting the webhook
behind a tunnel or a TLS reverse proxy yourself.

### Server info in the app

The app's new server screen shows the server's platform, daemon version,
uptime, model, plan, and which agents and interfaces (Telegram, Slack,
dashboard, terminal) are running.

### Enterprise plan

Enterprise has unlimited commands and seats, team invites and priority
email support. Team invites are never limited by seats on Enterprise.
**An Enterprise licence needs v0.6.0**: v0.5.0 does not know the plan and
refuses it.

### Customer portal and documentation (not live yet)

The billing server has a customer portal: sign in with GitHub to see your
licences and have a key sent again to your verified email. The website has
24 documentation pages with in-browser search. Both ship when vigyl.dev
goes live.

## What changed

- `vigyl team status` shows "N used, unlimited" on Enterprise.
- Logs redact webhook secrets.
- The billing server's licence table is migrated to accept the new plan
  on its first start, keeping every row. Back up its database file first.

## Security, plainly

As in v0.5.0, the app uses HMAC to authenticate devices. The connection
still has **no TLS**, so use a trusted network or a VPN.

The dashboard and terminal listen on `127.0.0.1` only. The webhook listener
also defaults to `127.0.0.1`; if you change its host, it serves plain HTTP,
so put TLS in front of it. Anyone holding a webhook's secret can run
commands through it, and with allow-destructive on they can approve them
too.

## Install or upgrade the daemon

```bash
npm install -g @vigylx/cli
```

If you are upgrading, restart the daemon after the install.

```bash
vigyl stop
vigyl start
```

The public npm packages are `@vigylx/cli`, `@vigylx/daemon`, `@vigylx/slm`
and `@vigylx/mcp-servers`. Both `@vigylx/web` and `@vigylx/billing-server`
are private and are not on npm.

## Known limits

- Neither the website nor the billing server is deployed. vigyl.dev is
  not live, so the portal, Enterprise checkout and docs site are not
  reachable yet.
- Webhooks have not been tested from a real Zapier account.
- The app connection still lacks TLS.
- The app is not in any store.
- All dashboard browser sessions share one approval owner.
- Vigyl cannot yet match a Node.js `ReferenceError` such as
  `x is not defined` to a file, so self-heal does not attempt a fix.

## Open source

Vigyl is licensed under AGPL-3.0. The code is at
https://github.com/ankithm-113/vigyl.

- Ankith
