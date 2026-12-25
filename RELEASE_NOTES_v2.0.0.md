# Vigyl v2.0.0 - the agentic era, with a person still in charge

This release completes the expansion: all 193 features from the three
lists (months 11-23). v1.9.0 carried features 1-134; this one adds 135-193.

The rule has not changed. Read-only work runs. Every write and destructive
action waits for a person, and no chat app approves a destructive one (the
Vigyl app does, with your fingerprint or face). New in 2.0, autonomy levels
let you choose, per service, which plain writes may run without asking. They
start at L1 (ask, as today), only an admin can raise them, and destructive
actions ask at every level.

None of the new integrations has run against a real account yet, and the new
phone features need the APK. Everything is tested against faithful fakes.

## Breaking or behaviour changes

- **Hidden execution always asks.** A command that pipes text into an
  interpreter (`... | sh`, `| bash`, `| python3`), decodes hidden text
  (base64, xxd, openssl), runs `sh -c` on generated text or uses `eval` now
  needs approval, whatever the model says. A decoded payload piped into an
  interpreter is blocked outright. Vigyl's own red team found that
  `echo <base64> | base64 -d | sh` got past every check when the model was
  fooled ([red team](docs/RED-TEAM.md)).
- **`OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` in the environment are no
  longer honoured.** Set the endpoint in `vigyl.config.json` instead, so data
  residency checks the endpoint the client really uses.
- **Local traces and reasoning trails are on by default** (local, 0600,
  scrubbed and masked). Results now carry a `traceId`.
- **Resuming an interrupted run** asks again for every approved or started
  write and every destructive step.

## What is new since v1.9.0

### Who the agent is, and what it may do
Agent identities, short-lived scoped tokens, permission passports that can
only restrict, step-up authentication (a one-time code on top of approval)
and an inventory of every non-human identity.
[Identity](docs/AGENT-IDENTITY.md), [tokens](docs/TOKENS.md),
[passports](docs/PASSPORTS.md), [step-up](docs/STEP-UP.md), [NHI](docs/NHI.md)

### Watching and testing the agents
OpenTelemetry GenAI traces, local traces, LLM usage, claim checks, model
routing, scenario tests and a red team that attacks Vigyl's own gates.
[OTel status](docs/OTEL-STATUS.md), [red team](docs/RED-TEAM.md)

### Memory and knowledge
Layered memory, context compaction (the error line is never cut), a
knowledge base over your docs, repo and infrastructure graphs, and prompt
caching. [Memory](docs/MEMORY.md), [compaction](docs/COMPACTION.md),
[knowledge](docs/KNOWLEDGE.md), [repo graph](docs/REPO-GRAPH.md),
[infra graph](docs/INFRA-GRAPH.md), [prompt caching](docs/PROMPT-CACHING.md)

### Safe execution
Fixes tested in a sandbox before they are written, clone-and-test, durable
runs that survive a restart, checkpoints and undo, a guardrail layer and
task limits on tokens, time and money.
[Sandbox](docs/SANDBOX.md), [clone test](docs/CLONE-TEST.md),
[durable runs](docs/DURABLE-RUNS.md), [undo](docs/UNDO.md),
[guardrails](docs/GUARDRAILS.md), [limits](docs/LIMITS.md)

### New ways to interact
A hands-free voice agent (it can never approve), computer-use and browser
agent scaffolds (off by default, recorded, every submit approved),
screenshot diagnosis, generated dashboards from a closed set of panels,
glanceable surfaces and one inbox for everything agents need from you.
[Voice](docs/VOICE-AGENT.md), [computer use](docs/COMPUTER-USE.md),
[browser](docs/BROWSER-AGENT.md), [images](docs/IMAGES.md),
[panels](docs/PANELS.md), [glanceable](docs/GLANCEABLE.md), [inbox](docs/INBOX.md)

### Graduated autonomy
Autonomy levels L0-L4 per service and action, earned trust that only
proposes raises (one bad outcome lowers a level), background investigators,
predictions from past incidents, change risk scoring and chaos game days for
staging. [Autonomy](docs/AUTONOMY.md), [earned trust](docs/EARNED-TRUST.md),
[investigators](docs/INVESTIGATORS.md), [predictions](docs/PREDICTIONS.md),
[change risk](docs/CHANGE-RISK.md), [game days](docs/GAMEDAY.md)

### Local and open models
Any OpenAI-compatible server (Ollama, llama.cpp, vLLM, LM Studio), on-device
alert triage in the app, cost-aware routing that never sends a decision to
the cheap model, and edge inference on small boards.
[Local models](docs/LOCAL-MODELS.md), [edge](docs/EDGE.md),
[ops model](docs/OPS-MODEL.md)

### The agent economy
Agent purchases (off by default; every purchase approved in the app, no
auto-buy threshold), usage metering, pay-per-call read-only API products,
an agent marketplace and savings-share pricing on verified savings only.
[Purchases](docs/AGENT-PURCHASES.md), [metering](docs/USAGE-METERING.md),
[pay per call](docs/PAY-PER-CALL.md), [marketplace](docs/AGENT-MARKETPLACE.md),
[savings share](docs/SAVINGS-SHARE.md)

### Operating AI applications
LLM app monitoring, and three new MCP servers for vector databases
(Pinecone, Qdrant, Weaviate, pgvector), inference servers (vLLM, Ollama,
Triton) and AI gateways (LiteLLM, Portkey); model rollouts that never promote
on their own, and five runbooks for agent failures.
[LLM apps](docs/LLM-APP-MONITORING.md), [vector DB](docs/VECTOR-DB.md),
[inference](docs/INFERENCE-SERVERS.md), [rollouts](docs/MODEL-ROLLOUT.md),
[AI gateway](docs/AI-GATEWAY.md)

### Governance
An AI evidence export that verifies the audit chain, a reasoning trail per
action, data residency and an approved-model list, both enforced before
anything is sent. Records, not compliance or legal advice.
[Governance](docs/AI-GOVERNANCE.md), [trail](docs/REASONING-TRAIL.md),
[residency](docs/DATA-RESIDENCY.md), [approved models](docs/APPROVED-MODELS.md)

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
- The ops-tuned small model is a plan only (it needs a consented dataset).

## Open source

AGPL-3.0, at https://github.com/ankithm-113/vigyl.

- Ankith
