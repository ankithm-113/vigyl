# Vigyl v0.7.0 - log analysis, on-call, metrics and ARM

Vigyl can now read a log and tell you what is wrong, send approvals to whoever is
on call, open a PagerDuty incident when it cannot fix something, and show your
Datadog numbers in the app. It is tested on ARM64 Linux, so it runs on a
Raspberry Pi or an Oracle Cloud Ampere server. The billing server gains a
referral program; it is not live yet.

## What is new

### Log analysis

```bash
vigyl analyze --file /var/log/app.log
vigyl analyze --service nginx
vigyl analyze --file app.log --json
```

Vigyl reads the newest 500 lines and returns a summary, error and warning
counts, the time range, anomalies by severity and suggested fixes. Suggested
commands are only shown, never run. If you run one, it goes through the normal
approval checks. Each analysis counts as one command against the free tier.

From the app, Telegram or Slack, send `/analyze <file or service>`. Remote
requests can read only files in the workspace or in the folders you list under
`analyze.paths`. Secrets in log lines are redacted before the model sees them,
and log text is treated as data, never as instructions.

An optional log watcher (`analyze.watch`, off by default) alerts you about new
errors in the files you list, at most three alerts a minute per file.

### On-call rotation

```bash
vigyl oncall list
vigyl oncall add <deviceId> <start> <end>
vigyl oncall remove <shiftId>
```

Team admins can also manage shifts from the app (Team, then On call). When a
teammate's command needs approval, the person on call gets the approval card
too, marked "You are on call". Either of them can approve it, once. Nobody else
can, and the approval is never sent to every device.

### PagerDuty escalation

When self-heal gives up, Vigyl can open a PagerDuty incident through the Events
API. It is off by default. Turn it on with `escalation.pagerduty.enabled` and
put the routing key in the environment as `PAGERDUTY_ROUTING_KEY`, never in the
config file. Secrets are redacted, repeats of the same command go into one
incident, and Vigyl opens at most 10 an hour.

### Metrics in the app

With the Datadog MCP server configured, the Agents screen shows CPU, memory and
load (`metrics.datadog.queries` to change them). The daemon asks Datadog
directly with no model call, so this does not count against the free tier. One
snapshot is cached for 60 seconds, and the app asks only while that screen is
open.

### ARM64 and a better PTY check

`vigyl doctor` now runs a real command in a terminal instead of only checking
that node-pty loads, and prints the fix for your platform when it fails.
`vigyl doctor --pty` runs just that check. See [docs/ARM.md](docs/ARM.md) for
Raspberry Pi and Oracle Ampere set-up. node-pty has no prebuilt Linux binary,
so Linux needs build tools (`build-essential` and `python3`) for the install.

### Referrals (billing server, not live yet)

Customers get a referral link in the portal. A new customer who uses it gets
20% off for three months. The referrer gets a credit worth one month of their
plan after the new customer's first payment, at most 12 a year. One discount
applies per checkout, so a referral checkout cannot also take a promotion code.

## What changed

- On macOS, node-pty's helper sometimes installs without permission to run,
  which made every command fail with `posix_spawnp failed`. Vigyl now fixes
  that itself the first time it loads.
- `/metrics`, `/oncall` and `/analyze` are answered outside the command log.

## Security, plainly

As in v0.6.0, the app uses HMAC to authenticate devices. The connection still
has **no TLS**, so use a trusted network or a VPN.

Approvals still need the person who asked or, now, the person on call. Log
analysis from the app cannot read files outside the folders you allow.

## Install or upgrade the daemon

```bash
npm install -g @vigylx/cli
```

On Linux, install the build tools first (`sudo apt install -y build-essential
python3` on Debian, Ubuntu or Raspberry Pi OS). If you are upgrading, restart the
daemon after the install.

```bash
vigyl stop
vigyl start
```

The public npm packages are `@vigylx/cli`, `@vigylx/daemon`, `@vigylx/slm`
and `@vigylx/mcp-servers`. Both `@vigylx/web` and `@vigylx/billing-server`
are private and are not on npm.

## Known limits

- Neither the website nor the billing server is deployed, so referrals, the
  portal and checkout are not reachable yet.
- On-call routing, PagerDuty escalation and the metrics widget have not been
  tested against real accounts or a second phone yet.
- The real Raspberry Pi and Oracle hardware steps are not yet tested on the
  hardware itself; CI covers ARM64 Ubuntu.
- The app connection still lacks TLS, and the app is not in any store.

## Open source

Vigyl is licensed under AGPL-3.0. The code is at
https://github.com/ankithm-113/vigyl.

- Ankith
