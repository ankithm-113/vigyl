# Vigyl v1.6.0 - reach me anywhere, keep it safe, build on it

This release covers Months 14, 15 and 16 of the roadmap after v1.0.0 (there
were no separate v1.4.0 or v1.5.0): more ways to reach Vigyl, security and
cost checks, and a platform others can build on.

**One change in how approvals work:** no chat app approves a destructive
action any more. Telegram, Slack, Discord, Teams and WhatsApp can approve
writes; a destructive request shows Deny only there and goes to the Vigyl app
on your phone, where you approve it with your fingerprint or face. One setting,
`channels.chat_destructive_approval`, turns chat approval back on.
[docs/APPROVALS.md](docs/APPROVALS.md)

None of the new integrations has run against a real account yet, and the new
phone features have not run on a device yet; both are tested against faithful
fakes.

## What is new

### Channels (Month 14)

- **Discord and Microsoft Teams**, through one channel layer that Telegram and
  Slack now use too. [Discord](docs/DISCORD.md), [Teams](docs/TEAMS.md)
- **WhatsApp**, with signed webhooks and reply-button approvals, and
  **email-to-command**: an alert email opens an incident.
  [WhatsApp](docs/WHATSAPP.md), [email](docs/EMAIL-INTAKE.md)
- **In the app (Android):** push-to-talk voice input that only fills the command
  box (on-device recognition, no audio kept), approval notifications that work
  on a Wear OS watch (Approve opens the phone's biometric prompt), and a
  home-screen widget. [Voice](docs/VOICE.md),
  [widgets and watch](docs/ANDROID-WIDGETS-WEAR.md)

### Security, cost and compliance (Month 15)

- Vulnerability scans (trivy, snyk) and a secrets check before every deploy
  (gitleaks). [docs/SECURITY-SCANS.md](docs/SECURITY-SCANS.md)
- Certificate and domain expiry warnings, and backup verification.
  [Certificates](docs/CERT-WATCH.md), [backups](docs/BACKUP-VERIFY.md)
- Cloud cost by service and "why did it spike", and an idle-resource reaper that
  deletes only after a dry run, a snapshot and your approval.
  [Cost](docs/COST.md), [reaper](docs/REAPER.md)
- Secrets from 1Password, HashiCorp Vault, Doppler or AWS Secrets Manager, read
  when a server starts and never written anywhere. [docs/VAULTS.md](docs/VAULTS.md)
- Policy-as-code that can only add restrictions, just-in-time access grants that
  expire on use, and a compliance evidence export (evidence, not certification).
  [Policy](docs/POLICY.md), [grants](docs/JIT-ACCESS.md),
  [export](docs/COMPLIANCE-EXPORT.md)

### Platform (Month 16)

- A natural-language scheduler and workflows. Neither can ever run a destructive
  action. [Schedules](docs/SCHEDULES.md), [workflows](docs/WORKFLOWS.md)
- Your own and local models: Ollama, LM Studio, Gemini or any OpenAI-compatible
  server, per agent, with an offline mode. [docs/MODELS.md](docs/MODELS.md)
- `vigyl mcp generate` turns an OpenAPI spec into a risk-tagged MCP server.
  [docs/MCP-GENERATE.md](docs/MCP-GENERATE.md)
- Session recordings (secrets removed before anything is written) and team
  analytics from your own data. [Recordings](docs/RECORDINGS.md),
  [analytics](docs/ANALYTICS.md)
- MSP mode for consultants who run many client orgs, paid plugins and a bounty
  program. [MSP](docs/MSP.md), [marketplace](docs/MARKETPLACE.md)
- A GitHub Action and a VS Code extension. Neither can approve anything.
  [Action](docs/GITHUB-ACTION.md), [VS Code](docs/VSCODE.md)

### Also ready: the first part of the next list

- **Smarter agents:** per-server memory you can see and delete, policy
  suggestions learned from your approvals (applied only after you approve
  them), a confidence score on every answer and fix (it can only add an
  approval, never remove one), `/dryrun`, `/explain`, and a second, independent
  check before any destructive action that can block it but never approve it.
  [Memory](docs/MEMORY.md), [dry run and explain](docs/DRY-RUN.md),
  [second opinion](docs/SECOND-OPINION.md)
- **Built-in server health with no extra tools:** a health snapshot, uptime
  history, plain-language log search, a port explorer, a service map and
  capacity forecasts. [docs/BUILT-IN-HEALTH.md](docs/BUILT-IN-HEALTH.md)
- **Data safety:** a safe SQL console (read-only by default, writes only after a
  rolled-back preview), a slow-query detective, a migration guard, Redis,
  ClickHouse, Elasticsearch/OpenSearch, MySQL and MongoDB, one-tap backups, and
  masking of emails, cards and tokens before anything reaches the model.
  [SQL console](docs/SQL-CONSOLE.md), [migrations](docs/MIGRATION-GUARD.md),
  [databases](docs/DATABASES.md), [masking](docs/DATA-MASKING.md)
- **Team process:** shift handovers, war rooms, two-person approvals for the
  riskiest actions, blameless scorecards, customer-impact estimates and SLOs
  with error budgets. [Two-person](docs/TWO-PERSON.md),
  [handover](docs/HANDOVER.md), [war room](docs/WAR-ROOM.md),
  [scorecards](docs/SCORECARDS.md), [impact](docs/IMPACT.md), [SLOs](docs/SLO.md)

## Install or upgrade

```bash
npm install -g @vigylx/cli @vigylx/mcp-servers
vigyl stop
vigyl start
```

## Known limits

- No new integration has run against a real account, and the voice, watch and
  widget features have not run on a phone yet (they need the APK).
- The VS Code extension and the GitHub Action are not in their marketplaces yet.
- vigyl.dev, the billing server and the relay are still not deployed, so the
  status page, MSP accounts, paid plugins and email intake are not live.

## Open source

AGPL-3.0, at https://github.com/ankithm-113/vigyl.

- Ankith
