// Proves the seam: fence.json names the agent, FENCE_AGENT_KEY opens it. Runs once for each volume.
const fs = require("node:fs")
const done = "/var/lib/oas/hello.json"
if (fs.existsSync(done)) process.exit(0)
const fence = JSON.parse(fs.readFileSync("/etc/fence/fence.json", "utf8"))
fetch(`${fence.agents.greeter.endpoint}/chat/completions`, {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.FENCE_AGENT_KEY}`, "content-type": "application/json" },
  body: JSON.stringify({ messages: [{ role: "user", content: `Hello from ${fence.name}.` }] }),
}).then(async (res) => {
  if (!res.ok) throw new Error(`agent answered ${res.status}`)
  const answer = (await res.json()).choices[0].message.content
  fs.writeFileSync(done, JSON.stringify({ answer }))
  console.log(`greeter: ${answer}`)
}).catch((e) => { console.error(`hello failed: ${e.message}`); process.exit(1) })
