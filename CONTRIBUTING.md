# Contributing to Vigyl

Thanks for helping. Vigyl is AGPL-3.0-only. Issues and pull requests are welcome; for anything larger
than a fix, open an issue first so we can agree on the shape before you write it.

The basics for every pull request:

- `npx turbo run test --force` passes, and `npx tsc -b packages/daemon packages/cli` is silent.
- Tests are `node:test` + `node:assert/strict`, next to the source as `*.test.ts`.
- Commit messages start with `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `build:` or `chore:`, and the body
  says why.
- Every commit carries a `Signed-off-by:` line (see the DCO below).

## Bounties

Some issues carry the `bounty` label and a fixed price. They are paid when the pull request is merged.

### Tiers

| Price | Work |
|---|---|
| **$15** | A simple read-only MCP server (at most 5 tools), generated with the scaffold |
| **$30** | An MCP server with write tools, plus tests and a docs page |
| **$50** | A channel adapter (for example Mattermost or Google Chat) |
| **$75** | A runbook pack: 5 runbooks, tested |

### Requirements

A bounty pull request is merged, and paid, only when all of these hold:

1. **Start from the scaffold.** Run `vigyl mcp scaffold <name>` in a checkout (or `vigyl mcp generate` for an
   OpenAPI service) and build on what it creates: the timeout, the output size cap and the untrusted-output
   fence come with it.
2. **Every tool has a `risk` tag** (`read`, `write` or `destructive`). Anything that changes state is `write`
   or `destructive`, so it needs an approval; investigation mode only ever calls `read` tools.
3. **Tests, and a docs page with a least-privilege scope list.** The page under `docs/` says which token
   scopes or roles the server needs, the smallest set that works, and what each tool does with them.
4. **An AGPL-compatible licence and a DCO sign-off.** Your contribution is licensed under AGPL-3.0-only like
   the rest of the repo, and every commit ends with `Signed-off-by: Your Name <you@example.com>`
   (`git commit -s` adds it). The sign-off is your statement, under the
   [Developer Certificate of Origin](https://developercertificate.org/), that you have the right to submit it.
5. **No telemetry, and no secrets in logs.** Credentials come from environment variables named in the config
   (never values in a file); nothing is sent anywhere except the service the server talks to; error messages
   and logs never include a token, key, password or a full request.

### Claiming one

Comment on the issue to claim it, then open a draft pull request within a week so others can see it is taken.
One bounty per person at a time. If two pull requests solve the same bounty, the first one that meets every
requirement is merged.

### Payouts

The payout method (for example GitHub Sponsors, Wise or UPI) is **decided by the maintainer** and agreed with
you when the pull request is merged. Nothing is paid automatically. Merged bounties are listed on a public
leaderboard.

### Starter bounties

Good first bounties, each an MCP server or adapter unless the issue says otherwise:

Mattermost, Google Chat, Zulip, Matrix, Linear (an incident log, beside the existing issue tools),
Notion (incident log), Confluence (postmortems), Splunk, Elastic/OpenSearch, Loki, Honeycomb, Rollbar,
Bugsnag, Uptime Kuma, Healthchecks.io, Fly.io, Render, Netlify, Heroku, Vercel Edge Config, Redis,
MongoDB Atlas, MySQL, ClickHouse, RabbitMQ, Kafka, Nginx, Caddy, systemd, Ansible, Nomad, Consul,
S3/R2/Backblaze.

Open a bounty issue with the **Bounty** issue template.

### Selling a plugin instead

A server you would rather publish yourself can go in the plugin registry, free or paid: paid plugins pay
their author 80% of each sale by default. See [docs/MARKETPLACE.md](docs/MARKETPLACE.md).
