# Hand-off to coding agents

When an incident or a CI failure needs a code change, Vigyl hands the evidence to a coding agent (Claude Code, Codex, Copilot or Cursor). Vigyl stays the one that watches and reports; it never merges.

```
/handoff inc-20261225-abcdef                 incident hand-off (issue on handoff.repo)
/handoff ci acme/api@abc1234                 CI failure hand-off (issue on that repo)
/handoff <subject> --label codex             pick the label (must be in handoff.labels)
/handoff <subject> --file                    only the local brief, for a CLI agent
/handoff status ho_0011aabb                  look for its pull request (read only)
/handoffs                                    list them
```

What happens:

1. **A brief** is written to `.vigyl/handoffs/<id>.md` (owner-only). It holds the incident timeline, the logs, the failing test output and the suspected files, each fenced in a code block that its own content cannot close, with secrets redacted. It ends with the instructions: fix it in a pull request, put the hand-off id in the PR title or branch name, follow AGENTS.md, do not merge.
2. **A GitHub issue**, labelled for coding agents, is *proposed*. Opening it is a write: it goes through the same tool approval as every `create_issue` call (`create_issue` is in `ALWAYS_APPROVE`), and only the owner's chats can say yes. An API key or a remote agent cannot.
3. **Watching**: `/handoff status <id>` lists pull requests (`list_prs`) and reads the checks on a matching branch (`ci_status`). These are read tools only; the watcher refuses any other tool. It reports the PR so a person can review it. Vigyl never merges.
4. **A delegation contract** comes with every hand-off (allowed skill `open-pull-request`, `handoff.time_limit_minutes`, and an optional `cost_cap_usd`). After the time limit, or after `vigyl delegations cancel`, watching stops. See [DELEGATION.md](DELEGATION.md).

Without `handoff.repo` (incidents), or with the GitHub MCP server not connected, only the local file is written, and Vigyl says so.
