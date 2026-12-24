# Preview environments

`/previews` lists your per-PR preview environments from your phone or a chat,
flags the forgotten ones, and tears one down when you approve it in the Vigyl
app.

Three sources, each through its existing MCP server:

| Source | Read tool | Teardown tool (destructive) |
|---|---|---|
| Vercel preview deployments | `vercel_list_previews` | `vercel_delete_deployment` (refuses a production deployment) |
| GitHub environments named `pr-*` or `preview-*` | `github_list_environments` | `github_delete_environment` (refuses any other name; needs `GITHUB_ALLOW_WRITES`) |
| GitLab environments named `pr-*` or `preview-*` | `gitlab_list_environments` | `gitlab_stop_environment` (runs the environment's `on_stop` job; refuses any other name) |

Closed pull requests come from `list_prs` (GitHub) and `gitlab_list_mrs`
(GitLab), so a preview whose pull request is closed counts as forgotten.

## Set it up

Connect the servers you use (see [integrations](integrations)), then name what
to look at:

```json
{
  "dev_workflow": {
    "previews": {
      "vercel_projects": ["prj_shop"],
      "github_repos": ["acme/shop"],
      "gitlab_projects": ["acme/web"],
      "forgotten_days": 7,
      "daily_check": true
    }
  }
}
```

## Use it

| Send | What happens |
|---|---|
| `/previews` | Every preview, then the forgotten ones (pull request closed, or older than `forgotten_days`). Reads only. |
| `/previews teardown vercel <project> <deploymentId>` | An approval to delete that deployment. |
| `/previews teardown github <owner/repo> <pr-name>` | An approval to delete that environment. |
| `/previews teardown gitlab <group/project> <environmentId>` | An approval to stop that environment. |

A teardown is destructive: Telegram, Slack, Discord and Teams refuse to
approve it ("approve it in the Vigyl app"), and the app's approval carries the
exact tool and arguments. Nothing is deleted before that tap.

## The daily check

Once a day the daemon lists the previews and, when any are forgotten, sends
one alert listing them. A cost is shown only when a provider reports one;
Vercel, GitHub and GitLab do not report a per-preview cost today, so the alert
says that instead of guessing.
