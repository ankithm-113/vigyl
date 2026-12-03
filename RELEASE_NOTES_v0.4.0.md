# Vigyl v0.4.0 - billing, seven MCP servers and teams

v0.1.0 ran commands on your server from Telegram and fixed failed builds.
v0.2.0 added cloud services. v0.3.0 added the mobile app. v0.4.0 adds four
more cloud integrations, team invitations and the first enforced billing
limits. The daemon still runs on your own machine.

## What is new

### Free, Pro and Team

- **Free:** 100 commands per month by default, enforced by the daemon.
  The limit is configurable with `billing.free_command_limit`; usage resets
  monthly. Approving an already-counted command does not count it again,
  and a refusal because the daemon is busy does not consume a command.
- **Pro and Team:** a validated licence unlocks unlimited commands. Free
  allows one device seat; Pro uses the licence seat count (default 1),
  and Team uses the licence seat count (default 10).
- **Licence management:** check your usage and licence, or activate a key:

  ```bash
  vigyl license status
  vigyl license activate <key>
  ```

  The daemon validates licence keys against the billing server over HTTPS
  only. Billing state files use mode `0600`.

Commands and device seats are the enforced plan limits. There is no server
count limit, no MCP gating and no plan-specific dashboards. Prices are set
in Stripe, not in the product.

### Four new MCP integrations (seven total)

- **Vercel:** list projects and deployments, check deployment status, list
  environment variable names (never values), and redeploy.
  Tools: `vercel_list_projects`, `vercel_deployments`, `vercel_deploy_status`,
  `vercel_env_vars`, `vercel_redeploy`.
- **Railway:** list projects, services and deployments, and trigger a deploy.
  The integration uses GraphQL and handles GraphQL error arrays.
  Tools: `railway_projects`, `railway_services`, `railway_deployments`,
  `railway_deploy`.
- **Supabase:** project health and other project information; strictly
  read-only SQL queries with a lexical guard, a LIMIT wrapper and the API's
  `read_only` flag. Tools: `supabase_project_health`,
  `supabase_functions_list`, `supabase_storage_buckets`,
  `supabase_auth_stats`, `supabase_db_query`.
- **AWS CloudWatch:** read-only alarms, metrics and log search.
  Tools: `cloudwatch_alarms`, `cloudwatch_metric`, `cloudwatch_logs`,
  `cloudwatch_log_groups`. See the least-privilege IAM policy in
  [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md).

Firebase (`firestore_query`, `auth_user_count`, `auth_users_today`), GitHub
(`list_prs`, `ci_status`, `recent_commits`, `trigger_workflow`, `create_issue`)
and Postgres (`db_query`, `db_health`, `db_schema`) remain available.
Every tool result is fenced as untrusted data. The write tools
`vercel_redeploy`, `railway_deploy`, `trigger_workflow` and `create_issue`
require approval.

The new four integrations were tested against the documented APIs offline.
Live checks with real service tokens are still pending.

### Teams

- **Invite a teammate:** `vigyl team status`, `vigyl team invite` and
  `vigyl team remove` manage the team from the CLI. In the app, go to
  **Servers -> TEAM** to manage the team and **Add Server -> INVITE TOKEN**
  to redeem an invitation.
- **One-time invitations:** tokens expire after 24 hours, are stored only
  as SHA-256 hashes, and issue real HMAC device credentials on redemption.
  Pending invites count towards the seat limit.
- **Roles and removal:** the first devices on the machine are admins.
  Members cannot invite or remove devices, and the last admin cannot be
  removed. Removing a member revokes its credentials and drops the live
  connection.
- **Team view:** shows when a device was last seen, not live online status.

### The app's paywall

- A refused command at the free-tier limit opens a dismissible paywall
  with FREE, PRO and TEAM plans, without prices. The daemon's original
  refusal text stays visible, along with the `vigyl license activate <key>`
  hint.
- **Servers -> PLANS** opens it at any time.
- Checkout goes through the billing server. The email is sent in a POST
  body and the app only opens HTTPS links. Paywall state belongs to the
  selected server and is cleared when switching servers.

## Security, plainly

Device connections use HMAC-SHA256 over the device id, timestamp and nonce,
with replay protection. That authenticates devices, but does not encrypt
traffic. The app still uses plain `ws://` on the LAN; there is **no TLS** yet.
The app asks for consent per host before connecting, and before sending an
invite token over plain HTTP. Use a trusted network or VPN, not the public
internet.

## How failures are classified

The daemon uses its own fast-path rules, matching specific error strings:
nine failure types plus unknown. The local model package `@vigylx/slm` is
optional, not used by default. In our own benchmark the small local models
answered about 36% of their test cases correctly and took 10-50 seconds
per call. See [`docs/SLM-BENCHMARK.md`](docs/SLM-BENCHMARK.md) for the results.

## Install or upgrade the daemon

```bash
npm install -g @vigylx/cli
vigyl init
vigyl start
```

For an existing installation, update `@vigylx/cli`, then restart the daemon
with `vigyl stop` and `vigyl start`.

The public npm packages are `@vigylx/cli` (owns the `vigyl` command),
`@vigylx/daemon` (the library), `@vigylx/slm` and `@vigylx/mcp-servers`.
The billing server, `@vigylx/billing-server`, is private and is not on npm.

## Getting the app

This is still an early beta. The app is not on any store yet: Android is
our store path, with Play internal testing and the APK build both pending.
See [`docs/BUILDING-THE-APP.md`](docs/BUILDING-THE-APP.md) for building from
source. iPhone testing is via Expo Go from source only; there is no Apple
developer account for a native distribution build.

## Known limits

- No TLS on the app-to-daemon connection.
- Live checks of the four new integrations with real tokens are pending.
- Billing checkout needs a deployed billing server and verified Stripe setup
  before paid plans can be offered.
- No store distribution or downloadable release APK yet.

## Open source

Vigyl remains self-hosted and AGPL-3.0, with a free tier and optional paid
plans. The code is at https://github.com/ankithm-113/vigyl.

- Ankith
