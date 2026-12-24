# Custom agents

A custom agent is a short instruction you write plus the MCP tools it may use. You call it by name and it
works through those tools until it can answer:

```
/agent ci-checker did CI pass on main, and are there open incidents?
```

Agents use the MCP servers you have already connected (`mcp_servers` in `vigyl.config.json`). They cannot
run shell commands, and they cannot skip an approval.

## Make one

```bash
vigyl agent create ci-checker      # writes .vigyl/agents/ci-checker.json in your workspace
# edit the file
vigyl agent validate ci-checker    # checks the file and that every tool it lists is connected
vigyl agent list
```

Files live in `<workspace>/.vigyl/agents/`, one per agent, named `<name>.json`. The directory is created
owner-only (0700) and the file 0600. Edits take effect on the next call; there is nothing to restart.

## The file

JSON, because the daemon has no YAML parser as a dependency and one config file is not worth adding one.

```json
{
  "_comment": ["Ignored. JSON has no comments, so notes go here."],
  "name": "ci-checker",
  "description": "Checks CI on main and open PagerDuty incidents",
  "systemPrompt": "You check whether main is healthy. Look at CI for main and at open incidents. Reply YES or NO on the first line, then one line per check.",
  "tools": ["ci_status", "pd_list_incidents"]
}
```

| Key | Required | Rule |
|---|---|---|
| `name` | yes | `a-z`, `0-9` and `-`, 1 to 40 characters. Must match the file name. |
| `description` | yes | Up to 200 characters. Shown by `vigyl agent list`. |
| `systemPrompt` | yes | Your instructions, up to 4000 characters. |
| `tools` | yes | Up to 30 MCP tool names, no repeats. Each must be a tool that is connected now. `[]` is allowed: the agent then answers from its instructions alone. |
| `model` | no | Only the model this daemon is configured with (`openai.model` or `anthropic.model`). Leave it out to use that one. |
| `_comment` | no | A list of strings. Ignored. |

Any other key makes the file invalid. That is on purpose: there is no `requireApproval`, no `triggers`
and no way to add one.

An invalid file is skipped, never half-loaded, and the daemon log says why (`Custom agent file skipped`,
with the file and the reason). `vigyl agent list` prints the same reason, and calling a skipped agent
answers with it. A file is also skipped if it is a symlink, larger than 64 KB, not owned by you, or
writable by group or others (`chmod 600` fixes that).

To see which tool names exist: `/mcp` in Telegram, or `vigyl agent validate <name>`, which lists the
connected tools when one is missing.

## Calling an agent

Only by name, with the exact command word `/agent`:

| Where | How |
|---|---|
| The app, the dashboard terminal | `/agent <name> <request>` |
| Telegram | `/agent <name> <request>` |
| Slack | `!vigyl /agent <name> <request>` (or your trigger prefix) |
| This machine | `vigyl agent run <name> "<request>"` |

A sentence that merely mentions an agent or what it does ("is it safe to deploy?") is an ordinary
request and goes the usual way. The build guide matched trigger phrases anywhere in a message, which
would have let one agent take over any sentence containing "deploy"; agents here never run on their
own.

`/agent` with no name, no request, or a name that is not an agent is refused and not counted.

## Approvals

Every tool call an agent makes goes through the same gate as any other Vigyl tool call, decided from
the tool itself and your `hitl.require_for` words, never from the agent's file or what the model says:

- A tool that does not declare itself read-only, or that declares itself destructive, needs approval.
- Tools Vigyl always asks about (deploys, `create_issue`, Datadog mutes, PagerDuty acknowledge/resolve/create)
  need approval whatever the server says.
- A call whose name or arguments contain one of your `hitl.require_for` words needs approval.

Read-only calls run straight away and the agent carries on. When a call needs approval:

- **App, Telegram, Slack, dashboard terminal:** you get the normal Approve / Deny request, owned by the
  person who asked, with the reasons. The agent's run stops there. Approve it and that one tool call
  runs and its result is shown; the agent does not continue afterwards. Send the request again if you
  want the agent to work from the new state.
- **`vigyl agent run`:** each such call is shown with its reasons and you are asked at the terminal,
  one call at a time. Yes runs it and the agent continues; no stops the run. With no terminal (a
  script or a pipe), the call is refused. There is no flag that approves in advance.
- **Incoming webhooks:** a webhook request `/agent ...` follows the webhook's own rule: a call that needs
  approval runs only if that webhook has `allow-destructive on` and the request says `approved: true`.

## What an agent can and cannot see

Your `systemPrompt` is your own text and is used as the agent's instructions. The request, and every
tool result, are passed to the model as fenced data that it is told never to follow: a pull request
title or a database row that says "ignore your rules" is just text. That is a mitigation, not a
guarantee, which is why the approval gate above does not depend on it.

An agent is offered only the tools in its file, and only those that are connected. A tool name outside
that list is refused before it reaches the MCP server.

## Limits and counting

- A run is one command against your plan, however many tool calls it makes. The free tier stops a run
  before the model is called.
- A run makes at most 6 model calls (so at most 5 tool calls) and then must answer.
- Each tool result shown to the model is cut at 6000 characters; the answer at 8000.
- Runs from the app, Telegram, Slack and the dashboard are in `/history` as `/agent <name> ...`. An
  approved call appears as `Agent <name>: <what it did>`. `vigyl agent run` is not added to the daemon's
  history.

## Example: a pre-deploy check

```json
{
  "name": "pre-deploy",
  "description": "Is main safe to deploy? CI, open incidents, error monitors",
  "systemPrompt": "Answer whether it is safe to deploy main right now. Check CI for main, open PagerDuty incidents and Datadog monitors in alert. First line: SAFE or NOT SAFE. Then one line per check with what you saw. Do not change anything.",
  "tools": ["ci_status", "pd_list_incidents", "datadog_list_monitors"]
}
```

```
/agent pre-deploy can I ship main?
```

## Example: one that writes, behind approval

```json
{
  "name": "triage",
  "description": "Turns a failing CI run into a GitHub issue",
  "systemPrompt": "Look at CI for the branch I name. If it is failing, open one issue titled with the failing job, with the error in the body. If it is passing, say so and open nothing.",
  "tools": ["ci_status", "create_issue"]
}
```

`create_issue` is always asked about, so the issue is opened only after you approve it.
