// Runs the real server with a fake fence command.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

async function start(wait = "5000") {
  const dir = mkdtempSync(join(tmpdir(), "fence-mcp-"))
  const log = join(dir, "log")
  writeFileSync(log, "")
  writeFileSync(join(dir, "fence"), `#!/bin/sh\n[ "$1" = --version ] && { echo "fence 9.9.9 (abc)"; exit; }\n[ "$3" = --dry-run ] || a=$(cat)\nsleep \${SLOW:-0}\necho "$* answer=$a" >> ${log}\necho "ran $*"\n[ "$2" != acme/bad ]\n`)
  chmodSync(join(dir, "fence"), 0o755)
  mkdirSync(join(dir, "home/acme/shop"), { recursive: true })
  writeFileSync(join(dir, "VERSION"), "9.9.9\n")
  mkdirSync(join(dir, "examples/hello"), { recursive: true })
  const client = new Client({ name: "test", version: "1" })
  const open = (env = {}) => client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL("server.mjs", import.meta.url).pathname], env: { ...process.env, FENCE_DIR: dir, FENCE_HOME: join(dir, "home"), FENCE_MCP_WAIT_MS: wait, ...env } }))
  return { client, open, calls: () => readFileSync(log, "utf8"), call: async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return { text: r.content[0].text, error: !!r.isError } } }
}

test("offers no tool that wipes, unlocks or handles secrets", async (t) => {
  const s = await start(); await s.open(); t.after(() => s.client.close())
  const { tools } = await s.client.listTools()
  assert.deepEqual(tools.map((x) => x.name).sort(), ["fence_bots", "fence_init", "fence_job", "fence_list", "fence_recover", "fence_report_bug", "fence_request_feature", "fence_setup", "fence_sync", "fence_teardown"])
  assert.equal((await s.call("fence_list")).text, "acme/shop")
})

test("a change needs the exact name, else it is a preview or refused", async (t) => {
  const s = await start(); await s.open(); t.after(() => s.client.close())
  assert.match((await s.call("fence_teardown", { fence: "acme/shop" })).text, /^Succeeded[^]*ran teardown acme\/shop --dry-run/)
  assert.ok((await s.call("fence_teardown", { fence: "acme/shop", confirm: "yes" })).error)
  assert.equal(s.calls(), "teardown acme/shop --dry-run answer=\n")
  await s.call("fence_setup", { fence: "acme/shop", confirm: "acme/shop" })
  assert.match(s.calls(), /\nsetup acme\/shop answer=yes\n$/)
})

test("reports a failure, and refuses names that could be options or paths", async (t) => {
  const s = await start(); await s.open(); t.after(() => s.client.close())
  const bad = await s.call("fence_setup", { fence: "acme/bad", confirm: "acme/bad" })
  assert.ok(bad.error); assert.match(bad.text, /^Failed \(exit 1\)/)
  const before = s.calls()
  for (const fence of ["--wipe", "a/b --wipe", "../x", "a/../b", "a/b;id"]) assert.ok(await s.call("fence_setup", { fence }).then((r) => r.error, () => true), fence)
  assert.equal(s.calls(), before)
})

test("a long change continues after the client disconnects", async () => {
  const s = await start("100"); await s.open({ SLOW: "1" })
  const { text } = await s.call("fence_setup", { fence: "acme/shop", confirm: "acme/shop" })
  assert.match(text, /still running/); assert.match((await s.call("fence_job", { id: /Job (\S+)/.exec(text)[1] })).text, /still running/)
  await s.client.close()
  await new Promise((r) => setTimeout(r, 1500)); assert.match(s.calls(), /setup acme\/shop answer=yes/)
})

test("explains a wrong FENCE_DIR", () => {
  {
    const FENCE_DIR = "/nowhere"
    const r = spawnSync(process.execPath, [new URL("server.mjs", import.meta.url).pathname], { env: { ...process.env, FENCE_DIR }, encoding: "utf8" })
    assert.equal(r.status, 1); assert.match(r.stderr, /set FENCE_DIR/)
  }
})

/** A server with a fake gh that records what it would publish. */
async function withGh(t, exit = 0) {
  const s = await start()
  const bin = mkdtempSync(join(tmpdir(), "fence-gh-")), sent = join(bin, "sent")
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ncat > ${sent}\necho https://github.com/x/1\nexit ${exit}\n`); chmodSync(join(bin, "gh"), 0o755)
  await s.open({ PATH: `${bin}:${process.env.PATH}` }); t.after(() => s.client.close())
  return { ...s, sent: () => (existsSync(sent) ? JSON.parse(readFileSync(sent, "utf8")) : null) }
}
const bug = { title: "Setup of acme/shop fails", happened: "fence setup acme/shop stops", expected: "It ends", steps: "Run it", logs: "error in shop, workshop" }
const codeOf = (r) => /with code (\w{8})/.exec(r.text)[1]

test("an issue is published only as the approved draft, without fence names", async (t) => {
  const s = await withGh(t)
  const draft = await s.call("fence_report_bug", bug)
  assert.match(draft.text, /^DRAFT, not published/); assert.equal(s.sent(), null)
  const changed = await s.call("fence_report_bug", { ...bug, expected: "Other", code: codeOf(draft) })
  assert.ok(changed.error); assert.equal(s.sent(), null)
  assert.match((await s.call("fence_report_bug", { ...bug, code: codeOf(draft) })).text, /^Created https/)
  const { title, body, labels } = s.sent()
  assert.deepEqual([title, labels], ["Setup of <owner>/<fence> fails", ["bug"]])
  assert.match(body, /error in <fence>, workshop/); assert.ok(!/acme/.test(body)); assert.ok(draft.text.endsWith(body))
})

test("an issue with a secret is refused, and a GitHub error is reported", async (t) => {
  const s = await withGh(t, 1)
  for (const x of ["ghp_" + "a".repeat(36), "-----BEGIN RSA PRIVATE KEY-----", "FENCE_PASSPHRASE=" + "ab12".repeat(8), '"OAS_WORKER_KEY": "' + "x1".repeat(12) + '"']) assert.match((await s.call("fence_report_bug", { ...bug, logs: x })).text, /seems to contain/, x)
  assert.equal(s.sent(), null)
  const wish = { title: "Support GitLab", problem: "We use GitLab", proposal: "A repo module" }
  assert.ok((await s.call("fence_request_feature", { ...wish, code: codeOf(await s.call("fence_request_feature", wish)) })).error)
  assert.deepEqual(s.sent().labels, ["enhancement"])
})

test("the tools and the issue forms have the same sections and labels", () => {
  const code = readFileSync(new URL("server.mjs", import.meta.url), "utf8")
  for (const [form, name] of [["bug_report", "fence_report_bug"], ["feature_request", "fence_request_feature"]]) {
    const yaml = readFileSync(new URL(`../.github/ISSUE_TEMPLATE/${form}.yml`, import.meta.url), "utf8")
    const block = code.slice(code.indexOf(`issue("${name}"`)).split("\n}")[0]
    const inForm = [...yaml.matchAll(/id: (\w+)\n\s+attributes:\n\s+label: (.+)/g)].map((m) => [m[1], m[2]])
    assert.ok(inForm.length >= 3)
    assert.deepEqual([...block.matchAll(/^  (\w+): \{ label: "([^"]+)"/gm)].map((m) => [m[1], m[2]]), inForm)
    assert.ok(block.includes(`"${/labels: \[(\w+)\]/.exec(yaml)[1]}"`))
  }
})
