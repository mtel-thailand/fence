// The dispatcher with fakes for the tracker, repo and agents. `new World()` keeps everything that is
// durable in production; each step() is a fresh pass, so every test also covers worker restarts.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { failure } from "../examples/spec-team/worker/log.mjs"
import { oas } from "../examples/spec-team/worker/oas.mjs"
import { parse, tick } from "../examples/spec-team/worker/dispatcher.mjs"

const cfg = JSON.parse(readFileSync(new URL("../examples/spec-team/worker/workflow.json", import.meta.url)))
const clone = (v) => JSON.parse(JSON.stringify(v))

class World {
  constructor() {
    Object.assign(this, { time: 1e12, files: {}, issues: [], state: { specs: {} }, asked: [], notices: [], turns: new Map(), starts: [], branches: {}, mainCheck: "passed", reviews: [], by: [], merges: [], logs: [] })
    const issue = (t) => this.issues.find((i) => i.id === t.id)
    this.tracker = {
      load: async () => ({ state: clone(this.state), tickets: clone(this.issues.filter((i) => !i.closed)) }),
      save: async (s) => { this.state = clone(s) },
      create: async (t) => { const id = this.issues.length + 1; this.issues.push({ id, log: [], ...t }); return id },
      edit: async (t, v) => { Object.assign(t, v); Object.assign(issue(t), clone(v)) },
      record: async (t, e, _text, by) => { if (by) this.by.push(by); if (this.crash === "record") throw new Error("crash"); const x = { ...clone(e), at: this.time }; t.log.push(x); issue(t).log.push(x) },
      move: async (t, column) => { if (this.crash === "move") throw new Error("crash"); t.column = column; issue(t).column = column },
      close: async (t) => { issue(t).closed = true },
      ask: async (spec, q, who) => { this.asked.push({ spec, q, who }) },
      answered: async () => {}, notice: async (key, text) => { if (!this.notices.some((n) => n.key === key)) this.notices.push({ key, text }) },
    }
    this.repo = {
      specs: async () => Object.fromEntries(Object.entries(this.files).map(([p, c]) => [p, `blob:${c}`])),
      blob: async (b) => b.slice(5), spec: async (p) => this.files[p] ?? "", author: async () => "ann", branch: (t) => `fence/${t.id}`, head: async () => "main",
      pull: async (t) => { const b = this.branches[t.id]; return b && { id: t.id, conflict: false, behind: false, check: "passed", ...b } },
      check: async (s) => (s === "main" ? this.mainCheck : Object.values(this.branches).find((b) => b.sha === s)?.check ?? "passed"),
      checkLog: async () => "log", isOwnUpdate: async (s, approved) => s === `${approved}+main`,
      update: async (p) => { const b = this.branches[p.id]; b.sha += "+main"; b.behind = false },
      merge: async (p) => { this.merges.push(p.sha); this.branches[p.id].merged = true; for (const [id, b] of Object.entries(this.branches)) if (+id !== p.id) b.behind = true },
      review: async (p, ok, _text, by) => { this.reviews.push([p.sha, ok, by]) },
      discard: async (t) => { delete this.branches[t.id] },
    }
    this.agents = {
      turn: async (_, id) => this.turns.get(id),
      busy: async (a) => [...this.turns.values()].some((t) => t.agent === a.id && t.status === "running"),
      start: async (a, id, session, message) => { this.starts.push({ agent: a.id, id, session, message }); this.turns.set(id, { agent: a.id, status: "running" }) },
    }
  }
  async step(n = 1) {
    for (; n; n--) {
      this.time += 20_000
      await tick({ cfg, fence: { name: "f", agents: { po: { id: "po" }, designer: { id: "designer" }, developer: { id: "developer" }, reviewer: { id: "reviewer" } } }, tracker: this.tracker, repo: this.repo, agents: this.agents, now: () => this.time, log: (t) => this.logs.push(t) })
    }
  }
  answer(agent, v) {
    const [id, t] = [...this.turns].find(([, t]) => t.agent === agent && t.status === "running") ?? assert.fail(`${agent} has no turn`)
    this.turns.set(id, { ...t, ...(typeof v === "string" ? { status: "error", error: v } : { status: "done", responseText: "Result:\n```json\n" + JSON.stringify(v) + "\n```" }) })
  }
  count(agent) { return this.starts.filter((s) => s.agent === agent).length }
  col(id = 1) { return this.issues[id - 1].column }
  async spec(create = [{ title: "T", body: "B" }], text = "v1") {
    this.files["specs/a.md"] = text
    await this.step(); this.answer("po", { create }); await this.step()
  }
  async develop(sha = "c1", id = 1) { await this.step(2); this.branches[id] = { sha }; this.answer("developer", { result: "done", summary: "built" }); await this.step(2) }
  async approve() { this.answer("reviewer", { result: "done", summary: "good" }); await this.step() }
}

test("a spec becomes merged code", async () => {
  const w = new World()
  await w.spec([{ title: "T", body: "B", design: true }])
  await w.step(2); assert.equal(w.col(), "Design")
  w.answer("designer", { result: "done", summary: "note" }); await w.step()
  await w.develop(); assert.equal(w.col(), "Review")
  assert.match(w.starts.at(-1).message, /exactly this commit: c1/)
  await w.approve(); await w.step(2)
  assert.deepEqual([w.col(), w.issues[0].closed, w.merges], ["Done", true, ["c1"]])
  assert.deepEqual([w.by, w.reviews], [["designer", "developer", "reviewer"], [["c1", true, "reviewer"]]], "each result shows its own bot")
  assert.deepEqual(["po", "designer", "developer", "reviewer"].map((a) => w.count(a)), [1, 1, 1, 1])
})

test("a spec with only questions asks its author once", async () => {
  const w = new World(); w.files["specs/a.md"] = "?"
  await w.step(); w.answer("po", { questions: ["Which?"] }); await w.step(5)
  assert.deepEqual(w.asked, [{ spec: "specs/a.md", q: ["Which?"], who: "ann" }]); assert.equal(w.count("po"), 1)
})

test("a spec change during development discards the result", async () => {
  const w = new World(); await w.spec(); await w.step(2)
  w.files["specs/a.md"] = "v2"; await w.step()
  assert.match(w.starts.at(-1).message, /<old-spec>\nv1/)
  w.answer("developer", { result: "done", summary: "old" }); w.answer("po", { update: [{ id: 1, body: "B2" }] }); await w.step(3)
  assert.equal(w.col(), "Development"); assert.equal(w.count("developer"), 2); assert.match(w.starts.at(-1).message, /B2/)
})

test("a new turn waits until the agent finished the discarded one", async () => {
  const w = new World(); await w.spec(); await w.step(2)
  w.files["specs/a.md"] = "v2"; await w.step(); w.answer("po", { update: [{ id: 1 }] }); await w.step(3)
  assert.equal(w.count("developer"), 1)
})

test("a rename keeps the ticket, a delete closes it", async () => {
  const w = new World(); await w.spec()
  w.files = { "specs/b.md": "v1" }; await w.step(2)
  assert.equal(w.issues[0].meta.spec, "specs/b.md"); assert.equal(w.count("po"), 1); assert.equal(w.issues.length, 1)
  w.files = {}; await w.step(); assert.ok(w.issues[0].closed); assert.deepEqual(w.state.specs, {})
})

test("a push after approval needs a new review", async () => {
  const w = new World(); await w.spec(); await w.develop()
  await w.approve(); w.branches[1].sha = "evil"; await w.step(2)
  assert.deepEqual(w.merges, []); assert.equal(w.col(), "Review"); assert.match(w.starts.at(-1).message, /commit: evil/)
})

test("a push during the review needs a new review", async () => {
  const w = new World(); await w.spec(); await w.develop()
  w.branches[1].sha = "c2"; await w.approve(); await w.step()
  assert.equal(w.col(), "Review"); assert.match(w.starts.at(-1).message, /commit: c2/)
})

test("the second ticket is updated and checked again after the first merge", async () => {
  const w = new World(); await w.spec([{ title: "A", body: "a" }, { title: "B", body: "b" }])
  await w.develop("a1", 1); await w.develop("b1", 2); await w.approve(); await w.step(); await w.approve(); await w.step(6)
  assert.deepEqual(w.merges, ["a1", "b1+main"]); assert.equal(w.count("reviewer"), 2)
})

test("a ticket waits for the tickets before it", async () => {
  const w = new World(); await w.spec([{ title: "A", body: "a" }, { title: "B", body: "b", after: [0] }]); await w.step(3)
  assert.deepEqual([w.col(1), w.col(2)], ["Development", "Ready"])
})

test("a failed check and a conflict return to the developer without a review", async () => {
  for (const bad of [{ check: "failed" }, { conflict: true }]) {
    const w = new World(); await w.spec(); await w.step(2)
    w.branches[1] = { sha: "c1", ...bad }; w.answer("developer", { result: "done", summary: "x" }); await w.step(3)
    assert.equal(w.count("reviewer"), 0); assert.equal(w.count("developer"), 2)
  }
})

test("nothing merges while the default branch fails", async () => {
  const w = new World(); await w.spec(); await w.develop(); w.mainCheck = "failed"; await w.approve(); await w.step(3)
  assert.deepEqual(w.merges, []); assert.equal(w.notices.length, 1)
})

test("a ticket stops after too many rounds", async () => {
  const w = new World(); await w.spec()
  for (let i = 0; i <= cfg.rounds; i++) { await w.develop(`c${i}`); w.answer("reviewer", { result: "changes", summary: "bad" }); await w.step() }
  await w.step(3); assert.equal(w.col(), "Blocked"); assert.equal(w.count("developer"), cfg.rounds + 1); assert.match(w.asked[0].q[0], /5 rounds/)
})

test("agent errors are retried later, then reported to the operator", async () => {
  const w = new World(); await w.spec(); await w.step(2)
  w.answer("developer", "timeout"); await w.step(3); assert.equal(w.count("developer"), 1, "waits first")
  for (let i = 1; i < cfg.turns; i++) { w.time += 3e6; await w.step(); w.answer("developer", "timeout"); await w.step() }
  await w.step(3); assert.equal(w.count("developer"), cfg.turns); assert.equal(w.col(), "Blocked"); assert.equal(w.notices.length, 1)
})

test("unusable PO answers are bounded", async () => {
  const w = new World(); w.files["specs/a.md"] = "v1"
  for (let i = 0; i < 12; i++) { w.time += 3e6; await w.step(); if ([...w.turns.values()].some((t) => t.status === "running")) w.answer("po", { create: [{ title: "no body" }] }) }
  assert.equal(w.count("po"), cfg.turns); assert.equal(w.issues.length, 0); assert.equal(w.notices.length, 1)
})

test("an interrupted step is completed and no turn runs twice", async () => {
  for (const crash of ["move", "record"]) {
    const w = new World(); await w.spec(); await w.step(2)
    w.branches[1] = { sha: "c1" }; w.answer("developer", { result: "done", summary: "x" })
    w.crash = crash; await w.step(2); w.crash = undefined; await w.step(3)
    assert.equal(w.col(), "Review"); assert.equal(w.count("developer"), 1); assert.equal(w.count("reviewer"), 1)
  }
})

test("an interrupted PO result creates no duplicate tickets", async () => {
  const w = new World(); w.files["specs/a.md"] = "v1"; await w.step(); w.answer("po", { create: [{ title: "A", body: "a" }, { title: "B", body: "b" }] })
  const save = w.tracker.save; w.tracker.save = async () => { throw new Error("crash") }; await w.step()
  w.tracker.save = save; await w.step(2); assert.equal(w.issues.length, 2); assert.equal(w.count("po"), 1)
})

test("parse finds the JSON in an answer", () => {
  assert.deepEqual(parse('text {"a":"```x```"} end'), { a: "```x```" })
  assert.equal(parse("no json"), undefined)
})

test("the OAS adapter reads turns as OAS sends them", async (t) => {
  const replies = { "/turns/a": [200, { spans: [], steps: [], turn: { status: "done", responseText: "x" } }], "/turns/b": [404, {}], "/turns?limit=20": [200, { data: [{ status: "running" }] }] }
  t.mock.method(globalThis, "fetch", async (url) => { const [status, body] = replies[url.slice("http://oas/v1".length)]; return new Response(JSON.stringify(body), { status }) })
  const agents = oas("key"), agent = { endpoint: "http://oas/v1" }
  assert.equal((await agents.turn(agent, "a")).status, "done")
  assert.equal(await agents.turn(agent, "b"), undefined)
  assert.equal(await agents.busy(agent), true)
})

test("a check log is cut to the first failure", () => {
  const z = "2026-12-24T17:13:55.1Z "
  const log = [`${z}ok 1 - fine`.repeat(1), `${z}not ok 2 - broken`, `${z}  expected: 400`, ...Array(300).fill(`${z}ok 3 - later test`), `${z}##[error]Process completed`, `${z}cleanup`].join("\n")
  const text = failure(log)
  assert.match(text, /^not ok 2 - broken\n  expected: 400/); assert.doesNotMatch(text, /cleanup/); assert.ok(text.length <= 3000)
})

test("each worker file is valid", () => {
  const dir = new URL("../examples/spec-team/worker/", import.meta.url).pathname
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".mjs"))) execFileSync(process.execPath, ["--check", dir + f])
})
