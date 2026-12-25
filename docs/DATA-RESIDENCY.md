# Data residency

`governance.residency` chooses the regions where a request may be processed. It is
**enforced, not warned**: a model call or a tool call whose endpoint is in a region that is
not allowed, or whose region Vigyl does not know, is refused **before anything is sent**, and
the refusal is written to the audit log as `governance_decision` (outcome `denied`).

Off by default. Configuration: [CONFIGURATION.md](CONFIGURATION.md#governance-reasoning-trail-data-residency-approved-models-part-3).

## How a region is decided

Vigyl never guesses a region from a host name.

| Call | Region comes from |
|---|---|
| a model call | the provider's endpoint host, looked up in `governance.residency.endpoints` (exact host, else the longest `*.host` match) |
| a model on this machine (127.0.0.1, localhost, [::1]) | always `local`; allowed while `allow_local` is true |
| an MCP tool server or plugin | `governance.residency.tool_regions[<name>]`, else the `region` its `mcp_servers` entry declares, else (a remote server) its URL host in `endpoints` |

A host that is in none of these has an **unknown region, and an unknown region is refused**
while residency is on. A local (stdio) MCP server that declares no region is refused too:
it may itself send data anywhere, so you say where.

The endpoint checked is the one the provider sends to: OpenAI and Anthropic clients are built
with their base URL pinned (`https://api.openai.com/v1`, `https://api.anthropic.com`, or the
`base_url` you configure), so an `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` in the environment
cannot move a request somewhere the check did not see.

## Known provider endpoints

Starting points for `endpoints`. **Check each against your own contract with the provider**:
where a provider processes data depends on your account, project and agreement, not only on the
host name. Vigyl does not fill these in for you.

| Provider | Endpoint host | What the provider documents |
|---|---|---|
| OpenAI | `api.openai.com` | the default endpoint; no regional commitment by itself |
| OpenAI | `eu.api.openai.com` | Europe (EEA and Switzerland) for projects created with Europe residency; needs eligibility ([OpenAI data residency guide](https://developers.openai.com/api/docs/guides/data-residency)) |
| Anthropic | `api.anthropic.com` | the default endpoint; not checked here |
| Google Gemini API | `generativelanguage.googleapis.com` | the default endpoint; not checked here |
| Ollama, LM Studio, a local server | `127.0.0.1`, `localhost` | `local`, this machine |
| OpenAI-compatible server, ops model | the host in its `base_url` | whatever you run it on |

Set the base URL to a regional endpoint with the provider's own block (`openai_compatible.base_url`,
`gemini.base_url`) or point an `openai_compatible` entry at the regional host.

## Example: EU only, with a local model allowed

```json
{
  "governance": {
    "residency": {
      "enabled": true,
      "allowed_regions": ["eu"],
      "endpoints": { "eu.api.openai.com": "eu" },
      "tool_regions": { "kubernetes": "eu", "github": "us" }
    }
  }
}
```

Here a call to `api.openai.com` is refused (unknown region), a call through an
`openai_compatible` block whose `base_url` is `https://eu.api.openai.com/v1` goes out, Ollama on
127.0.0.1 goes out, the `kubernetes` tool server works, and every `github` tool call is refused.

## What a refusal looks like

The caller gets an error that says which rule refused and that nothing was sent, for example:
`Data residency (governance.residency) refused a call to openai:gpt-4o-mini to parse the command:
the region of api.openai.com is unknown (governance.residency.endpoints). Nothing was sent.`

The audit entry: `type governance_decision`, `target openai:gpt-4o-mini` (or the tool name),
`detail.kind` (`model` or `tool`), `detail.rule` (`residency`), `detail.reason`, `detail.host`,
`detail.region` when known. A refusal is not a reason to fall back to another model: the router
does not retry it.

`vigyl doctor` checks residency before it contacts a model endpoint, and reports a refused one as
a failed check.

## Where it is enforced

- `governedProvider()` (`packages/daemon/src/governance.ts`), which `createProvider` in `llm.ts`
  wraps around every provider it builds: every agent, fallback chains, A/B, cost routing's cheap
  model, the budget's local fallback, the ops model, knowledge, panels and image diagnosis.
- `McpHub.checkResidency()` (`mcp-guy.ts`), called from `callTool` before the call is made, for
  every MCP server and plugin.
- A test builds a daemon with every model feature on and checks that every provider it built went
  through `governedProvider`, and scans the source for any provider built another way.

## Limits

- Residency is about where Vigyl sends a request. It cannot see what a provider or a tool server
  does after that, or where a remote MCP server forwards data.
- Shell commands run on this machine and are not covered; what a command sends is up to the command.
- Not legal advice: see [AI-GOVERNANCE-STATUS.md](AI-GOVERNANCE-STATUS.md).
