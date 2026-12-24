# Secret vaults

An MCP server's credentials can come from a secret manager instead of `.env`.
Write the `env` value as a vault reference, and the daemon reads the secret
when it starts that server, straight into the server's environment. The value
is never written anywhere.

```json
{
  "mcp_servers": [
    {
      "name": "github",
      "command": "vigyl-mcp-github",
      "env": { "GITHUB_TOKEN": "${vault:op:op://Ops/GitHub bot/token}" }
    },
    {
      "name": "datadog",
      "command": "vigyl-mcp-datadog",
      "env": {
        "DD_API_KEY": "${vault:vault:secret/datadog#api_key}",
        "DD_APP_KEY": "${vault:aws-sm:prod/datadog#app_key}"
      }
    },
    {
      "name": "sentry",
      "command": "vigyl-mcp-sentry",
      "env": { "SENTRY_TOKEN": "${vault:doppler:SENTRY_TOKEN}" }
    }
  ]
}
```

## Providers

| Provider | Reference | How it is read | Needs |
|---|---|---|---|
| `op` (1Password) | `op://<vault>/<item>/[<section>/]<field>` | `op read --no-newline <ref>` | the `op` CLI on PATH, signed in (`OP_SERVICE_ACCOUNT_TOKEN` for unattended use) |
| `vault` (HashiCorp Vault, KV v2) | `<mount>/<path>#<key>` | `GET $VAULT_ADDR/v1/<mount>/data/<path>`, field `<key>` | `VAULT_ADDR` (https; plain http only for 127.0.0.1), `VAULT_TOKEN`; `VAULT_NAMESPACE` optional |
| `doppler` | `<NAME>` | `doppler secrets get <NAME> --plain` | the `doppler` CLI on PATH, with a project and config set up (`doppler setup`, or `DOPPLER_TOKEN`) |
| `aws-sm` (AWS Secrets Manager) | `<name or ARN>[#<json key>]` | `GetSecretValue`, signed with SigV4; `#key` picks a field of a JSON secret | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (`AWS_SESSION_TOKEN` optional), and `AWS_REGION` unless the reference is an ARN |

The provider's own settings (`VAULT_TOKEN`, `OP_SERVICE_ACCOUNT_TOKEN`, AWS
keys) are read from the daemon's environment or `.env`, never from the
reference.

## The rules

- **A reference is the whole value**, written `${vault:<provider>:<ref>}`.
  References are checked strictly when the config loads. An unknown provider
  or a malformed reference stops startup with a message that names it; a
  reference is never passed through as text.
- **Read only when a server starts.** The daemon resolves a reference where it
  builds the server process's environment, and hands the value to that child
  only. It is not kept in the config, not cached on disk, not written to
  `daemon.log`, `.vigyl/integrations.json` or the audit log, and not sent to
  the model.
- **Redacted for the life of the process.** Every resolved value joins the
  logger's redaction set: a log line, an integration error, an audit entry or
  a tool result that echoes it shows `[REDACTED]`. Values shorter than 4
  characters are not added (they would blank ordinary words).
- **A failure is one server, not the daemon.** If a reference cannot be
  resolved (CLI missing, Vault refusing the token, no such secret), that server
  is left not configured and the log says which server, variable and
  provider, never a value. The other servers start normally.
- CLIs run through `execFile` with an argument list (no shell), a 10 second
  timeout and a 64 KB output cap; their error output is not relayed. HTTP
  calls never follow redirects, time out after 10 seconds and cap the reply.

`vigyl doctor` shows a **Vault refs** line: how many references, which
providers, and for each one whether its CLI is on PATH or its variables are
set. It reads no secret and prints names only.

## Least-privilege access

**AWS Secrets Manager**: allow `secretsmanager:GetSecretValue` on the named
secrets only, not `*`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": [
        "arn:aws:secretsmanager:us-east-1:111122223333:secret:prod/datadog-*"
      ]
    }
  ]
}
```

Add `kms:Decrypt` on the key if the secret uses a customer-managed KMS key.

**HashiCorp Vault**: a policy with `read` on exactly the paths referenced,
for example `path "secret/data/datadog" { capabilities = ["read"] }`, and a
token with a short TTL that you renew.

**1Password**: a service account with read access to one vault holding only
what Vigyl needs.

**Doppler**: a service token scoped to one project and config, read-only.

## Notes

- A built-in server still inherits the daemon's environment, so it also sees
  `VAULT_TOKEN` or the AWS keys if they are set there; a plugin
  (`plugin: true`) gets only the variables its `env` names.
- Changing a secret in the vault takes effect the next time the daemon starts
  the server (restart the daemon).
