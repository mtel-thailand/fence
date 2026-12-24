# fence

Keeps the state of an AI-agent ecosystem: agents, a project repo, a project tool and a small worker.
It creates, repairs, syncs and removes these parts. It knows nothing about the work that they do.

Each fence has its own private GitHub repo with its definition (branch `main`) and encrypted state (branch `state`).

## Install

> **You need an OAS account.** Agents and the worker run on OAS, the agent platform of MTEL, which is not public.
> Ask your OAS administrator for its address and an organization. Without them you can read and test this code, but not set up a fence.

**With an AI agent:** give it this message.

```text
Read https://raw.githubusercontent.com/mtel-thailand/fence/main/llms.txt and install fence for me.
```

**By hand,** on macOS or Linux:

1. Install the requirements: [OpenTofu](https://opentofu.org/docs/intro/install/) 1.10+ (tested with 1.13), [GitHub CLI](https://cli.github.com), Node.js 20+, `git`, `jq` and `curl`.
   With Homebrew:

   ```sh
   brew install opentofu gh node git jq
   ```

2. Get `fence`, and put the command on your `PATH`:

   ```sh
   git clone https://github.com/mtel-thailand/fence ~/fence
   mkdir -p ~/.local/bin && ln -s ~/fence/fence ~/.local/bin/fence
   ```

   If `command -v fence` prints nothing, add `~/.local/bin` to the `PATH` in your shell profile.

3. Sign in to GitHub with an account that owns the organization of your project:

   ```sh
   gh auth login
   gh auth setup-git
   ```

   A wipe also needs `gh auth refresh -s delete_repo`.

4. Optional: [add the MCP server](#use-it-from-an-ai-assistant-mcp) to your AI assistant.

To update, run `git -C ~/fence pull`, then `npm ci --prefix ~/fence/mcp --ignore-scripts` if you use the MCP server.

## Set up your first fence

You need an OAS organization for the fence, its address, and two keys: one with `agents:read` and `agents:write`, one with `agents:invoke`.

```sh
fence init acme/shop-fence --from ~/fence/examples/hello
gh repo clone acme/shop-fence     # change name, owner and repo in fence.tfvars, then commit and push
fence secret acme/shop-fence OAS_URL             # for example https://oas.example.com
fence secret acme/shop-fence OAS_OPERATOR_KEY
fence secret acme/shop-fence OAS_WORKER_KEY
fence setup  acme/shop-fence --dry-run
fence setup  acme/shop-fence
```

On Linux, set `FENCE_PASSPHRASE` before `init`, for example to the output of `openssl rand -hex 32`, and keep it.
On macOS, `init` creates it in the keychain. In both cases store a second copy: without it, the state cannot be read.

## Commands

```sh
fence init     acme/shop-fence --from examples/hello   # create the fence repo, then edit fence.tfvars in it
fence secret   acme/shop-fence OAS_OPERATOR_KEY        # store the secrets, see below
fence bots     acme/shop-fence                         # only with a bots.json: one GitHub App for each role
fence setup    acme/shop-fence --dry-run               # show the changes
fence setup    acme/shop-fence                         # create or repair
fence sync     acme/shop-fence                         # show and record changes made outside fence
fence teardown acme/shop-fence                         # delete agents and worker, archive the project repo
fence teardown acme/shop-fence --wipe                  # delete everything, also the fence repo
```

`fence recover` pushes state that an earlier run could not push. `fence unlock` removes the lock of a dead run.
`--dry-run` works with setup, sync and teardown. It takes no lock and changes nothing.

## Secrets

The encrypted state is the only store of the secrets of a fence. Store each one after `init`:

```sh
fence secret acme/shop-fence OAS_URL            # the address of OAS
fence secret acme/shop-fence OAS_OPERATOR_KEY   # agents:read, agents:write. Asks for the value.
fence secret acme/shop-fence OAS_WORKER_KEY     # agents:invoke
```

- Each name in `worker.secrets` needs a value too. An empty value removes a secret. `--json` reads several from standard input.
- `FENCE_PASSPHRASE` opens the state, so it stays outside: in the macOS keychain or the environment. `init` creates it.
  Keep a second copy. Without it, the state cannot be read.
- Git keeps old versions of the state. After a leak of the passphrase, replace all secrets, not only the passphrase.

## A GitHub bot for each agent

`fence bots` creates one GitHub App for each role in `bots.json`, installs it on the project repo only, and stores its key in the state.
GitHub has no API to create an App, so this uses [browser-harness](https://github.com/browser-use/browser-harness) and your Chrome.
Chrome must use a GitHub account that owns the organization. An organization can have 100 Apps.

- The command creates the project repo first. Run `fence setup` afterwards.
- It can run again at any time. It repairs what is missing.
- `--wipe` deletes the Apps first.

## Use it from an AI assistant (MCP)

`mcp/server.mjs` is a local MCP server for the commands. Install its packages once:

```sh
npm ci --prefix ~/fence/mcp --ignore-scripts
```

Then add it to your client. Write the full path, because many clients do not expand `~`.

```sh
# OpenCode
opencode mcp add fence --global -- node /Users/you/fence/mcp/server.mjs
# Claude Code
claude mcp add fence --scope user -- node /Users/you/fence/mcp/server.mjs
```

Claude Desktop, Cursor and other clients that use `mcpServers`:

```json
{ "mcpServers": { "fence": { "command": "node", "args": ["/Users/you/fence/mcp/server.mjs"] } } }
```

| Tool | What it does |
|---|---|
| `fence_list`, `fence_job` | List the fences of this machine, or read the output of a long run |
| `fence_setup`, `fence_sync`, `fence_teardown` | Return only the plan. They make the change when `confirm` repeats the fence name. |
| `fence_init`, `fence_bots`, `fence_recover` | Run the commands with the same names |
| `fence_report_bug`, `fence_request_feature` | Return a draft. They create a public issue in this repo when `code` repeats the code of that draft. |

There is no tool for `--wipe`, `unlock` or `secret`. Run those in a terminal.
A long run continues after the client disconnects.

**Make your client ask you first.** `confirm` prevents accidents, but the assistant fills it in, so it does not prove that a person approved.
For OpenCode, add this to `~/.config/opencode/opencode.jsonc`. It asks before every tool except the two that only read:

```jsonc
"permissions": [
  { "action": "fence_*", "resource": "*", "effect": "ask" },
  { "action": "fence_fence_list", "resource": "*", "effect": "allow" },
  { "action": "fence_fence_job", "resource": "*", "effect": "allow" }
]
```

If a tool reports that `tofu`, `gh` or `jq` is missing, the client has a shorter `PATH` than your terminal.
Add a `PATH` to the environment of the server, for example `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`.

## The worker folder

A flat folder with your workflow code. All files are optional.

- `Dockerfile`: the base image. The default is Alpine with Node.js. Fence copies the folder to `/opt/worker`.
- `services`: one command on each line, restarted when it stops.
- `crontab`: scheduled jobs.

The worker finds the agents, repo and tracker in `/etc/fence/fence.json`, and calls agents with `FENCE_AGENT_KEY`.
An agent can run `git clone $FENCE_REPO_URL`. Its `access` decides if it can push.

## The spec team

`examples/spec-team/` is a complete workflow: people write specs, and four agents turn them into merged code. Its `PLAN.md` explains how to start one.

## Add a kind

Put a module in `modules/<repo|tracker|worker>/<kind>/` with the same variables and outputs as the present one.
A new agent kind also needs one `module` block and one entry in `local.agents`, in `main.tf`.

## Report a bug or request a feature

Use the [issue forms](https://github.com/mtel-thailand/fence/issues/new/choose), or ask your AI assistant to do it with the MCP tools.
Issues are public. The tools replace the names of your fences and refuse text that looks like a key, but they cannot find everything.
Read the draft before you approve it.

## Tests

`./verify.sh` runs all checks. They are offline and need `shellcheck`, `tofu` and Node.js. GitHub runs the same file on each push.

`PLAN.md` has the design, the reasons and the live test results.

## Versions

`fence --version` shows the version and the commit. [CHANGELOG.md](CHANGELOG.md) lists the changes.
To stay on one release, run `git -C ~/fence checkout v1.0.0`.

To make a release: change `VERSION`, `mcp/package.json` and `CHANGELOG.md` together, merge, then push the tag `v<version>`.
GitHub runs the checks and creates the release. Never move or delete a release tag.

## License

[MIT](LICENSE)
