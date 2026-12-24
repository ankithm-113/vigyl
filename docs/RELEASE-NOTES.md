# Release notes generator

`vigyl release-notes <from>..<to>` writes release notes in markdown from the
commits in a range, grouped as:

| Group | From |
|---|---|
| Breaking changes | `feat!:` / `fix!:` (any type with `!`), a `BREAKING CHANGE:` footer, or a `breaking` / `breaking-change` / `semver-major` label |
| Features | `feat:`, or a `feature` / `enhancement` label |
| Fixes | `fix:`, or a `bug` / `fix` / `regression` label |
| Other changes | everything else (`perf`, `refactor`, `docs`, `chore`, plain messages) |

Merged pull requests are found in the commits themselves: GitHub's `Merge pull
request #12`, a squash merge's `(#12)`, GitLab's `See merge request group/app!12`.
A pull request is one entry; `Merge branch ...` commits are left out.

```bash
vigyl release-notes v1.2.0..v1.3.0                      # git only, to stdout
vigyl release-notes v1.2.0..v1.3.0 --github acme/shop   # plus PR titles and labels
vigyl release-notes v1.2.0.. --gitlab acme/web --out NOTES.md
vigyl release-notes v1.2.0..v1.3.0 --polish             # a model rewords the entries
```

| Flag | Meaning |
|---|---|
| `--github <owner/repo>` | Read each pull request's title, labels and author from GitHub. `GITHUB_TOKEN` is used when set (needed for private repositories). |
| `--gitlab <group/project>` | The same from GitLab. `GITLAB_TOKEN` and `GITLAB_URL` (default `https://gitlab.com`) are used when set. |
| `--polish` | Let the configured model (the `analyzer` agent) reword each entry. |
| `--out <file>` | Write to a file instead of stdout. |
| `--dir <path>` | The repository (default: the current directory). |

## Facts come from the data

git runs through `execFile` with an argument array (`git log ... --end-of-options <from>..<to>`),
never a shell; the range must be two plain refs. A pull request the forge does
not answer for is kept with what git knows and is never guessed.

With `--polish` the model is asked, schema-constrained and keyed by entry id,
to reword only. Whatever it returns is checked: an entry id it invents is
dropped, and wording that adds a `#number`, a link or an `@mention` is thrown
away and the original kept. The group, the pull request, the commit and the
author always come from git and the forge. Polished notes start with a
"Draft" line saying a model reworded them.
