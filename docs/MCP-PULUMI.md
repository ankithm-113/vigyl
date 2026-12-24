# Pulumi MCP server

`vigyl-mcp-pulumi` runs your own `pulumi` (with `execFile`, never a shell) in a
Pulumi project directory inside `VIGYL_WORKSPACE`.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `pulumi_stacks` | read | Stacks of the project, current one marked |
| `pulumi_outputs` | read | Stack outputs; secrets stay `[secret]` (never `--show-secrets`), and keys named like secrets are redacted |
| `pulumi_preview` | read | `pulumi preview --json`; returns `preview_id` and a summary |
| `pulumi_up` | destructive | `pulumi up --yes`, only for a preview you approved |

### How an update is approved

1. `pulumi_preview` returns `preview_id` and `summary`, for example
   `Preview of dev: create 1, delete 1, same 1. Deletes or replaces: olddb.`
2. `pulumi_up` takes only `preview_id` and `preview_summary`, quoted exactly;
   the summary is what the approval request shows you.
3. Pulumi has no stable saved plan yet, so just before `up` the server runs the
   preview again. If the summary differs (the program or the cloud changed),
   nothing runs. A preview is used once and lasts 30 minutes.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "pulumi",
      "command": "vigyl-mcp-pulumi",
      "env": {
        "PULUMI_ACCESS_TOKEN": "${PULUMI_ACCESS_TOKEN}",
        "PULUMI_CONFIG_PASSPHRASE": "${PULUMI_CONFIG_PASSPHRASE}"
      }
    }
  ]
}
```

## Least privilege

- Use a Pulumi Cloud **team or organization access token** limited to the
  stacks Vigyl should see, not a personal token.
- Previews need the cloud credentials your program uses. As with Terraform,
  prefer read-only credentials and enable write credentials only when you mean
  to run `pulumi_up`.
- Vigyl's own keys are removed from the environment pulumi runs with.
- A preview stops after 30 seconds and the daemon waits 35 seconds for any tool;
  a long `up` keeps running after the daemon reports a timeout. Check with
  `pulumi_stacks`.
