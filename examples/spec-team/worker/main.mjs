import { readFileSync } from "node:fs"
import { tick } from "./dispatcher.mjs"
import { github } from "./github.mjs"
import { oas } from "./oas.mjs"

const json = (path) => JSON.parse(readFileSync(path, "utf8"))
const fence = json("/etc/fence/fence.json")
const cfg = json(new URL("workflow.json", import.meta.url))
const log = (text) => console.log(`${new Date().toISOString()} ${text}`)
const apps = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("GITHUB_APP_")).map(([k, v]) => [k.slice(11).toLowerCase(), JSON.parse(v)]))
const { tracker, repo } = github({ repo: fence.repo.name, columns: fence.tracker.columns, apps })
const w = { cfg, fence, tracker, repo, agents: oas(process.env.FENCE_AGENT_KEY), now: Date.now, log }

log(`worker started for ${fence.repo.name}`)
let problem
for (;;) {
  try { await tick(w); if (problem) log("recovered"); problem = undefined } catch (e) {
    if (e.message !== problem) log(`cannot work: ${e.message}`)
    problem = e.message
  }
  await new Promise((r) => setTimeout(r, 20_000))
}
