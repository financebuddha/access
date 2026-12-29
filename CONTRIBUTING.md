# Contributing

Thanks for helping. `@zap-in/access` is licensed under Apache-2.0 (see `LICENSE`
and `NOTICE`). By contributing you agree that your contribution is licensed
under the same terms.

## Sign your commits (DCO)

Every commit must carry a `Signed-off-by` line, certifying the
[Developer Certificate of Origin](https://developercertificate.org/): that
you wrote the change or otherwise have the right to submit it under this
project's license. Git adds the line for you:

```sh
git commit -s -m "fix(scope): ..."
```

The name and email must match the commit author. To sign off commits you
already made on your branch, run `git rebase --signoff main`.

Security issues are not reported through pull requests or public issues; see
`SECURITY.md`.

## Branches

Work on a branch cut from `dev` and open the pull request against `dev`. Code then flows `dev` → `staging` →
`main` by pull request: `staging` accepts pull requests only from `dev`, and `main` only from `staging` (the
`branch-source` check enforces this). Promotion pull requests use merge commits.

## Workflow

Keep each pull request to one change. Add or update tests for any behavior change, document user-visible changes in
`CHANGELOG.md`, and run the checks below before you open it.

## Setup

```sh
nvm use          # Node 20 or later is required; .nvmrc pins 20
npm install
npm run setup:hooks  # installs the local pre-commit hook (contributors only)
docker run -d --name ac-test-pg -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=access_control_test -p 55432:5432 postgres:16-alpine
```

## Before committing

```sh
npm run lint
npm run format:check   # or `npm run format` to auto-fix
npm run typecheck
npm test
npm run test:coverage  # thresholds: 90% lines, statements, functions and branches
npm run build
```

All of this also runs in CI (`.github/workflows/ci.yml`) and in the
path-guarded local pre-commit hook (`githooks/pre-commit`, installed by
`npm run setup:hooks` — deliberately *not* a `prepare` script, since `prepare`
also fires for consumers who install this package as a dependency, e.g. via
`file:`/git references, triggering npm's script-approval prompt for a hook
they have no use for).

## Package name

The package is named `@zap-in/access`. It is not on the npm registry yet; until it
is, install it from a clone as the README describes.

## Releasing

See the "Releasing" section in `README.md`. In short: `npm run release:dry-run`
is always safe to run, and `npm run release:prepare -- <bump>` opens a
`release/vX.Y.Z` pull request into `dev`. Nothing publishes on a tag push or
from a contributor's machine: a merge from `staging` into `main` starts the
**Publish** workflow, which publishes only after the other maintainer approves
it, then tags the release. Changes to `.github/`, `scripts/`, `package.json` and
`package-lock.json` need a review from the maintainers listed in
`.github/CODEOWNERS`.

## Sample app

`examples/basic-app` is a separate package with its own `npm install` and
tooling (not covered by the root lint/test commands) — see its own README.
