# MCP specification status (checked 2026-12-25)

Part 3 of the roadmap (features 121-128) was written from the 2026-07-28 release
candidate. This page records what the final specification and the TypeScript SDK
actually contain today, and therefore what Vigyl built. Where the roadmap and the
specification differ, Vigyl follows the specification.

## Specification versions

| Version | State | Shape |
| --- | --- | --- |
| `2026-07-28` | **Current** | Stateless ("modern"): no `initialize` handshake, version in every request's `_meta` |
| `2025-11-25` | Final | Handshake ("legacy") |
| `2025-06-18`, `2025-03-26`, `2024-11-05` | Final | Handshake ("legacy") |

Sources:

- Versioning: https://modelcontextprotocol.io/specification/versioning
- 2026-07-28 changelog: https://modelcontextprotocol.io/specification/2026-07-28/changelog
- Versioning and backward compatibility: https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning

What 2026-07-28 changed, as the changelog states it:

- `initialize` / `notifications/initialized` are gone. Each request carries
  `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`
  in `_meta`; a mismatch returns `UnsupportedProtocolVersionError` (code `-32022`,
  `data.supported` lists the versions the server speaks).
- `server/discover` exists and servers MUST implement it.
- `Mcp-Session-Id`, the HTTP GET stream and SSE resumability (`Last-Event-ID`) are removed.
  A broken response stream loses the in-flight request; the client re-issues it.
- Tasks moved out of the core into the official extension `io.modelcontextprotocol/tasks`.
- Server-initiated requests (sampling, elicitation, roots) are replaced by multi round-trip
  requests (`resultType: "input_required"`).
- Dynamic Client Registration is deprecated in favour of Client ID Metadata Documents;
  clients MUST validate a present `iss` in the authorization response (RFC 9207).

A dual-era client talks to both kinds of server: on stdio it probes with `server/discover`
and falls back to `initialize` on any error that is not a recognised modern error; a
recognised modern error (such as `-32022`) identifies a modern server.

## The SDK

| Package | Installed here | Latest published | Newest protocol it negotiates |
| --- | --- | --- | --- |
| `@modelcontextprotocol/sdk` (v1 line) | 1.32.1 | 1.32.3 (2026-12-17) | `2025-11-25` (`LATEST_PROTOCOL_VERSION`) |
| `@modelcontextprotocol/client` / `core` (v2 line, split packages) | not installed | 2.6.0 (2026-12-17) | `2025-11-25`; it ships 2026-07-28 schemas such as `server/discover` but its `LATEST_PROTOCOL_VERSION` is still `2025-11-25` |

Neither SDK line speaks the stateless 2026-07-28 protocol as a client yet. Upgrading
1.32.1 to 1.32.3 changes nothing here (same protocol list), and the v2 line would be a
rewrite of the MCP layer for no protocol gain, so **the SDK was not upgraded**.

## What that means for each part 3 item

| # | Roadmap said | Reality | What Vigyl built |
| --- | --- | --- | --- |
| 121 | Migrate to the stateless spec with `server/discover` | Spec: yes. SDK: cannot speak it yet | A compatibility layer: the hub records the version each server negotiated (shown by `vigyl integrations`), accepts every legacy version the SDK supports, and recognises a modern-only server's `-32022` refusal so the operator is told why it cannot connect instead of seeing a bare error. No `server/discover` probe is sent: the SDK has no modern client to continue with, and a legacy server may stay silent on it until the timeout. |
| 122 | Tasks extension, durable task IDs | The redesigned Tasks extension (`tasks/get`, `tasks/update`, `tasks/cancel`, `resultType: "task"`) is defined only for 2026-07-28 requests, which the SDK cannot send. The SDK's `experimental/tasks` is the older 2025-11-25 design that the changelog removed from the core. | Progress notifications only (`notifications/progress`, in every version): a long tool's progress becomes agent_state progress in the app, and calls still running are listed so a phone that reconnects sees them. No task IDs: a call that is cut off is not resumed. |
| 123 | MCP Apps in the app | The MCP Apps extension exists (`io.modelcontextprotocol/ui`; a tool's `_meta.ui.resourceUri` names a `ui://` resource of type `text/html;profile=mcp-app`, rendered in a sandboxed iframe). https://modelcontextprotocol.io/extensions/apps/overview | The dashboard can show a server's UI resource in an iframe with `sandbox=""` (no scripts, no same-origin, no forms, no popups) and a CSP of `default-src 'none'`. Interactive apps therefore show as static pages: the postMessage bridge (`ui/initialize`, tool calls from the app) is deliberately not implemented. The mobile app does not render them yet. |
| 124 | Remote servers with modern OAuth | Streamable HTTP and OAuth 2.1 (PKCE, RFC 9728 resource metadata, RFC 8414 discovery, RFC 8707 resource indicators, refresh, 403 `insufficient_scope` step-up) are in the spec and in SDK 1.32.1. https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization | Built on the SDK's `StreamableHTTPClientTransport` and `auth()`: https only (loopback excepted), tokens in a 0600 file, never logged. Vigyl adds the RFC 9207 `iss` check on the callback and keeps previously granted scopes on a step-up (the spec's scope union). |
| 125 | IdP-managed access and incremental consent | The spec has step-up authorization; enterprise-managed authorization is an extension (https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization). Vigyl's SAML session carries only an email, no groups. | `mcp_access`: allowed team roles per server, enforced in the hub. Incremental consent is the spec's step-up: a remote server's 403 names the scopes a tool needs, and only then are they requested. |
| 126 | Vigyl as an MCP server | Nothing new needed | `vigyl-mcp-self`, over stdio, through the REST API. |
| 127 | Registry and catalog | The official registry exists and is in **preview** (breaking changes or data resets may occur). API `https://registry.modelcontextprotocol.io/v0.1/servers` (`search`, `cursor`, `limit`, `version`), metadata in `_meta["io.modelcontextprotocol.registry/official"]` (`status`: active, deprecated, deleted; `publishedAt`, `isLatest`). The registry checks namespace ownership (GitHub account or DNS) only; it does no security scanning. https://modelcontextprotocol.io/registry/about and https://modelcontextprotocol.io/registry/registry-aggregators | `vigyl mcp search` and `vigyl mcp add`. "Verified" means the namespace check only, and the CLI says so. |
| 128 | Gateway | Streamable HTTP server transport is in the SDK | `mcp_gateway` in the daemon, loopback only, API keys with the `mcp:gateway` scope. |

## Revisit when

- An SDK release lists `2026-07-28` in `SUPPORTED_PROTOCOL_VERSIONS`: add the dual-era stdio
  probe and the Tasks extension.
- The registry leaves preview.
