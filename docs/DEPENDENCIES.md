# Dependency update assistant

`/deps check` lists the outdated dependencies in the workspace and the risk
of each upgrade. `/deps upgrade <name>` tests an upgrade on a scratch copy and
opens a pull request **only if the tests pass**.

## /deps check

The project's own tools, run with `execFile` (no shell), a timeout, and a
child environment without Vigyl's keys:

| When the workspace has | Vigyl runs |
|---|---|
| `package.json` | `npm outdated --json` |
| `requirements.txt` or `pyproject.toml` | `pip list --outdated --format json` (the Python on the daemon's PATH) |
| `Cargo.toml` | `cargo outdated --format json --root-deps-only` (needs the `cargo-outdated` plugin) |

Each upgrade gets a risk:

| Risk | When |
|---|---|
| high | a semver major, or a 0.x minor (before 1.0 a minor may break), or an npm package whose registry readme has a `BREAKING` entry for the new version |
| medium | a minor; or versions that are not plain semver |
| low | a patch |

The readme lookup (`npm view <name>@<latest> readme --json`) runs for at most
ten high or medium npm upgrades.

## /deps upgrade <name>

npm only. It is an approval (`write`): the message shows the versions, the
risk, the branch and the repository. When a person approves it, Vigyl:

1. makes a temporary `git worktree` at `origin/<current branch>`, so your
   checkout is never touched;
2. runs `npm install <name>@<latest>` there;
3. runs the project's test command: `dev_workflow.deps.test_command`, else a
   line like ``- Test: `npm run test:ci` `` in `AGENTS.md`, else
   `package.json` `scripts.test` (as `npm test`);
4. only if the tests pass, opens a pull request from a **new** branch
   `vigyl/deps-<name>-<version>-<id>` with the changed `package.json` and
   lockfile, through `create_pull_request` (GitHub) or `gitlab_create_mr`
   (GitLab): the CI heal flow, which never writes to an existing branch and
   never merges;
5. removes the worktree.

No test command, a failed install, failing tests, a branch the remote does not
have yet (push it first), or a lockfile over the pull request tool's 256 kB
limit all mean no pull request, and the result says which.

The test command from `AGENTS.md` or `test_command` is split on spaces and
run directly, not through a shell.

```json
{
  "dev_workflow": {
    "deps": { "test_command": "npm run test:ci", "test_timeout_minutes": 15, "install_timeout_minutes": 10 }
  }
}
```
