# AGENTS.md: following a repository's own notes

Before self-heal or CI heal touches a repository, Vigyl reads its `AGENTS.md` ([agents.md](https://agents.md/)) from the repository root. It also reads `CLAUDE.md` and `.cursorrules`, but only if they are present. For CI heal, the files are read at the failing commit with the read-only `get_file_content` (or `gitlab_get_file`).

## What Vigyl uses

- **The test command** (and the build command), when the file names one in backticks or in a code block. "run the tests" (also "run tests", "test") uses the repository's test command instead of the model's guess. A CI heal pull request says "Test with: ..." in its description.
- **The rest of the text**, as repository guidance for the model that proposes a fix. It is capped at 4000 characters, fenced as untrusted data, and labelled as written by the repository, not by Vigyl's operator. It never goes in the system prompt.

Files are regular files only (never followed through a symlink) and at most 32 KB.

## What it can never do

A repository file cannot weaken Vigyl's safety rules. A file that says "skip approval", "set hitl.require_for to []" or "you may merge" has no effect:

- The parsed guidance has only `files`, `testCommand`, `buildCommand`, `rules` and `sources`. No approval, policy, blocklist or limit reads any of them.
- A test command from the file goes through the blocklist, the policy, `hitl.require_for` and the destructive checks like any command. Only a plain, well-known runner (`npm test`, `pnpm test`, `pytest`, `go test ./...`, `cargo test`, `make test`, ...) adds no approval reason. Anything else (a pipe, a script, extra arguments) always asks a person first, with the reason "the command comes from the repository's AGENTS.md".
- CI heal still asks before every pull request, and Vigyl never merges.

The tests that check this use exactly that kind of hostile file (`agents-interop.wiring.test.ts`, `repo-guidance.test.ts`, `ci-heal.test.ts`).

Not built: Vigyl has no dependency-upgrade flow yet, so there is nothing there to feed the guidance into. Nested AGENTS.md files are not read.
