# Which roles may use which MCP server (`mcp_access`)

`mcp_access` lets an admin decide which MCP servers each kind of requester may
use. It is checked twice: when a request is routed to a tool, before any
approval is filed, and again in the hub when the call runs. A refused call
never reaches the server.

```json
{
  "mcp_access": {
    "enabled": true,
    "default": "allow",
    "servers": {
      "prod-db": { "roles": ["owner", "admin"] },
      "grafana": { "roles": ["owner", "admin", "member", "viewer"] }
    }
  }
}
```

- A server named in `servers` is open only to the roles listed for it.
- A server not named follows `default`: `allow`, or `deny` to close every
  server you have not listed.
- Roles are `owner`, `admin`, `member`, `viewer`, `api` (a REST or gateway
  key) and `system` (a webhook). The role is the requester's as the policy
  engine resolves it: `roles` in the policy file first, then team roles from
  `vigyl team`, then owner for the machine owner's own chats and dashboard.

## Why roles and not identity-provider groups

The roadmap asked for groups from the identity provider. Vigyl's SAML sign-in
returns a verified email and no group attributes, so there are no groups to
match on yet. Give people roles with `vigyl team` or the policy file's
`roles` instead. If SAML groups are added later, they can become another key
here.

## Incremental consent

For remote servers that sign in with OAuth, scopes are asked for only when a
tool first needs them: the server's 403 names the scopes, and the next
`vigyl mcp login` asks for them on top of what was already granted
(docs/REMOTE-MCP.md). The scopes are always shown before you approve them in
the browser.

## What it does not do

- The daemon's own background work (playbooks, deploy watch, workflows) runs
  as the daemon, not as a person, and is not checked against `mcp_access`.
  Approvals for that work still go to a person.
- It does not replace the tool gate. A role allowed to use a server still
  needs approval for that server's acting tools.
