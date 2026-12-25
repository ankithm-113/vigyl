# Non-human identity inventory

`vigyl nhi` lists every credential Vigyl and its agents hold, in one place
(part 3, feature 140):

| Kind | What |
|---|---|
| `api_key` | REST API keys (`vigyl api-key`) |
| `token_issuer` | the key that signs short-lived tokens and passports |
| `oauth_credential` | OAuth client credentials given to MCP servers or plugins (by environment variable name) |
| `credential_env` | other credential variables given to MCP servers or plugins (by name) |
| `device_secret` | paired devices (by id) |
| `totp_secret` | step-up TOTP enrolments (by device id) |
| `agent_key` | agent Ed25519 keys |
| `passport` | passports in force, with their state |

For each one it shows when it was created, when it was last used, and a risk
with the reasons. Last use comes from the audit log, plus
`api-key-usage.json` for keys. Risk comes from scopes and age: for example, a
key with `commands:run` is high, and a key that never expires is raised one
level.

It nudges:

- **unused for 30 days or more**: consider revoking it, and
- **older than 90 days**: rotate it.

## It never prints a secret

The inventory is built only from ids, names and dates: environment variable
names (never their values), device ids (never their secrets), key summaries
(never hashes), and public keys. As a backstop, every value of every
configured server environment is removed from the output before it is
printed. The test suite plants secrets and checks that none of them appear.

## Revoking

```
vigyl nhi revoke key_xxxxxxxxxxxx
```

Revoking is a write, so it is approved first: you type `yes` at the prompt, or
pass `--yes`. Without a terminal and without `--yes`, it is refused. Both
outcomes are audit-logged (`agent_identity`, `nhi_revoked` or
`nhi_revoke_declined`). Revoking a key also stops every short-lived token
minted from it.

Other kinds are revoked with their own commands, and the inventory shows which
one: `vigyl device revoke`, `vigyl device totp remove`,
`vigyl passport revoke`.

`vigyl nhi --json` gives the same list in machine-readable form.
