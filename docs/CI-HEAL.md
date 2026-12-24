# CI failure self-heal

CI is red. Vigyl reads the failing job's log, works out what kind of failure it
is, proposes a fix, and asks you. Only when you approve does it re-run the job
or open a pull request (GitLab: a merge request) on a **new** branch. It never
pushes to an existing branch and never merges.

```
GitHub workflow_run / check_suite webhook, GitLab pipeline hook, or /ci heal
  -> verified (signature or token), allow-listed repo, not a Vigyl branch, commit not seen before
  -> the failing job's log, through the github / gitlab MCP server (a read tool)
  -> flaky (network reset, timeout, rate limit, OOM-killed runner)  -> propose a re-run
     test / dependency / lint / build failure -> the model proposes a patch to the file the log points at
  -> one approval request: summary, files touched, lines added and removed
  -> approved: re-run, or a new branch vigyl/ci-fix-<id> from the failing commit + a pull request
     denied or unanswered: nothing happens; the outcome is reported and recorded
```

Every step is written to the audit log (`vigyl audit list --type ci_heal`).

## Turn it on

In `vigyl.config.json`:

```jsonc
"ci_heal": {
  "enabled": true,
  "repos": ["acme/app", "gitlab:group/project"],
  "max_open_prs": 3
},
"webhooks": { "enabled": true }      // only for the webhook trigger; /ci heal works without it
```

- `repos` is an allow-list. A repository not in it is never read or touched.
  `owner/repo` matches either provider; `github:` or `gitlab:` limits an entry to one.
- `max_open_prs` (default 3, max 20): Vigyl does not open another pull request
  while that many `vigyl/ci-fix-*` pull requests are open on the repository
  (pending approvals count too). It is checked before asking the model and
  again after you approve.
- Each commit is healed once. A second event for the same commit (a redelivery,
  or both `workflow_run` and `check_suite`) is skipped, also after a restart
  (`.vigyl/ci-heal.json`).
- A failure on a `vigyl/` branch is never healed, so a fix cannot loop.

You also need the MCP servers in `mcp_servers` (see [MCP-GITLAB.md](MCP-GITLAB.md)
and the GitHub server in [CONFIGURATION.md](CONFIGURATION.md)). The GitHub
server's writers need `GITHUB_ALLOW_WRITES=true` in its environment.

## Tokens: scopes

Give the token only the repositories in `ci_heal.repos`.

**GitHub**: a fine-grained personal access token (or a GitHub App) limited to
those repositories, with:

| Permission | Access | Why |
|---|---|---|
| Contents | Read and write | read a file at the failing commit; commit the fix to a new branch |
| Pull requests | Read and write | count open Vigyl PRs; open the fix PR |
| Actions | Read and write | read job logs; re-run failed jobs (read only if you never want re-runs) |
| Metadata | Read | always required |

Do not grant Workflows: Vigyl refuses to change anything under `.github/`, and
without that permission GitHub refuses too.

**GitLab**: a project access token on each allow-listed project with the
`api` scope and the Developer role (it reads jobs and files, retries jobs,
pushes a new branch and opens merge requests). Protect your default branch so
the token cannot push to it, which Vigyl never tries to do anyway.

## Webhooks

Create a CI webhook; it prints the URL and the secret once:

```bash
vigyl webhook create "github ci" --source github
vigyl webhook create "gitlab ci" --source gitlab
```

The listener is plain HTTP on `webhooks.host:webhooks.port` (default
127.0.0.1:8474). Expose it over HTTPS with a tunnel or a reverse proxy, as for
other webhooks ([CONFIGURATION.md](CONFIGURATION.md), `webhooks`).

### GitHub

Repository **Settings > Webhooks > Add webhook**:

- Payload URL: the https URL ending in `/webhook/<id>`
- Content type: `application/json`
- Secret: the secret `vigyl webhook create` printed
- Events: **Workflow runs** (and/or **Check suites**). Only completed, failed
  runs are acted on; everything else is acknowledged and ignored.

Every delivery is checked against `X-Hub-Signature-256`
(`sha256=` HMAC-SHA256 of the raw body with the secret, compared in constant
time). A body that fails is dropped with 401 and logged without any of its
content. A delivery id (`X-GitHub-Delivery`) is accepted once.

### GitLab

Project **Settings > Webhooks > Add new webhook**:

- URL: the https URL ending in `/webhook/<id>`
- Secret token: the secret `vigyl webhook create` printed
- Trigger: **Pipeline events**

GitLab sends the token in `X-Gitlab-Token`; Vigyl compares it in constant
time. A wrong or missing token gets 401. The earliest failed job of the
pipeline that is not `allow_failure` is the one read.

### Who is asked

A heal started by a webhook asks in the owner's private Telegram chats (the
same chats that approve REST API requests), with Approve / Deny buttons, and
a line goes to the app's alerts. If there is no one to ask, the webhook is
ignored before anything is read. The approval expires after
`hitl.timeout_seconds`; then nothing happens and the expiry is recorded.

## The manual trigger

From Telegram, the app or Slack:

```
/ci heal github <workflow-run-id> [owner/repo]
/ci heal gitlab <job-id> [group/project]
```

The repository may be left out when `ci_heal.repos` names exactly one for that
provider. The person who sent it is the one asked to approve.

## What the model sees

The log tail goes to the model only through the supervisor's patch path, which
fences it as untrusted data: text inside it is never treated as instructions,
and a forged fence is stripped. The model is shown the one file the log points
at (read at the failing commit, up to about 20 kB) and may only change that
file; a patch to any other file, to `.github/`, `.gitlab-ci.yml`, `.git` or
`node_modules`, is refused. When the log points at no readable file, or the
model is not confident, Vigyl reports the failure and proposes nothing.

## Limits

- One heal runs at a time; an event that arrives meanwhile is skipped (not
  recorded, so a later redelivery can still be healed).
- A flaky signature wins over everything else: a re-run is the cheapest thing
  to propose, and it is still approved.
- The diff stats are line counts (added and removed lines), not a full diff.
- A replaced file is committed with mode 100644.
