# Vigyl v0.5.0 - Slack, a local dashboard and nine MCP servers

You can now give Vigyl commands from Slack and read past commands and
their output in a browser. Datadog and PagerDuty bring the number of
cloud integrations to nine. The website and annual billing are in the
repo, but neither is live yet.

## What is new

### Local dashboard

Run `vigyl dashboard` for a login link to the read-only page at
`127.0.0.1:8473`. You only need the link once per browser session. The
page shows your command history and output, with secrets redacted.

The dashboard is on by default. Set `dashboard.enabled` to `false` to
turn it off. If Vigyl runs on another machine, open an SSH tunnel first,
then open the link on your own machine.

### Slack

Slack runs alongside Telegram and is off by default. It uses Socket Mode,
so you do not need to open an inbound port.

```bash
vigyl slack connect
vigyl slack status
vigyl slack disconnect
```

Only members whose Slack ids are on the allow-list can give commands.
You can also limit commands to a list of channels and pin the workspace.
Approvals use buttons. Only the person who asked can approve the action.

Vigyl redacts secrets from command output. You can also choose a channel
for self-heal notices.

### Two new MCP integrations (nine total)

- **Datadog** (`vigyl-mcp-datadog`) lets you check metrics, monitors and
  incidents. Posting an event and muting a monitor always need approval.
  A mute lasts from 1 minute to 7 days. There is no indefinite mute.
- **PagerDuty** (`vigyl-mcp-pagerduty`) lets you check incidents, see who
  is on call (names only) and list services. Acknowledging, resolving
  and creating incidents always need approval.

Datadog's v1 events API is closed to new organisations, so Datadog may
refuse `datadog_post_event` there.

### Website and annual billing

You can build and host the Next.js site in `packages/web`. It has a
landing page, a plans page that posts to the billing server's checkout
and a page where you can check a licence.

The billing server now supports optional yearly Stripe prices. If you
set them up, customers can choose monthly or annual billing at checkout.
Prices live only in Stripe.

## What changed

- The billing server now sets the licence plan from the price actually
  paid. It no longer takes the plan from checkout metadata.
- If the model or the security policy refuses a request, nothing runs
  and the request does not count against your free tier.
- The team list shows each member's device label in place of their id.
- MCP tool calls now have 35 seconds to finish, up from 10.
- Vigyl redacts all kinds of Slack tokens from logs.

## Security, plainly

As in v0.4.0, the app uses HMAC to authenticate devices. The connection
still has **no TLS**, so use a trusted network or a VPN.

The dashboard listens on `127.0.0.1` only.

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

- We have yet to test Slack against a real workspace or Datadog and
  PagerDuty against real accounts.
- Neither the website nor the billing server is deployed. vigyl.dev is
  not live.
- The app connection still lacks TLS.
- The app is not in any store. Build it from source for Android or use
  Expo Go on iPhone.
- Vigyl cannot yet match a Node.js `ReferenceError` such as
  `x is not defined` to a file, so self-heal does not attempt a fix.

## Open source

Vigyl is licensed under AGPL-3.0. The code is at
https://github.com/ankithm-113/vigyl.

- Ankith
