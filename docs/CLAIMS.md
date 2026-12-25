# Claim checking

When an agent's final message states something checkable, Vigyl checks it
against the tool and command output of the same request, with deterministic
parsers. No model is asked.

| The claim | Checked against |
|---|---|
| "the tests passed / failed" | the test runner's summary (node --test, jest, mocha, pytest, cargo, go), else the test command's exit code |
| "the build passed / failed" | the build command's exit code (build, tsc, make, gradle, ...) |
| "disk is at 40%" | df's Use% (Linux) or Capacity (macOS), within 2 points, on any mount |
| "the api service is up / down" | systemctl `Active:`, an HTTP status line, a health JSON `"status"`, curl's connection errors |
| "it exited with code 0" | the last command's exit code |

Each claim comes back as one of:

- **verified**: the output agrees;
- **contradicted by <source>**: for example `contradicted by df (/ at 91%)`;
- **unverified**: nothing in the request could say either way.

The message itself is never changed or shortened. The verdicts travel next to
it: `claims` on the result (and so `payload.data.claims` for the app), and in
the trace record ([WHY.md](WHY.md)). Plans and questions ("run the tests to see
if they pass", "it will be up after a restart") are not claims.

The checks run on a custom agent's final answer, and on any result with a
`message`, `summary` or `answer`. A command's own description ("Show disk
use") is a plan, not a claim, and is not checked.

The parsers are in `packages/daemon/src/claims.ts`; their patterns are built
from plain strings, without backslash escapes.
