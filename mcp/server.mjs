#!/usr/bin/env node
// MCP server for the fence command, over standard input and output.
// Reserved for people, so there is no tool for it: wipe, unlock, and the values of secrets.
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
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

const server = new McpServer({ name: "fence", version: readFileSync(join(root, "VERSION"), "utf8").trim() }, {
  instructions: "fence keeps the state of an ecosystem of AI agents: agents, project repo, tracker and worker. The definition is on branch main of the fence repo: change it there with Git, then run fence_setup. " +
    "Always show a plan to the user before you confirm a change. If fence itself has a defect or lacks something, offer to use fence_report_bug or fence_request_feature. A person must do these in a terminal: `fence teardown <owner>/<name> --wipe`, `fence unlock` and `fence secret`.",
})
const tool = (name, description, inputSchema, annotations, handler) => server.registerTool(name, { description, inputSchema, annotations: { openWorldHint: true, ...annotations } }, handler)
const READ = { readOnlyHint: true }

const fences = () => (!existsSync(home) ? [] : readdirSync(home, { withFileTypes: true }).filter((o) => o.isDirectory() && !o.name.startsWith("."))
    .flatMap((o) => readdirSync(join(home, o.name), { withFileTypes: true }).filter((n) => n.isDirectory()).map((n) => `${o.name}/${n.name}`)))
tool("fence_list", "List the fences that this machine has used.", {}, READ, () => text(fences().join("\n") || "none"))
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

// --- issues: the sections are the same as in .github/ISSUE_TEMPLATE. A test compares them.
const ISSUES = "mtel-thailand/fence"
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\boas_\w{20,}|\bsk-[\w-]{20,}|\bBearer\s+[\w.~+/-]{20,}|(?:PASSPHRASE|_KEY|_TOKEN)["']?\s*[=:]\s*["']?[\w+/-]{16,}/i
const version = (cmd, ...args) => spawnSync(cmd, args, { encoding: "utf8", cwd: root }).stdout?.split("\n")[0].trim() || "unknown"
const environment = () => `${version(command, "--version")}, ${version("tofu", "version")}, Node.js ${process.version}, ${process.platform} ${process.arch}`

/** Hides the names of the fences on this machine, and the home folder. */
function hide(value) {
  for (const name of fences().sort((a, b) => b.length - a.length)) {
    const short = name.split("/")[1]
    value = value.replaceAll(name, "<owner>/<fence>")
    if (short !== "fence") value = value.replace(new RegExp(`(?<![\\w-])${short.replaceAll(".", "\\.")}(?![\\w-])`, "g"), "<fence>") // whole names only
  }
  return value.replaceAll(homedir(), "~")
}

function issue(name, label, description, sections, extra = () => ({})) {
  const fields = Object.fromEntries(Object.entries(sections).map(([id, s]) => [id, (s.optional ? z.string().optional() : z.string().trim().min(1)).describe(s.hint ?? s.label)]))
  tool(name, `${description} The issue is PUBLIC, in ${ISSUES}. Without \`code\`, this returns only the draft. Leave out secrets, internal addresses, and names of private repos and people.`, {
    title: z.string().trim().min(5).max(120).describe("One specific line"), ...fields,
    code: z.string().optional().describe("The code of the draft. Show the full draft to the user, and send the code only after they approve it."),
  }, { destructiveHint: false }, ({ title, code, ...input }) => {
    const values = { ...input, ...extra() }
    const subject = hide(title)
    const body = Object.entries(sections).filter(([id]) => values[id]?.trim())
      .map(([id, s]) => `### ${s.label}\n\n${s.code ? `~~~text\n${hide(values[id]).trim()}\n~~~` : hide(values[id]).trim()}`).join("\n\n")
    if (SECRET.test(`${title}\n${body}`)) return text("No issue was created: the text seems to contain a key, token or passphrase. Remove it and try again.", true)
    const expected = createHash("sha256").update(JSON.stringify([label, subject, body])).digest("hex").slice(0, 8)
    if (code !== expected) return text(`${code ? "No issue was created: the text changed after that draft. Show this one to the user.\n\n" : ""}DRAFT, not published. It will be public in ${ISSUES}. To create it after the user approves, repeat the call with code ${expected}.\n\nTitle: ${subject}\nLabel: ${label}\n\n${body}`, !!code)
    // REST, because GitHub then ignores the label of a user who may not set labels.
    const res = spawnSync("gh", ["api", `repos/${ISSUES}/issues`, "--method", "POST", "--input", "-", "--jq", ".html_url"], { input: JSON.stringify({ title: subject, body, labels: [label] }), encoding: "utf8", timeout: 60_000 })
    if (res.status !== 0) return text(`GitHub did not confirm the issue. Check https://github.com/${ISSUES}/issues before you try again.\n${res.error?.message ?? res.stderr}`, true)
    return text(`Created ${res.stdout.trim()}`)
  })
}
issue("fence_report_bug", "bug", "Report a bug in fence itself. Not for problems in the user's own project.", {
  happened: { label: "What happened", hint: "What happened, with the command and the error message" },
  expected: { label: "What you expected" },
  steps: { label: "Steps to reproduce" },
  logs: { label: "Relevant output", hint: "Only the lines that matter, never a full plan", optional: true, code: true },
  environment: { label: "Environment", hint: "Leave this out: the server fills it in", optional: true },
}, () => ({ environment: environment() }))
issue("fence_request_feature", "enhancement", "Request a feature of fence itself.", {
  problem: { label: "Problem", hint: "What the user tries to do, and what stops them" },
  proposal: { label: "Proposed solution" },
  alternatives: { label: "Alternatives", hint: "Other solutions, or the present workaround", optional: true },
})

await server.connect(new StdioServerTransport())
