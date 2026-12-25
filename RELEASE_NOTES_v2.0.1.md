# Vigyl v2.0.1 - follow-ups to 2.0

Small release: the gaps left open in v2.0.0, closed. The rule is unchanged: a
person approves every change, and destructive actions only from the app.

## Fixed and finished

- **Schedules and workflows have their own identities** (`agent:schedules`,
  `agent:workflows`) in policy decisions, approvals and the audit log. Each is
  also checked against its path's default passport, so a new identity can never
  widen access. ([identity](docs/AGENT-IDENTITY.md))
- **The inbox is complete:** pending CI heals are listed, and a policy suggestion
  that would loosen anything ranks as destructive, so no chat can approve it.
  ([inbox](docs/INBOX.md))
- **Images through the relay:** up to 128 KB, with a clear refusal above that.
  The relay no longer closes a whole room when one phone sends an oversized frame.
  ([images](docs/IMAGES.md), [relay](docs/RELAY.md))
- **Local models cost nothing** in `/llm`, `vigyl observe llm`, task limits and
  savings. ([local models](docs/LOCAL-MODELS.md))
- **Provider cost APIs** (OpenAI Costs, Anthropic cost report): optional
  read-only pollers that feed the LLM app spend alerts. Admin keys come from
  `.env` only. ([LLM apps](docs/LLM-APP-MONITORING.md))
- **Drift restores take a checkpoint first** and still need the app.
- **Test runs report every test or fail.** Dropped test counts came from test
  processes exiting before their output was flushed; that is fixed, and a check
  fails any run where a test file reported only part of its results. A flaky TLS
  test fixture is fixed too.

## In the app (needs the APK)

Step-up codes after the fingerprint, purchase cards (never approved from a
notification), autonomy levels on the server screen, the inbox count on the
widget, and photo attach for screenshot diagnosis.

## Install or upgrade

```bash
npm install -g @vigylx/cli @vigylx/mcp-servers
vigyl stop
vigyl start
```

- Ankith
