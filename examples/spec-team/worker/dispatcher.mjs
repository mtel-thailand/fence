// Moves tickets between agents. Holds no state: tickets, their log and the spec positions are in the
// tracker, and turns are in OAS. So a restart at any moment continues where the last run stopped.
// Rule for every step: write the log entry first, then act on it. An interrupted step is repeated or completed.
import { createHash } from "node:crypto"

const MIN = 60_000
const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 10)

/** The JSON object in an agent's answer, or undefined. */
export function parse(text = "") {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]).reverse()
  for (const candidate of [text, ...fenced, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === "object" && !Array.isArray(value)) return value
    } catch { /* try the next candidate */ }
  }
}

/** One pass over all work. `w`: { cfg, fence, tracker, repo, agents, now, log }. */
export async function tick(w) {
  w = { ...w, started: new Set(), board: await w.tracker.load() }
  const held = await specs(w)
  for (const t of w.board.tickets.sort((a, b) => a.id - b.id)) {
    if (held.has(t.meta.spec)) continue // its spec changed: the PO decides first
    try {
      if ((await advance(w, t)) === "merged") break // the next ticket must see the new default branch
      await stalled(w, t)
    } catch (e) { w.log(`ticket ${t.id}: ${e.message}`) }
  }
}

// --- Specs ------------------------------------------------------------------------------------

/** Handles spec changes. Returns the specs whose tickets must wait. */
async function specs(w) {
  const { tracker, board } = w
  const state = board.state
  const now = await w.repo.specs(w.cfg.specs.path) // { path: blob }
  const changed = Object.keys(now).filter((p) => now[p] !== state.specs[p])
  const of = (path) => board.tickets.filter((t) => t.meta.spec === path)

  for (const old of Object.keys(state.specs).filter((p) => !(p in now))) {
    const at = changed.findIndex((p) => now[p] === state.specs[old] && !(p in state.specs))
    if (at >= 0) { // renamed
      const [path] = changed.splice(at, 1)
      for (const t of of(old)) await tracker.edit(t, { meta: { ...t.meta, spec: path } })
      state.specs[path] = now[path]
    } else { // deleted
      for (const t of of(old)) await drop(w, t, `The spec \`${old}\` was deleted.`)
      await tracker.answered(old)
    }
    delete state.specs[old]
    await tracker.save(state)
  }
  for (const path of changed) {
    try { await groom(w, path, now[path], of(path)) } catch (e) { w.log(`spec ${path}: ${e.message}`) }
  }
  board.tickets = board.tickets.filter((t) => !t.closed)
  return new Set(changed)
}

async function groom(w, path, blob, tickets) {
  const { tracker, repo, board: { state } } = w
  let tries = state.tries?.[path]
  if (tries?.blob !== blob) tries = { blob, count: 0, at: 0 }
  if (tries.count >= w.cfg.turns) return tracker.notice(`po ${path} ${blob}`, `The PO failed ${tries.count} times on \`${path}\`: ${tries.error}`)
  if (w.now() < tries.at + wait(tries.count)) return

  const old = state.specs[path] ? await repo.blob(state.specs[path]) : null
  const message = [
    `The spec ${path} ${old === null ? "is new" : "changed"}. Decide which tickets to create, change or close.`,
    old === null ? "" : `<old-spec>\n${old}\n</old-spec>`,
    `<spec path="${path}">\n${await repo.blob(blob)}\n</spec>`,
    `<open-tickets>\n${JSON.stringify(tickets.map((t) => ({ id: t.id, column: t.column, title: t.title, body: t.body })), null, 1)}\n</open-tickets>`,
    tries.error ? `Your last answer was not usable: ${tries.error}` : "",
  ].filter(Boolean).join("\n\n")
  const key = `${w.fence.name}-po-${sha(path)}-${blob.slice(0, 12)}-${tries.count}`
  const res = await turn(w, w.cfg.specs.agent, key, key, message)
  if (!res) return
  const problem = res.error ?? planProblem(w, res.answer)
  if (problem) {
    state.tries = { ...state.tries, [path]: { blob, count: tries.count + 1, at: w.now(), error: problem.slice(0, 500) } }
    return tracker.save(state)
  }

  const plan = res.answer
  const ids = []
  for (const [i, c] of (plan.create ?? []).entries()) {
    const meta = { key: `${blob.slice(0, 12)}#${i}`, spec: path, design: c.design === true, after: [...(c.after ?? []).map((n) => ids[n]), ...(c.afterTickets ?? [])].filter(Number.isInteger) }
    const known = tickets.find((t) => t.meta.key === meta.key) // created before an interruption
    ids.push(known ? known.id : await tracker.create({ title: c.title, body: c.body, meta, column: "Ready" }, w.cfg.specs.agent))
  }
  const mine = (id) => tickets.find((t) => t.id === id)
  for (const u of plan.update ?? []) {
    const t = mine(u.id)
    if (!t) continue
    await tracker.edit(t, { title: u.title ?? t.title, body: u.body ?? t.body })
    await move(w, t, { restart: true, to: "Ready" }, `The spec changed, so this ticket starts again.`)
  }
  for (const c of plan.close ?? []) if (mine(c.id)) await drop(w, mine(c.id), c.reason ?? "The spec changed.")
  if (plan.questions?.length) await tracker.ask(path, plan.questions, await repo.author(path), w.cfg.specs.agent)
  else await tracker.answered(path)
  state.specs[path] = blob
  delete state.tries?.[path]
  await tracker.save(state)
}

function planProblem(w, plan) {
  if (!plan) return "The answer is not a JSON object."
  for (const k of ["create", "update", "close", "questions"]) if (plan[k] !== undefined && !Array.isArray(plan[k])) return `"${k}" must be a list.`
  const create = plan.create ?? []
  if (create.length > w.cfg.specs.maxTickets) return `At most ${w.cfg.specs.maxTickets} tickets for one spec change.`
  if (create.some((c) => !c?.title || !c?.body)) return "Each new ticket needs a title and a body."
  if (create.some((c, i) => (c.after ?? []).some((n) => !(n >= 0 && n < i)))) return `"after" may name only earlier items of "create".`
  if (!["create", "update", "close", "questions"].some((k) => plan[k])) return "The answer has none of create, update, close, questions."
}

// --- Tickets ----------------------------------------------------------------------------------

async function advance(w, t) {
  const last = t.log.at(-1)
  if (last?.to && last.to !== t.column) return finish(w, t, last.to) // the last run stopped before the move
  if (t.column === "Ready") {
    if ((t.meta.after ?? []).some((id) => w.board.tickets.some((o) => o.id === id && !o.closed))) return
    const first = w.cfg.stages.find((s) => !s.skipUnless || t.meta[s.skipUnless])
    return move(w, t, { to: first.column }, `Started.`)
  }
  if (t.column === "Merge") return merge(w, t)
  const stage = w.cfg.stages.find((s) => s.column === t.column)
  if (stage) return work(w, t, stage)
}

async function work(w, t, stage) {
  const errors = t.log.length - 1 - t.log.findLastIndex((e) => e.result !== "error")
  if (errors >= w.cfg.turns) {
    await w.tracker.notice(`ticket ${t.id}`, `Agent ${stage.agent} failed ${errors} times on #${t.id}: ${t.log.at(-1).error}`)
    return move(w, t, { to: "Blocked" }, `Agent ${stage.agent} failed ${errors} times. The operator was told.`)
  }
  if (errors && w.now() < t.log.at(-1).at + wait(errors)) return

  let commit, pull
  if (stage.approves) {
    // The pull request belongs to the agent that made the branch.
    pull = await w.repo.pull(t, w.cfg.stages.find((s) => s.column === stage.changes)?.agent)
    if (!pull) return back(w, t, stage.changes, "The branch has no commits.")
    const problem = await pullProblem(w, pull)
    if (problem === "wait") return
    if (problem) return back(w, t, stage.changes, problem)
    commit = pull.sha
  }
  const n = t.log.length
  // The commit is part of the key: a push during the review leads to a new review.
  const key = [w.fence.name, t.id, n, commit?.slice(0, 12)].filter((x) => x !== undefined).join("-")
  const session = stage.approves ? key : `${w.fence.name}-${t.id}-${stage.column}`
  const res = await turn(w, stage.agent, key, session, await brief(w, t, stage, commit))
  if (!res) return
  const a = res.answer
  if (res.error || !["done", "changes", "blocked"].includes(a?.result) || (a.result === "changes" && !stage.changes)) {
    return w.tracker.record(t, { result: "error", error: (res.error ?? "The answer is not the required JSON.").slice(0, 500) }, `**${stage.agent}** had a problem and tries again.`)
  }
  const said = String(a.summary ?? a.result), by = stage.agent
  if (pull && a.result !== "blocked") await w.repo.review(pull, a.result === "done", said, by).catch((e) => w.log(`ticket ${t.id}: review not shown: ${e.message}`))
  if (a.result === "changes") return back(w, t, stage.changes, said, by)
  if (a.result === "blocked") {
    await w.tracker.ask(t.meta.spec, [`#${t.id}: ${a.summary}`], await w.repo.author(t.meta.spec), by)
    return move(w, t, { to: "Blocked", result: "blocked", text: a.summary }, said, by)
  }
  return move(w, t, { to: stage.done, result: "done", text: a.summary, ...(commit && { approved: commit }) }, said, by)
}

async function merge(w, t) {
  const pull = await w.repo.pull(t)
  if (pull?.merged) return move(w, t, { to: "Done" }, "Merged.")
  const main = await w.repo.check(await w.repo.head(), { retry: true })
  if (main === "failed") return w.tracker.notice("default branch", "The check fails on the default branch, also after a second run. Nothing is merged until it passes.")
  if (main === "pending") return
  const to = w.cfg.stages.find((s) => s.approves)
  if (!pull) return back(w, t, to.changes, "The branch has no commits.")

  const approved = t.log.findLast((e) => e.approved)?.approved
  if (pull.sha !== approved) {
    // Only the worker's own update from the default branch keeps an approval.
    if (approved && (await w.repo.isOwnUpdate(pull.sha, approved))) return w.tracker.record(t, { approved: pull.sha, to: "Merge" }, "Updated from the default branch.")
    return move(w, t, { to: to.column }, "The branch changed after the approval, so it needs a new review.")
  }
  if (!pull.conflict && pull.behind) return w.repo.update(pull)
  const problem = await pullProblem(w, pull)
  if (problem === "wait") return
  if (problem) return back(w, t, to.changes, problem)
  await w.repo.merge(pull, t)
  await move(w, t, { to: "Done" }, "Merged.")
  return "merged"
}

async function pullProblem(w, pull) {
  if (pull.conflict === undefined) return "wait" // GitHub still computes it
  if (pull.conflict) return "The branch conflicts with the default branch. Merge origin/HEAD into it and resolve the conflicts."
  const check = await w.repo.check(pull.sha)
  if (check === "failed") return `The check failed on commit ${pull.sha}. Its output:\n${await w.repo.checkLog(pull.sha)}`
  return check === "pending" ? "wait" : undefined
}

/** Returns a ticket to an earlier stage, or stops it after too many rounds. */
async function back(w, t, to, reason, by) {
  const since = t.log.slice(t.log.findLastIndex((e) => e.restart) + 1)
  if (since.filter((e) => e.result === "changes").length < w.cfg.rounds) return move(w, t, { to, result: "changes", text: reason }, reason, by)
  await w.tracker.ask(t.meta.spec, [`#${t.id} did not pass after ${w.cfg.rounds} rounds. Last reason: ${reason}`], await w.repo.author(t.meta.spec))
  return move(w, t, { to: "Blocked", result: "blocked", text: reason }, `${reason}\n\nStopped after ${w.cfg.rounds} rounds.`, by)
}

async function move(w, t, entry, text, by) {
  await w.tracker.record(t, entry, text, by)
  await finish(w, t, entry.to)
}

async function finish(w, t, column) {
  await w.tracker.move(t, column)
  if (column === "Done") { await w.tracker.close(t); t.closed = true }
}

async function drop(w, t, reason) {
  await w.repo.discard(t)
  await w.tracker.record(t, {}, reason)
  await w.tracker.close(t)
  t.closed = true
}

/** Tells the operator about a ticket that nothing moves, whatever the cause. */
async function stalled(w, t) {
  const at = t.log.at(-1)?.at
  if (at && !t.closed && !["Ready", "Blocked"].includes(t.column) && w.now() > at + 120 * MIN) {
    await w.tracker.notice(`stalled ${t.id} ${t.log.length}`, `#${t.id} has been in ${t.column} for two hours.`)
  }
}

// --- Agents -----------------------------------------------------------------------------------

/** Starts a turn once and reads its result later. Returns undefined while there is no result. */
async function turn(w, name, key, session, message) {
  const agent = w.fence.agents[name]
  if (!agent) throw new Error(`the fence has no agent ${name}`)
  const id = `chatcmpl-${key}`
  const found = await w.agents.turn(agent, id)
  if (!found) {
    if (w.started.has(name) || (await w.agents.busy(agent))) return
    w.started.add(name)
    w.log(`${name}: start ${key}`)
    return void (await w.agents.start(agent, id, session, message))
  }
  if (found.status === "running") return void w.started.add(name)
  if (found.status === "done") return { answer: parse(found.responseText ?? "") }
  return { error: String(found.error ?? found.status) }
}

const wait = (errors) => (errors ? Math.min(2 ** errors, 30) * MIN : 0)

async function brief(w, t, stage, commit) {
  const history = t.log.filter((e) => e.text).slice(-6).map((e) => `- ${e.result}: ${e.text}`).join("\n")
  const error = t.log.at(-1)?.error
  return [
    `Ticket #${t.id}, stage ${stage.column}: ${t.title}`,
    `<ticket>\n${t.body}\n</ticket>`,
    `<spec path="${t.meta.spec}">\n${await w.repo.spec(t.meta.spec)}\n</spec>`,
    `Branch: ${w.repo.branch(t)}`,
    commit ? `Review exactly this commit: ${commit}` : "",
    history ? `Earlier results, oldest first:\n${history}` : "",
    error ? `Your last turn ended with: ${error}\nWork that you pushed is still on the branch. Continue from there.` : "",
  ].filter(Boolean).join("\n\n")
}
