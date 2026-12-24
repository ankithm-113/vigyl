# Terraform MCP server

`vigyl-mcp-terraform` runs your own `terraform` (with `execFile`, never a
shell) in directories inside `VIGYL_WORKSPACE`.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `terraform_plan` | read | `terraform plan -input=false -no-color -lock=false`, saved to `.vigyl/plans/` in the workspace; returns `plan_id` and a summary |
| `terraform_state_list` | read | Resource addresses in the state |
| `terraform_workspaces` | read | Terraform workspaces, current one marked |
| `terraform_output` | read | Root outputs; sensitive ones (and any without `sensitive: false`) show `[sensitive]` |
| `terraform_apply` | destructive | Applies **only a saved plan** from `terraform_plan`, never a fresh apply |

### How an apply is approved

1. `terraform_plan` saves the plan file and returns `plan_id` and `summary`, for
   example `Plan: 2 to add, 0 to change, 2 to destroy. Destroys or replaces:
   aws_instance.old, aws_db_instance.main.`
2. `terraform_apply` takes only `plan_id` and `plan_summary`, quoted exactly.
   There is no directory argument, so it cannot be asked to plan and apply in
   one go. The summary is what the approval request shows you.
3. The plan file's hash is checked, so a file swapped after planning is refused,
   and terraform itself refuses a plan whose state moved on. Each plan is
   applied at most once, within an hour, and the file is deleted afterwards.

`-lock=false` is on the plan only (reads should not block a colleague's run);
the apply takes the state lock as usual.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "terraform",
      "command": "vigyl-mcp-terraform",
      "env": {
        "AWS_PROFILE": "${AWS_PROFILE}",
        "TF_TOKEN_app_terraform_io": "${TF_TOKEN_app_terraform_io}"
      }
    }
  ]
}
```

Use whatever provider credentials your configuration needs, always as
`${NAME}` references.

## Least privilege

- Plan with **read-only cloud credentials** (for AWS, a role with
  `ReadOnlyAccess` plus state-bucket read). Keep apply credentials separate if
  you can: for example a second server entry, named differently, whose role can
  write, that you only enable when you mean to apply.
- The state can hold secrets in plain text. `terraform_output` masks sensitive
  outputs, but anyone with shell access to the workspace can read the state.
- Vigyl's own keys are removed from the environment terraform runs with;
  `TF_IN_AUTOMATION=1` and `TF_INPUT=0` are set.
- Plans stop after 30 seconds (the daemon waits 35 seconds for any tool). A
  large configuration may need its plan run by hand.
