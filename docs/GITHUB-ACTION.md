# The Vigyl GitHub Action

Run Vigyl from a workflow. Two modes:

- **`check`**: runs `vigyl doctor` on the runner through `npx` (a pinned
  `@vigylx/cli` version), and optionally analyses a failure log with
  `vigyl analyze --json`. Both land in the job summary.
- **`heal`**: sends one request to **your running Vigyl daemon** through its
  REST API ([API.md](API.md)), for example "the deploy failed, find out why
  and fix it". Anything that needs approval **waits for a person**, who
  approves or denies it on their phone or Telegram.

The action **never approves**. It holds an API key, and an API key cannot
approve: the API has no approve endpoint and the daemon refuses any approval
made as a key. A request that needs a person is reported as
`approval_required` ("waiting for a person").

It is a composite action: a bash script and a small Node helper, no
`node_modules`, no third-party actions.

## Where it lives

The action is in this repository's `action/` folder, so you use it with the
folder in the path:

```yaml
- uses: ankithm-113/vigyl/action@<full commit sha>
```

Pin it to a full commit SHA, as you should any action. A moving tag such as
`@v1` only works once a `v1` tag exists in the repository (the release tags
are `v1.3.0` and so on; a `v1` tag does not trigger the npm publish workflow,
which only runs on `v*.*.*`).

**GitHub Marketplace** only lists an action whose `action.yml` is at the root
of its own repository. To list it, copy `action/` into a new repository (for
example `ankithm-113/vigyl-action`) with `action.yml`, `vigyl-action.sh` and
`vigyl-json.js` at its root, tag it, and publish the release to the
Marketplace from GitHub. Users then write `uses: ankithm-113/vigyl-action@v1`.
Until then, the subfolder form above is the way to use it.

## check: is Vigyl happy on this runner?

```yaml
name: vigyl-check
on: [pull_request]
permissions:
  contents: read
jobs:
  doctor:
    runs-on: ubuntu-latest
    steps:
      - uses: ankithm-113/vigyl/action@<full commit sha>
        with:
          mode: check
          version: 1.3.0     # exact; the default is the current release
          doctor: pty        # pty | offline | full
```

`doctor`:

| Value | Runs | Needs |
|---|---|---|
| `pty` (default) | `vigyl doctor --pty`: Node and the terminal layer | nothing |
| `offline` | `vigyl doctor --offline`: everything except network checks | a Vigyl config on the runner |
| `full` | `vigyl doctor` | a Vigyl config and its credentials |

`version` must be an exact release (`1.3.0`); ranges and `latest` are
refused, so a new release never changes your workflow without you.

### Analysing a failure log

```yaml
      - run: npm test 2>&1 | tee test.log
        continue-on-error: true
      - uses: ankithm-113/vigyl/action@<full commit sha>
        with:
          mode: check
          failure-log: test.log
        env:
          VIGYL_WORKSPACE: ${{ github.workspace }}
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
          TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}
```

This runs `vigyl analyze --file=<log> --json`, which loads the normal Vigyl
config (the same variables as on a server, see [CONFIGURATION.md](CONFIGURATION.md))
and asks your model. The log must be inside the workspace. Suggestions are
shown, never run. (`vigyl investigate` is not used here: it takes an incident
title and checks the machine it runs on, which in CI is the throwaway runner.)

## heal: ask your daemon to fix it

On the server, turn the API on and make a key for CI ([API.md](API.md)):

```sh
vigyl api-key create "github actions" --scope commands:run --scope commands:read --expires 90
```

Store it as a repository secret (`VIGYL_API_KEY`). Put the API behind TLS
(Caddy, nginx or a tunnel): the action refuses plain `http://`, because the
key would cross the network in the clear.

```yaml
name: vigyl-heal
on:
  workflow_run:
    workflows: [deploy]
    types: [completed]
permissions:
  contents: read
jobs:
  heal:
    if: github.event.workflow_run.conclusion == 'failure'
    runs-on: ubuntu-latest
    steps:
      - id: vigyl
        uses: ankithm-113/vigyl/action@<full commit sha>
        with:
          mode: heal
          api-url: https://vigyl.example.com
          api-key: ${{ secrets.VIGYL_API_KEY }}
          command: the deploy of my-app failed, find out why and fix it
          wait-seconds: 600
      - if: steps.vigyl.outputs.status == 'approval_required'
        run: echo "Waiting for a person to approve on their phone or Telegram."
```

Keep `command` a fixed string you wrote. Do not build it from pull request
titles, branch names or commit messages: those are written by whoever opened
the pull request.

What happens:

1. `POST /v1/commands` with `{"command": "..."}` and nothing else.
2. `200`: finished. The step passes if it succeeded, fails if not.
3. `202` `running` or `approval_required`: with `wait-seconds` above 0, the
   action polls `GET /v1/commands/<id>` (read-only) until it changes or the
   time is up. A person approving in that time turns it into the result.
4. Still `approval_required` at the end: the step **passes** with a notice,
   "Waiting for a person: approve or deny it on your phone or Telegram", and
   `status=approval_required`. Gate later steps on that output.
5. `denied`, `expired`, `rejected`, `failed`, `401`, `403`, `429` or a server
   error: the step fails, with the daemon's message.

The job summary shows the status, the command the daemon chose, what it is
waiting on and why, and the output (redacted by the daemon; only with the
`commands:read` scope).

### Inputs

| Input | Mode | Default | |
|---|---|---|---|
| `mode` | both | `check` | `check` or `heal` |
| `version` | check | `1.3.0` | exact `@vigylx/cli` version |
| `doctor` | check | `pty` | `pty`, `offline` or `full` |
| `failure-log` | check | | a log file to analyse |
| `api-url` | heal | | `https://host[:port][/path]` of the daemon API |
| `api-key` | heal | | from a secret; `vgk_` and 43 characters |
| `command` | heal | | one line, at most 2000 characters |
| `wait-seconds` | heal | `0` | poll for up to this long (0 to 3600) |

### Outputs

| Output | |
|---|---|
| `status` | check: `passed`. heal: `completed`, `failed`, `approval_required`, `running`, `denied`, `expired`, ... |
| `command-id` | heal: the command id |
| `approval-id` | heal: the approval id, when a person has to approve |
| `http-status` | heal: the last HTTP status |
| `doctor-exit` | check: the exit code of `vigyl doctor` |

## Safety

- Inputs reach the script only as environment variables; no input is written
  into a `run:` line and nothing is `eval`ed. Each is validated in bash before
  anything runs.
- The API key is masked (`::add-mask::`) as soon as it is known to be a key,
  is never echoed, and reaches `curl` on stdin, so it is not in any process's
  command line. curl is limited to `https` and TLS 1.2 or later, and follows
  no redirects.
- Command output is printed only between `::stop-commands::` markers and in
  the summary, so a line like `::add-mask::` or `::set-output` in a command's
  output does nothing. Values written to the step outputs are reduced to safe
  characters.
- There are no third-party actions to pin. If one is ever added, it must be
  pinned by full commit SHA (a test checks).

Tests: `packages/cli/src/github-action.test.ts` runs the script under bash with
a fake `curl` and `npx` (skipped on Windows).
