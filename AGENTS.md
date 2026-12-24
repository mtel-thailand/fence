# fence: notes for AI agents

`README.md` explains the use, `PLAN.md` the design and its reasons. To install fence for a user, follow `llms.txt` instead of this file.

## Safety

- **This repo is public.** Commit no secrets, internal addresses, cluster details, names of private repos or personal email addresses. This also applies to `PLAN.md`, tests and issues.
- `init`, `setup`, `sync`, `teardown`, `bots`, `secret`, `recover` and `unlock` act on real repos and state. Get approval before a real run. `--dry-run` works only with `setup`, `sync` and `teardown`.
- `bots` and `teardown --wipe` also control the user's Chrome, which must be signed in to GitHub as an organization owner.
- Do not run `tofu apply` or `tofu destroy` directly. The `fence` script locks, pulls, decrypts and pushes the state around each run.
- After a failed push, `~/.local/state/fence/` can hold the only copy of a state. Never delete it to "start clean".

## Structure

- `fence` (POSIX `sh`) is the entrypoint. It runs OpenTofu in the repo root. The definition and the state are in a separate repo for each fence.
- Fence code knows no roles, stages or merge rules. That logic belongs to a workflow, for example `examples/spec-team/worker/`.
- `init` copies an example. A later change in `examples/` does not reach existing fences.

## Traps

- Never add a `RepositoryRole` bypass to a GitHub ruleset: the deploy keys of the agents would pass the rule. Use only `OrganizationAdmin`.
- In `examples/spec-team/worker/github.mjs`, pass queries as parameters. Octokit silently drops filters from a query in the path. The tests use fakes and do not catch this.
- Only the worker may hold the GitHub App keys. An agent with a key could forge an approval.
- The worker folder must stay flat, and it goes into an image, so it must not contain secrets.
- Keep the sections in `.github/ISSUE_TEMPLATE/` and `mcp/server.mjs` equal. A test compares them.
- MCP tools must not offer wipe, unlock or secret values. A test checks the list of tools.

## Checks

All tests are offline and use fakes or mocks. Run the ones for the part that you changed:

```sh
sh tests/fence.sh         # the command. Also: tests/state-git.sh, tests/settle.sh
node --test tests/spec-team.test.mjs
npm ci --prefix mcp --ignore-scripts && npm test --prefix mcp
shellcheck -e SC2015,SC2016 -x fence tests/fence.sh
tofu fmt -check -recursive
```

`tofu test` needs variables and an `init` first: see "Tests" in `README.md`.
