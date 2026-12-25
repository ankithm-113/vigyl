# Vigyl v1.9.0 - smarter, safer, and part of the agent world

This release finishes the second list (features 61-120) and starts the third
(121-134). There were no separate v1.7.0 or v1.8.0.

As always: nothing new can approve on its own. Read-only work runs; every
write and destructive action waits for a person, and no chat app approves a
destructive action (the Vigyl app does, with your fingerprint or face).

None of the new integrations has run against a real account yet, and the new
phone features need the APK; everything is tested against faithful fakes.

## What is new since v1.6.0

### Mobile
An offline queue (commands only, never approvals), read-only assistant
shortcuts, a lock-screen status with safe actions, approval notifications
that show the exact command, a low-bandwidth mode and an incident mode.
[docs/MOBILE.md](docs/MOBILE.md)

### Developer workflow
Preview environments, release notes from merged PRs, feature flags
(LaunchDarkly, Unleash, GrowthBook, Flagsmith), deploy freezes, canary and
blue-green help that never promotes on its own, and dependency upgrades that
open a PR only when tests pass.
[Previews](docs/PREVIEWS.md), [flags](docs/FEATURE-FLAGS.md),
[freezes](docs/DEPLOY-FREEZE.md), [canary](docs/CANARY.md),
[dependencies](docs/DEPENDENCIES.md)

### Security and trust
A login watcher, auto-ban that can never lock you out (off by default),
port, firewall and config drift alerts, a safe mode for juniors, and a
prompt-injection shield: suspicious text anywhere it reaches the model can
only add an approval, never change what Vigyl may do.
[Login watch](docs/LOGIN-WATCH.md), [auto-ban](docs/AUTO-BAN.md),
[drift](docs/DRIFT.md), [safe mode](docs/SAFE-MODE.md),
[injection shield](docs/INJECTION-SHIELD.md)

### Platform and ecosystem
Plugins now run only with an approved permission manifest: undeclared tools
are refused, a tool runs at the stricter of its manifest and its own claims,
only declared variables reach it, and network access goes through a guard.
**If you installed a plugin before, run `vigyl plugin approve <name>` once.**
Also: one-click templates, a community runbook hub, shell integration, a
browser extension and status badges.
[Plugin permissions](docs/PLUGIN-PERMISSIONS.md), [templates](docs/TEMPLATES.md),
[runbook hub](docs/RUNBOOK-HUB.md), [shell](docs/SHELL.md),
[browser extension](docs/BROWSER-EXTENSION.md), [badges](docs/BADGES.md)

### Business
Credit packs, a student and open-source licence, affiliates, an expert
marketplace scaffold, monthly LLM spend caps and an MSP client health board.
No code moves money; payouts stay manual.
[Credits](docs/CREDITS.md), [student/OSS](docs/STUDENT-OSS.md),
[affiliates](docs/AFFILIATES.md), [experts](docs/EXPERTS.md),
[LLM budget](docs/LLM-BUDGET.md)

### New territories
Raspberry Pi fleets, a home lab (Proxmox, TrueNAS, Home Assistant, Pi-hole),
game servers, WordPress and Shopify care, app store releases (Google Play,
App Store Connect) and CDNs (Fastly, CloudFront, Akamai).
[Fleet](docs/FLEET.md)

### The agent world (the third list begins)
- **MCP, today's spec:** protocol negotiation, progress for long tools, MCP
  Apps shown in a locked-down sandbox, remote MCP servers over HTTPS with
  OAuth, per-role server access, `vigyl-mcp-self` (use Vigyl from Claude
  Desktop, Cursor or VS Code; it can never approve), the MCP registry, and a
  local MCP gateway. [Spec status](docs/MCP-SPEC-STATUS.md),
  [remote](docs/REMOTE-MCP.md), [self](docs/MCP-SELF.md),
  [gateway](docs/MCP-GATEWAY.md)
- **Agent-to-agent (A2A 1.0):** Vigyl can take tasks from other agents
  (off by default; a remote agent can never approve) and call them after you
  confirm; it reads a repo's AGENTS.md as guidance that cannot weaken its
  safety; exports and imports Agent Skills; hands evidence to coding agents;
  and keeps delegation contracts. [A2A](docs/A2A.md),
  [AGENTS.md](docs/AGENTS-MD.md), [skills](docs/SKILLS.md),
  [hand-off](docs/HANDOFF.md), [delegation](docs/DELEGATION.md)

## Install or upgrade

```bash
npm install -g @vigylx/cli @vigylx/mcp-servers
vigyl stop
vigyl start
```

## Known limits

- No new integration has run against a real account yet; the phone features
  need the APK test.
- vigyl.dev, the billing server and the relay are still not deployed.

## Open source

AGPL-3.0, at https://github.com/ankithm-113/vigyl.

- Ankith
