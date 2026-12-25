# Remote MCP servers

Vigyl can talk to an MCP server over the network (Streamable HTTP) as well as
to one it starts itself. A team can then share one hosted server instead of
installing it on every machine.

## Add one

In `vigyl.config.json`, give the entry a `url` instead of a `command`:

```json
{
  "mcp_servers": [
    {
      "name": "acme-tools",
      "url": "https://mcp.acme.example/mcp",
      "oauth": { "scopes": ["tools:read"] },
      "trust_tools": ["acme_list_services"]
    }
  ]
}
```

- `url` must be `https://`. Plain `http://` is accepted only for `127.0.0.1`,
  `::1` or `localhost`. A URL with a user name, password or `#fragment` is refused.
- `oauth` is needed only when the server asks you to sign in. Leave `scopes`
  empty to let the server say what it needs. `client_id` is for a client you
  registered with the authorization server in advance; `client_metadata_url`
  is an https URL where you host Vigyl's client metadata document, if you
  host one. Without either, Vigyl registers itself dynamically.
- `redirect_port` (default 8477) is the port on 127.0.0.1 your browser returns to.

`vigyl mcp add <registry id>` writes a remote entry like this for you, disabled
(see [MCP registry](#from-the-registry)).

## Sign in

```
vigyl mcp login acme-tools
```

Vigyl prints a URL. Open it in a browser on the same machine, approve, and
the browser comes back to `http://127.0.0.1:8477/callback`. Then restart the
daemon. `vigyl mcp logout acme-tools` forgets the tokens.

What happens, per the MCP authorization spec (2026-07-28, section
Authorization), with the SDK doing the protocol work:

- protected resource metadata (RFC 9728), then authorization server metadata
  (RFC 8414 or OpenID discovery);
- PKCE with S256; the `resource` parameter (RFC 8707) on both requests;
- `state` and the `iss` parameter (RFC 9207) are checked before the code is
  redeemed. A response from another issuer is refused and nothing in it is shown;
- the access token is refreshed with the refresh token when it expires.

Tokens, the PKCE verifier and the client registration live in
`<workspace>/.vigyl/mcp-oauth/<name>.json`, mode 0600, in a 0700 folder. They
are never logged and never shown, and are removed from any error message.

The daemon never opens a browser. A server that needs sign-in fails to
connect, and the log and `vigyl integrations` say which command to run.

## Asking for more access later

Sign-in asks only for what is configured or what the server names. When a
tool needs more, the server answers 403 `insufficient_scope` naming the
scopes. Vigyl records them, the call fails with "needs more access (...): run
vigyl mcp login acme-tools", and the next sign-in asks for those scopes and
every scope already granted. `--scope "a b"` asks for more up front.

## How its tools are treated

A remote server is somebody else's computer, so its tools are treated like a
plugin's:

- `readOnlyHint` is the server's claim about itself. Every tool needs
  approval unless you list it in `trust_tools`.
- Tools named in `ALWAYS_APPROVE` always need approval, trusted or not.
- Results are fenced as third-party data and capped; vault-resolved secrets
  are stripped and personal data is masked, as for every server.
- `mcp_access` applies (docs/MCP-ACCESS.md).

## Limits

- The SDK speaks MCP up to 2025-11-25. A server that speaks only the stateless
  2026-07-28 revision cannot connect yet, and Vigyl says so (docs/MCP-SPEC-STATUS.md).
- The deprecated HTTP+SSE transport is not used.
- Dynamic registration does not send `application_type`, which 2026-07-28
  asks for: the SDK drops the field. Use `client_id` if your authorization
  server insists.

## From the registry

```
vigyl mcp search weather
vigyl mcp add io.github.acme/weather-mcp
```

`search` shows each entry's version, publisher, verification and what it asks
for (settings and secrets, or the URL it connects to). The official MCP
Registry is in preview. "Namespace verified" means only that the registry
checked who owns the name (a GitHub account or a domain). It does not check
what the code does. Entries from another registry (`--registry`), with no
registry metadata, or marked deprecated show as unverified with a warning.
Deleted entries are refused.

`add` installs an npm package through the plugin installer: the exact
version, `npm install --ignore-scripts`, and the sha512 npm publishes for that
version checked after the install. The entry is written as a plugin, disabled
(`vigyl plugin enable <name>`). A remote entry is written as a disabled `url`
entry with an empty `oauth` block. Either way every tool needs approval until
you trust it.
