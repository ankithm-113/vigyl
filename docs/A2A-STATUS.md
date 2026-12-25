# A2A, AGENTS.md and Agent Skills: what the specs say (checked 2026-12-25)

Part 3 of the roadmap (features 129-134) was written from background knowledge, not from the specs. Before building, each spec was read. Vigyl implements only what these pages define. Where the roadmap and the spec differ, the spec wins, and the difference is noted here.

## Agent2Agent (A2A) protocol

- Spec: https://a2a-protocol.org/latest/specification/
- Repository and releases: https://github.com/a2aproject/A2A/releases. The latest is **v1.0.1** (2026-05-26). v1.0.0 came out 2026-03-12 and v0.3.0 on 2025-07-30.
- Normative proto: https://github.com/a2aproject/A2A/blob/main/specification/a2a.proto

What Vigyl relies on:

| Topic | The spec | Vigyl |
|---|---|---|
| Card location | `/.well-known/agent-card.json` (well-known URI registration, section 14.3) | served there, only when `a2a.enabled` and `a2a.public_url` are set |
| Card required fields | `name`, `description`, `supportedInterfaces`, `version`, `capabilities`, `defaultInputModes`, `defaultOutputModes`, `skills` | all present. No `provider`, `documentationUrl`, `iconUrl` or `signatures` |
| AgentInterface | `url`, `protocolBinding` (`JSONRPC`, `GRPC`, `HTTP+JSON`), `protocolVersion` | one interface: `JSONRPC`, `1.0`, `<public_url>/a2a` |
| AgentSkill required | `id`, `name`, `description`, `tags` (optional: `examples`, `inputModes`, `outputModes`, `securityRequirements`) | four skills: `status`, `run-request`, `runbooks`, `investigate` |
| Auth | `securitySchemes` map of SecurityScheme (oneof `apiKeySecurityScheme`, `httpAuthSecurityScheme`, `oauth2SecurityScheme`, `openIdConnectSecurityScheme`, `mtlsSecurityScheme`); `securityRequirements: [{schemes: {name: {list: []}}}]` | one `httpAuthSecurityScheme` with `scheme: "Bearer"`, which takes a Vigyl API key |
| Methods (JSON-RPC binding) | PascalCase: `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask`, `GetExtendedAgentCard`, push-config operations | `SendMessage`, `GetTask` and `CancelTask` (which answers not-cancelable). The others return UnsupportedOperation |
| Enum JSON | ProtoJSON strings: `TASK_STATE_WORKING`, `TASK_STATE_INPUT_REQUIRED`, `ROLE_USER`, ... | used as is |
| Task states | SUBMITTED, WORKING, COMPLETED, FAILED, CANCELED, INPUT_REQUIRED, REJECTED, AUTH_REQUIRED | approval waiting is INPUT_REQUIRED; denied is REJECTED; expired is FAILED |
| Message / Part | Message: `messageId`, `role`, `parts` (required), plus `contextId`, `taskId`, `metadata`, `extensions`, `referenceTaskIds`. Part: exactly one of `text`, `raw`, `url`, `data`, plus optional `mediaType`, `filename`, `metadata` | text parts in; text and data parts out |
| SendMessage | `message`, `configuration` (`acceptedOutputModes`, `historyLength`, `returnImmediately`, push config), `metadata`. The response is exactly one of `task` or `message` | as specified |
| Errors | TaskNotFound -32001, TaskNotCancelable -32002, UnsupportedOperation -32004, ContentTypeNotSupported -32005, VersionNotSupported -32009, plus the JSON-RPC codes | as specified |
| Version | `A2A-Version: Major.Minor` header. An empty value means 0.3. An unsupported version gets VersionNotSupported | only `1.0` is accepted, so a client that sends no header is refused |
| Streaming | `SendStreamingMessage` over SSE (`text/event-stream`) | not offered (`capabilities.streaming: false`) |
| Extended card | must require authentication, and is UnsupportedOperation when `extendedAgentCard` is false | false |

Where the roadmap and the spec differ:

- The roadmap says the agent card is a "public description". The spec agrees that the well-known card is public. Vigyl keeps it **off by default** and serves nothing until the operator sets `a2a.enabled` and an https `public_url`.
- The roadmap wants a contract that limits "allowed tools, time limit, cost cap". A2A 1.0 has no field for a cost, for which skill handled a task, or for a delegation contract. Vigyl enforces the contract on its own side. The contract travels as `message.metadata["vigyl.delegation"]`, and a peer may report `metadata["vigyl.costUsd"]` and `metadata["vigyl.skillId"]`. These keys are Vigyl's own namespaced convention inside the spec's free-form `metadata`, not A2A fields. A peer that does not send them is never flagged for cost or skill.
- In A2A, "input required" means the client should send more input. In Vigyl, the only input a task ever waits for is the machine owner's approval. Follow-up messages are therefore refused.

## AGENTS.md

- Site: https://agents.md/ (stewarded by the Agentic AI Foundation under the Linux Foundation).
- It is plain Markdown with **no required fields or schema**, at the repo root, and nested files are allowed. The nearest file wins, and the user's explicit prompt overrides all of them. Typical sections: overview, build and test commands, code style, testing, security.
- Vigyl reads the root `AGENTS.md`, and `CLAUDE.md` and `.cursorrules` only if present. It does not walk nested files (self-heal and CI heal work at the repo root).

## Agent Skills (SKILL.md)

- Spec: https://agentskills.io/specification
- Format: a folder holding `SKILL.md`, which is YAML front matter followed by Markdown. Optional `scripts/`, `references/` and `assets/` folders.
- Front matter: `name` (required: 1-64 characters, a-z, 0-9 and hyphens, no leading, trailing or double hyphen, must match the folder name) and `description` (required: 1-1024 characters, what the skill does and when to use it). Optional: `license`, `compatibility` (at most 500 characters), `metadata` (string-to-string map) and `allowed-tools` (experimental).
- The spec has **no `reviewed` field**. Vigyl keeps its "reviewed" flag in the draft *runbook* it writes (`reviewed: false`), not in SKILL.md, so a skill that claims to be reviewed changes nothing.
