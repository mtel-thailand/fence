#!/usr/bin/env node
// MCP server for the fence command, over standard input and output.
// Reserved for people, so there is no tool for it: wipe, unlock, and the values of secrets.
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"

const root = resolve(process.env.FENCE_DIR || fileURLToPath(new URL("..", import.meta.url)))
const command = join(root, "fence")
if (!existsSync(command) || !existsSync(join(root, "examples"))) {
  console.error(`fence-mcp: there is no fence command in ${root}. Run this server from a checkout of the fence repo, or set FENCE_DIR to its full path.`)
  process.exit(1)
}
const home = process.env.FENCE_HOME ?? join(homedir(), ".local/state/fence")
const jobs = join(home, ".jobs")
const WAIT = Number(process.env.FENCE_MCP_WAIT_MS ?? 45_000) // clients often stop waiting after 60 seconds

const text = (value, isError = false) => ({ content: [{ type: "text", text: value }], isError })
const target = z.string().regex(/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/).describe("The fence repo, as <owner>/<name>")
const confirm = z.string().optional().describe("To make the change, repeat the value of `fence`. Leave it out to get only the plan. Show the plan to the user and get their approval first.")

/** Runs the command apart from this process, so that a change ends properly when the client disconnects. */
async function run(args, input = "") {
  mkdirSync(jobs, { recursive: true, mode: 0o700 })
  const id = `${args[0]}-${randomBytes(4).toString("hex")}`
  const file = join(jobs, id)
  writeFileSync(`${file}.in`, input, { mode: 0o600 })
  const [stdin, out] = [openSync(`${file}.in`, "r"), openSync(`${file}.log`, "w", 0o600)]
  const child = spawn("sh", ["-c", 'f=$1; shift; "$@"; echo $? > "$f.exit"', "job", file, command, ...args], {
    detached: true, stdio: [stdin, out, out], env: { ...process.env, NO_COLOR: "1", TF_CLI_ARGS: "-no-color" },
  })
  closeSync(stdin); closeSync(out)
  await Promise.race([new Promise((r) => { child.on("exit", r); child.on("error", r) }), new Promise((r) => setTimeout(r, WAIT).unref())])
  child.unref()
  return report(id)
}

function report(id) {
  const file = join(jobs, id)
  if (!existsSync(`${file}.log`)) return text(`There is no job ${id}.`, true)
  const log = readFileSync(`${file}.log`, "utf8")
  const shown = log.length > 30_000 ? `${log.slice(0, 5_000)}\n[... ${log.length - 30_000} characters left out ...]\n${log.slice(-25_000)}` : log
  if (!existsSync(`${file}.exit`)) return text(`Job ${id} is still running. Call fence_job with this ID in a minute. Do not start it again.\n\n${shown.slice(-3_000)}`)
  const code = Number(readFileSync(`${file}.exit`, "utf8"))
  return text(`${code === 0 ? "Succeeded" : `Failed (exit ${code})`}. Job ${id}.\n\n${shown}`, code !== 0)
}

const server = new McpServer({ name: "fence", version: "1.0.0" }, {
  instructions: "fence keeps the state of an ecosystem of AI agents: agents, project repo, tracker and worker. The definition is on branch main of the fence repo: change it there with Git, then run fence_setup. " +
    "Always show a plan to the user before you confirm a change. A person must do these in a terminal: `fence teardown <owner>/<name> --wipe`, `fence unlock` and `fence secret`.",
})
const tool = (name, description, inputSchema, annotations, handler) => server.registerTool(name, { description, inputSchema, annotations: { openWorldHint: true, ...annotations } }, handler)
const READ = { readOnlyHint: true }

tool("fence_list", "List the fences that this machine has used.", {}, READ, () => {
  const names = !existsSync(home) ? [] : readdirSync(home, { withFileTypes: true }).filter((o) => o.isDirectory() && !o.name.startsWith("."))
    .flatMap((o) => readdirSync(join(home, o.name), { withFileTypes: true }).filter((n) => n.isDirectory()).map((n) => `${o.name}/${n.name}`))
  return text(names.join("\n") || "none")
})
tool("fence_job", "Read the output of a job that was still running.", { id: z.string().regex(/^[a-z]+-[0-9a-f]{8}$/) }, READ, ({ id }) => report(id))

/** A command with a plan. Without the right confirmation it is a dry run. */
const change = (name, cmd, description, annotations) => tool(name, `${description} Without \`confirm\`, this returns only the plan and changes nothing.`, { fence: target, confirm }, annotations, ({ fence, confirm }) => {
  if (confirm === undefined) return run([cmd, fence, "--dry-run"])
  if (confirm !== fence) return text(`Nothing changed: \`confirm\` must be exactly ${fence}.`, true)
  return run([cmd, fence], "yes\n") // the answer to the question of OpenTofu
})
change("fence_setup", "setup", "Create or repair a fence so that it matches its definition.", { destructiveHint: true, idempotentHint: true })
change("fence_sync", "sync", "Show changes that were made outside fence. With `confirm`, record them in the state. Never changes a resource.", { destructiveHint: false, idempotentHint: true })
change("fence_teardown", "teardown", "Delete the agents and the worker with their data, and archive the project repo. A later setup restores the repo, but not the data of the agents.", { destructiveHint: true, idempotentHint: true })

tool("fence_recover", "Push state that an earlier run could not push. Use it only when another command says so.", { fence: target }, { destructiveHint: false, idempotentHint: true }, ({ fence }) => run(["recover", fence]))
tool("fence_init", "Create a new private fence repo from an example. Creates no agents. Afterwards a person must store the secrets with `fence secret`.",
  { fence: target, example: z.enum(readdirSync(join(root, "examples"))) }, { destructiveHint: false }, ({ fence, example }) => run(["init", fence, "--from", join(root, "examples", example)]))
tool("fence_bots", "Create and install one GitHub App for each role in bots.json. Uses the Chrome of the user, who must be signed in to GitHub as an owner of the organization. Ask the user first.",
  { fence: target, confirm: z.string().describe("Repeat the value of `fence`.") }, { destructiveHint: false, idempotentHint: true },
  ({ fence, confirm }) => (confirm === fence ? run(["bots", fence]) : text(`Nothing changed: \`confirm\` must be exactly ${fence}.`, true)))

await server.connect(new StdioServerTransport())
