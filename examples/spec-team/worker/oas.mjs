// Calls OAS agents. A streamed turn continues in OAS after the caller disconnects, so only the start is awaited.
export const oas = (key) => {
  const call = (agent, path, init = {}) =>
    fetch(`${agent.endpoint}${path}`, { ...init, signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...init.headers } })
  const ok = async (res) => { if (!res.ok) throw new Error(`agent answered ${res.status}: ${(await res.text()).slice(0, 200)}`); return res }
  return {
    async turn(agent, id) {
      const res = await call(agent, `/turns/${id}`)
      if (res.status === 404) return void (await res.body?.cancel())
      return (await (await ok(res)).json()).turn
    },
    async busy(agent) {
      const { data } = await (await ok(await call(agent, "/turns?limit=20"))).json()
      return data.some((t) => t.status === "running")
    },
    async start(agent, id, session, message) {
      const res = await call(agent, "/chat/completions", {
        method: "POST", headers: { "x-turn-id": id, "x-session-key": session },
        body: JSON.stringify({ stream: true, messages: [{ role: "user", content: message }] }),
      })
      if (res.status !== 409) await ok(res) // 409: this turn already exists
      await res.body?.cancel()
    },
  }
}
