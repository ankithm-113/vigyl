# Contributing to Vigyl

Thanks for helping. Vigyl is AGPL-3.0-only. Issues and pull requests are welcome; for anything larger
than a fix, open an issue first so we can agree on the shape before you write it.

The basics for every pull request:

- `npx turbo run test --force` passes, and `npx tsc -b packages/daemon packages/cli` is silent.
- Tests are `node:test` + `node:assert/strict`, next to the source as `*.test.ts`.
- Commit messages start with `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `build:` or `chore:`, and the body
  says why.
- Every commit carries a `Signed-off-by:` line (see the DCO below).

## Bounties

The bounty programme is not open yet. It will open later, and its rules and prices will be published here
first. Until it opens, no issue or pull request is paid, including ones opened before then.

## Selling a plugin

A server you would rather publish yourself can go in the plugin registry, free or paid: paid plugins pay
their author 80% of each sale by default. See [docs/MARKETPLACE.md](docs/MARKETPLACE.md).
