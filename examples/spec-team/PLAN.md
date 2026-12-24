# spec-team: workflow plan

Status: built and tested live on 2026-12-24. The results are below.

People write specs. Four agents turn them into merged code.
This is one workflow that runs inside a fence. Fence creates the agents, repo, labels and worker. See the [fence plan](../../PLAN.md).
Another project can use a different workflow on the same framework.

Confirmed by the user: four roles, one repo with its project tool, AI merges, and no human input except new or updated specs.
Product input is specs only. An operator still manages the fence itself, for example a broken agent or a size change.

## Flow

```text
Person: specs/*.md  ->  PO  ->  tickets

Ready -> Design -> Development -> Review -> Merge -> Done      (Blocked: waits for the spec)
         designer  developer      reviewer  worker
```

| Role | Input | Result | Repo access |
|---|---|---|---|
| PO | The difference in one spec, plus its open tickets | Tickets to create, change or close, with acceptance criteria. Or questions. | Read |
| Designer | Ticket and spec | Design note and assets on the ticket branch. Skips tickets with no design work. | Write |
| Developer | Ticket, design and review comments | Code and tests on the ticket branch | Write |
| Reviewer | One named commit, acceptance criteria and spec | Approve, or a list of required changes | Read |

1. A person adds, changes, renames or deletes a file in `specs/` on the default branch.
2. The worker compares the last processed commit with the newest one and sends each spec difference to the PO.
3. The worker applies the PO's ticket changes. It gives each free agent one ticket.
4. An agent returns strict JSON: `done`, `changes` or `blocked`, with a summary. The worker comments and moves the ticket.
5. After development, the worker opens a pull request. A ticket can return to the developer five times at most, also for failed checks and conflicts.
6. The worker merges when all merge rules pass.

If a spec changes while its ticket is in progress, the PO decides. If the ticket changes, it starts again and the old result is discarded.
OAS cannot stop a running turn, so the new turn starts when the agent finished the old one.

**Each agent has its own bot.** Tickets, comments, pull requests, reviews and commits show the bot of the agent that made them.
The worker holds all App keys and writes for the agents. An agent with a key could edit the ticket log and forge an approval.

**Agents never call the project tool.** Only the worker does, through an adapter: `list`, `create`, `update`, `comment`, `move`, `history`.
A change to Jira replaces this adapter and the fence `tracker` module. No agent changes.

## What the worker remembers

| Fact | Location |
|---|---|
| Stage | Ticket label |
| Review rounds | Marked comments on the ticket |
| Handled version of each spec | One issue, "Workflow state". Agents have no access to issues. |
| Turns already sent | OAS turn records. The turn ID contains fence, ticket, log position and reviewed commit, so OAS refuses a duplicate. |

A ticket cannot hold the spec position, because a spec that produces only questions has no ticket.
The worker is a continuous service, not a cron job. A one-minute cron job would overlap with turns of up to 570 seconds.

## Merge rules

GitHub enforces these through rules that fence applies:
- Agents cannot push to `.github/` or `specs/` on any branch. Otherwise an agent could add its own GitHub workflow and forge the checks.
  **Tested** with a deploy key: add, rename and delete are refused at every depth. Only organization admins may bypass the rule.
- Agents push only to `fence/**` branches. Only organization admins push specs to the default branch. Everything else needs a pull request.
- The required check passed on a branch that is up to date. The App has no permission to skip rules.
- The repo has no GitHub Actions secrets. The check runs with read-only permission.

The worker enforces these:
- The reviewer approved this exact commit. A later push cancels the approval.
- The worker makes the update from the default branch itself. That commit does not need a new review, because it adds only reviewed or merged code.
- One squash merge at a time, for the expected commit only.
- The worker never runs code from the repo.

The check is `.github/workflows/check.yml`, which agents cannot change. It runs `npm test`, and the code decides what that does.
So the reviewer must treat weakened or skipped tests as a defect.

**If the default branch fails,** the worker runs the check once more, then stops all merges and tells the operator.
It does not revert. Each merge was tested on the newest default branch, so a failure there is rarely caused by the merge.

## When AI cannot continue

- **Unclear spec:** one GitHub issue for each spec, assigned to its last author, with one comment for each question. The person answers by updating the spec. Comments are not instructions.
- **Broken agent, no quota, or too little memory:** the worker notifies the operator. A spec cannot fix these.

## Settings

`worker/workflow.json`, read only by the dispatcher:

```json
{
  "specs": { "path": "specs", "agent": "po", "maxTickets": 10 },
  "rounds": 5,
  "turns": 4,
  "stages": [
    { "column": "Design", "agent": "designer", "done": "Development", "skipUnless": "design" },
    { "column": "Development", "agent": "developer", "done": "Review" },
    { "column": "Review", "agent": "reviewer", "done": "Merge", "changes": "Development", "approves": true }
  ]
}
```

To add a tester, add one agent to the fence definition and one line here.
The reviewer uses a different model from the developer, so it is less likely to repeat the same mistakes.

## Files

```text
spec-team/
  fence.tfvars        agents, columns, repo rules, App access
  prompts/            po, design, developer, reviewer
  worker/             services, dispatcher, workflow.json, tracker and repo adapters
  repo/               check.yml and AGENTS.md of the project repo
  bots.json           roles and permissions of the GitHub Apps
```

## Build steps

1. **Try it by hand: done on 2026-12-24.** One temporary agent (Opus 5.5) built a small link shortener with seven acceptance criteria.
   It finished in one turn of 232 seconds, used 256,000 tokens and peaked at 166 MiB of memory.
   Its 45 tests passed on another machine, and a separate check of the running service passed for every criterion except link expiry.
   That check got 302 instead of 410 for a link with a one-second lifetime. It may have run too early. The code was removed before a second check.
   This is one small, new project. Larger tickets in an existing codebase are not tested, so the PO must keep tickets small.
   **Tested:** a ticket branch can receive spec changes from the default branch while the push rule is active.
2. **Dispatcher: done.** `tests/spec-team.test.mjs` tests it with fakes.
3. **Token budget: done.** OAS limits the tokens of all fence agents together.

## Live results, 2026-12-24

Project: a link shortener.

| Case | Result |
|---|---|
| New spec | Merged in 7.5 minutes after the PO's answer. The reviewer returned it once, with two real defects. |
| Spec with a page | PO, designer, developer and reviewer: 7 minutes, 4 turns, 422,000 tokens |
| Vague spec | One issue with four questions for the author, one PO turn. An updated spec closed it. |
| Spec changed during development, worker process killed | Ticket started again with the new text. No turn ran twice. |
| Defect pushed during the review | The check failed. The developer restored the limit from the spec. |
| Push after approval | Second review before the merge |
| Default branch moved before a merge | The worker updated the branch, and the check ran again |
| Developer out of memory at 512 MB | The turn was repeated. The developer now has 1 GB. |
| Renamed spec | No new ticket |
| Deleted spec | Ticket closed |
| A bot for each agent | Ticket by the PO, commits by the designer and developer, pull request by the developer, approval by the reviewer, merge by the worker |

Tested only with fakes: two tickets that are ready to merge at once, the limits on rounds and errors, and a failing default branch.
Not tested: large codebases, and days of unattended work.

## Start a new team

1. Change `name`, `owner` and `repo` in `fence.tfvars`. Run `fence init`, then store `OAS_URL` and both OAS keys with `fence secret`.
2. Run `fence bots`. Chrome must use a GitHub account that owns the organization.
3. Run `fence setup`.
4. Push a file to `specs/`. Only organization admins can do this.

The worker refuses an App that can reach another repo. It uses Octokit, which waits when GitHub limits the rate.
The worker writes its log to `/var/lib/oas/worker.log`.

## Risks

- **No human check before merge.** Wrong code, or deleted tests, can pass the reviewer and the checks. The limits are the merge rules and no automatic deployment.
- **A wrong spec produces wrong software.** Anyone who can change `specs/` controls the agents.
- **Token use.** The controls are the limits on rounds and turns, and the OAS budget.

## Not included

Automatic deployment, webhooks, and more than one ticket at a time for each agent.
