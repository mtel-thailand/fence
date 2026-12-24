# fence: plan

Status: version 1 is built and passed its live acceptance test on 2026-12-24 (phase 2 below). See `README.md` for use.

`fence` keeps the state of an agent ecosystem. It builds, syncs and removes the parts, and knows nothing about the work they do.
**A fence** is one such ecosystem: agents, a project repo, a project tool and a small worker.
The framework repo holds no data about any fence. Each fence has its own private GitHub repo for its definition and state.

The engine is OpenTofu. It supplies the plan, drift, dependency order and encryption. Fence adds modules, state storage in Git and a thin command.

## Boundary

| | Fence | Workflow |
|---|---|---|
| Question | What exists, and does it match the definition? | Who does what, when, and what happens next? |
| Owns | Agents, worker, repo, project tool setup, keys, access, and applying repo rules | Prompts, stages, dispatch, reviews, merge logic, and the content of repo rules |
| State | Infrastructure state, in the fence repo | Work progress, in tickets, pull requests and specs |
| Varies | By provider (`kind`) | By project |
| Runs | When an operator runs a command | All the time, in the worker |

They meet in three places:

1. **Definition to fence.** The definition carries prompts, columns, repo rules and a folder of worker files. Fence applies them and does not interpret them.
2. **Fence to worker.** `/etc/fence/fence.json` holds a schema version, agent IDs and endpoints, the repo URL, the project tool ID and columns, and the `kind` of each part. Secrets arrive as environment variables.
3. **Fence to agent.** Each agent gets `FENCE_NAME`, `FENCE_AGENT`, `FENCE_REPO_URL` and the secret `FENCE_REPO_KEY`.

Rules that keep them apart:
- No stage, role or merge rule appears in fence code. `po` and `reviewer` are only names in a definition.
- Sync reports a changed agent, column, repo rule or worker file. It never reports or changes tickets.
- A workflow change never needs a fence release.
- Setup may restart the worker and agents at any time. A workflow must tolerate that.
- The worker folder goes into an image, so it must not contain secrets.

The first workflow has its own plan: [`examples/spec-team/PLAN.md`](examples/spec-team/PLAN.md).

## Decisions

| # | Decision | Source |
|---|---|---|
| 1 | `fence` keeps the state of the agent ecosystem. Workflow logic is separate and varies by project. | User |
| 2 | Each fence has its own state storage. Version 1 uses GitHub. | User |
| 3 | The first fence has four agents, one new test repo and one project tool. | User |
| 4 | Every part is configurable and replaceable, for example GitHub by Jira. | User |
| 5 | Agents run on OAS now. GPT and Claude agents may come later. | User |
| 6 | A light container does small jobs such as cron and webhooks. | User |
| 7 | Teardown archives the project repo. Only an explicit full wipe deletes it. | User |
| 8 | Scope is real setup, sync and teardown, with dry run for each. | User |
| 9 | State is in a separate repo from the project, so agents cannot read or change it. | Proposal |
| 10 | Version 1 uses GitHub Issues, with one label for each column. Not GitHub Projects. | **To confirm** |
| 11 | Every teardown deletes agent and worker volumes. | **To confirm** |
| 12 | One OAS organization for each fence. | **To confirm** |

- **Why 10.** A GitHub Project belongs to the organization, not the repo. The GitHub provider cannot manage it. Issues and labels are in the repo and fully supported.
- **Why 11.** OAS gives a new agent a new, empty volume. It cannot attach an old one, so a kept volume is only a leak. Lasting work must be in the project repo.
- **Why 12.** An OAS key can be limited to an organization, but not to agents that do not exist yet.

## Fence definition

```hcl
# fence.tfvars, in the fence repo
name    = "shop"
tracker = { kind = "github", columns = ["Ready", "Design", "Development", "Review", "Merge", "Done"] }
worker  = { kind = "oas", files = "worker", memory = 256, secrets = [] }

repo = {
  kind    = "github"
  owner   = "acme"
  name    = "shop"
  files = "repo" # managed files, copied to the project repo
  rules = {      # all optional
    protected_paths = ["specs", ".github"]
    agent_branches  = "fence/**"
    pull_request    = true
    checks          = ["check"]
  }
}

agents = {
  developer = { kind = "oas", model = "mtel/claude-opus-5-5", prompt = "prompts/developer.md", access = "write" }
  reviewer  = { kind = "oas", model = "mtel/gpt-6-astra",     prompt = "prompts/reviewer.md",  access = "read" }
}
```

`worker.secrets` lists names only. The operator supplies the values when the command runs.

## Modules

Each part is a folder. `kind` selects the folder.

| Part | Version 1 | Possible later | Contract |
|---|---|---|---|
| `state` | `git` | `s3` | `lock`, `pull`, `push`, `unlock`, `delete` |
| `repo` | `github` | `gitlab` | In: name, files, rules, access. Out: clone URL, one key per agent |
| `tracker` | `github` | `jira` | In: columns. Out: tracker ID, URL |
| `agent` | `oas` | `claude`, `gpt` | In: name, model, prompt, environment, secrets. Out: ID, endpoint |
| `worker` | `oas` | `vm` | In: folder, `fence.json`, secrets. Out: ID |

- OpenTofu selects the folder with `source = "./modules/tracker/${var.tracker.kind}"`. **Tested** with 1.13.1.
- A new kind needs one folder, one provider block in the root configuration and its credentials.
- A change of kind removes the old part and creates a new one. It does not move tickets.
- A change to Jira needs a new `tracker` module here and a Jira adapter in each workflow that reads tickets.

## State in Git

Each fence has a private repo, `<name>-fence`:

| Branch | Content |
|---|---|
| `main` | `fence.tfvars`, `prompts/`, `worker/` and `repo/`: everything specific to this fence |
| `state` | `state.json`, encrypted. Written only by the fence command. |

The command keeps a clone of each fence repo in `~/.local/state/fence/`. It is not a temporary directory, because after an apply it holds the only copy of the new state until the push.

1. **Lock.** Push a new, unrelated commit to `refs/heads/lock` without force. Git refuses it if the lock exists. The commit records the holder and time.
2. **Pull** the `state` branch.
3. **Run** OpenTofu on the encrypted local file.
4. **Push** the state, also when OpenTofu failed, because part of the change may exist. Then **unlock**.

- If the push fails, the command keeps the lock and the local copy, and prints the recovery steps.
- `fence unlock` shows the holder and asks for confirmation.
- State contains keys and Git keeps every version, so OpenTofu encrypts it on this machine. **Tested:** the file contained no plain secret.
- The passphrase is random, 32 bytes or more, and different for each fence. If it is lost, the state cannot be read.
- A new passphrase does not protect old commits. If a passphrase leaks, also replace the keys.

## Commands

| Command | Effect |
|---|---|
| `fence init <owner>/<name>` | Create the fence repo. `--from <folder>` copies an example. |
| `fence setup <owner>/<name>` | Create or repair the fence to match its definition |
| `fence sync <owner>/<name>` | Read the real resources, show the drift and record it. Does not change resources. |
| `fence teardown <owner>/<name>` | Delete the worker and agents with their volumes. Archive the project repo. Keep the fence repo. |
| `fence teardown <owner>/<name> --wipe` | Also delete the project repo and, last, the fence repo |
| `fence secret <owner>/<name> <NAME>` | Store one secret in the state |
| `fence bots <owner>/<name>` | Create and install one GitHub App for each role. Uses Chrome, because GitHub has no API for it. |
| `fence recover <owner>/<name>` | Push state that an earlier run could not push, then unlock |
| `fence unlock <owner>/<name>` | Remove a stale lock |

- `--dry-run` works on `setup`, `sync` and `teardown`. It takes no lock and writes nothing.
- A real run shows the plan and asks for confirmation. `--wipe` requires the user to type the fence name.
- **Setup is finished only after a check.** OAS returns to the old configuration when an update fails, and then reports `ready`.
  So the command restarts agents with new secrets, waits until `appliedRevision` equals `desiredRevision`, and plans again. Any remaining difference is a failure.
- Setup fails if the project repo already exists. Fence does not adopt existing repos in version 1.
- Normal teardown applies `active = false` instead of `tofu destroy`, so the archived repo stays in the state for a later setup or wipe.
  Only the worker, agents and their secrets depend on `active`. Keys, rules, labels and files stay with the repo, because GitHub refuses changes to an archived repo.
- Wipe deletes the fence repo only if the destroy succeeded and the state is empty.

## OAS readiness

Verdict: **ready for setup, sync, teardown and wipe of agents and the worker. No OAS change is needed to build fence.**
Evidence: the source of OAS, and live tests on 2026-12-24.

| Need | API under `/api/control/v1` | How fence must use it |
|---|---|---|
| Create | `POST /agents`, `runtime` `ante` or `workspace` | Do not wait inside OpenTofu. A failed wait would leave an agent outside the state. |
| Read | `GET /agents`, select by ID | `GET /agents/:id` still returns deleted agents. The list does not. |
| Update | `PATCH /agents/:id` | Send the full `config`. The provider's default sends only changes, and OAS would then erase the rest. |
| Delete | `DELETE /agents/:id?purge=true` | Poll until `deleted` |
| Secrets | `PUT /agents/:id/secrets/:key` | Needs one restart afterwards. Sync sees that a key exists, not its value. |
| Worker jobs | `workspace` runtime | A start command writes `services`, `crontab` and `fence.json` on every start. OAS reports `ready` even if it fails, so test the behavior. |
| Names | Unique across all of OAS | Use `fence-<name>-<agent>`, 40 characters at most |

- **Images:** OAS does not delete images. Wipe lists them as known leftovers.
- **SSH client:** the agent image must contain it.
- Never use an administrator token of OAS in a fence. Use keys that are limited to one organization.

## Credentials

All of them are in the encrypted state. Only the passphrase of the state is outside.

| Holder | Credential | Limit |
|---|---|---|
| Agent | Deploy key | The project repo, read or write according to `access` |
| Worker | OAS key with `agents:invoke` | The OAS organization of this fence |
| Worker | Names in `worker.secrets`, for example the App keys | Decided by the workflow |
| Operator | OAS key with `agents:read` and `agents:write` | Used only during a command |
| Operator | Address of OAS (`OAS_URL`) | In the state, so the public code names no server |
| Operator | `gh` login, Chrome session, state passphrase | On the machine of the operator |

## Files

```text
fence/
  fence                    command
  main.tf  variables.tf    connects the modules
  state/git.sh
  modules/repo/github/     repo, keys, files, rules
  modules/tracker/github/  labels
  modules/agent/oas/
  modules/worker/oas/
  mcp/                     MCP server for AI assistants
  llm.txt                  installation steps for an AI agent
  examples/hello/          one agent and one worker job. Used for acceptance.
  examples/spec-team/      the first real workflow
  tests/
```

## Build phases

**0. Prove the unknowns** with temporary resources. Results on 2026-12-24, on live OAS and GitHub:

| Question | Result |
|---|---|
| OAS through `magodo/restful` 0.26.0: create, repair, purge | Works. A new agent was ready in 12 seconds. |
| Sync detects an agent deleted by hand, and a variable added or changed by hand | Works. Variables must be a `tomap()`. |
| A secret arrives after one restart | Works |
| Delete polling | Works with the default URL. `url_locator = "exact...$(body.id)"` fails. |
| An OAS organization key sees agents of other organizations | No. The list is empty and a read returns 403. |
| Agent image has an SSH client | Not at first. Added to OAS on the same day. |
| Deploy keys, archive, unarchive, no difference after each | Works |
| State lock and state round trip on GitHub | Works |
| Push rules stop a deploy key | Only with the right bypass. See below. |
| A failed update shows as a difference | Works. Setup also stops early and shows the reason from OAS. |
| A workspace starts its services from the definition | Works |

**Push rules.** A deploy key passes every rule that the repository roles admin or maintain can bypass.
So a rule must never have a `RepositoryRole` bypass. With `OrganizationAdmin` as the only bypass, the rules stop the key.
Paths need both forms, `specs/**` and `specs/**/*`, to be sure of every depth. The `repo` module must refuse a `RepositoryRole` bypass.

**1. Build** the command, state store and version 1 modules.
- Tests with a local Git server: two runs at once, failed push, failed apply, stale lock, wipe with a non-empty state.
- `--dry-run` never applies and never locks. Plan checks for active, inactive and wiped fences.

**2. Accept** on a live fence with `examples/hello`, plus a writer agent and repo rules. All passed on 2026-12-24:

| Check | Result |
|---|---|
| Worker reads `fence.json` and gets an answer from the agent | Passed |
| Writer clones and pushes to `fence/**` | Passed |
| Writer pushes to `main` or another branch, or changes `specs/` or `.github/` | Refused by GitHub |
| Reader pushes | Refused by GitHub |
| Setup ends with no differences | Passed, 32 to 62 seconds |
| Prompt changed by hand | Shown by sync, planned for repair by setup |
| Agents deleted by hand | Created again by setup in 37 seconds |
| Broken worker image | Setup fails in 18 seconds with the build error. The earlier worker continues. |
| Agents removed from the definition, then added | Passed |
| Teardown, then setup | Repo archived, then writable again. The open issue remained. |
| Wipe with a wrong name | Nothing deleted |
| Wipe | No agent, pod, volume or repo remained |

Known limits:
- A change to an agent replaces its secrets, so the agent restarts.
- Setup that runs while OAS still deletes an agent sees that agent as present. It then fails, and the next setup is correct.

**3. Later, when needed.** Jira, S3 state, Claude and GPT agents, existing repos, and a read-only view of the wider ecosystem.

## Needed from a person

1. An OAS organization for each fence, with an operator key and a worker key.
2. A second place for the state passphrase, besides the macOS keychain.

## Risks

- **Partial setup.** If a create response is lost, a retry reports that the name exists. The command stops and explains how to import it. It never deletes by name.
- **Shared OAS capacity.** All agents, workers and image builds need free memory in the cluster of OAS. Check it before you add a team.

## Not included

Workflow logic, a web UI, a plugin system, adoption of existing repos, and ticket migration between tools.
