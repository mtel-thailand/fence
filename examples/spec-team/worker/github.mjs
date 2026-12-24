// GitHub adapters: `tracker` (issues) and `repo` (branches, pull requests, checks).
// Each agent has its own GitHub App, so its work shows its own bot. Only the worker holds the App keys, and it writes for them:
// an agent with a key could forge approvals. Only issues and comments of these Apps are read, so nobody else can give instructions.
import { App } from "octokit"
import { failure } from "./log.mjs"

const MARK = /^<!-- fence (.*?) -->\n?/
// Escaped, so that text from an agent cannot end the comment or start another one.
const mark = (data) => `<!-- fence ${JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->\n`
const read = (text) => { const m = MARK.exec(text ?? ""); return m ? JSON.parse(m[1]) : undefined }
const strip = (text) => (text ?? "").replace(MARK, "")
const cut = (text, n = 20_000) => String(text ?? "").slice(0, n)

/** `apps`: { worker: { id, slug, key }, <agent>: ... }. An agent without an App writes as the worker. */
export function github({ repo: name, columns, apps }) {
  const [owner] = name.split("/")
  const clients = {}
  const slugs = new Set(Object.values(apps).map((a) => a.slug))
  let main

  /** The Octokit client of an agent. It renews tokens and waits when GitHub limits the rate. */
  async function client(by) {
    const role = apps[by] ? by : "worker"
    if (clients[role]) return clients[role]
    const { id, slug, key } = apps[role]
    const app = new App({ appId: id, privateKey: key })
    const installation = await app.octokit.request(`GET /repos/${name}/installation`).catch((e) => {
      throw e.status === 404 ? new Error(`the GitHub App ${slug} is not installed on ${name}`) : e
    })
    const octokit = await app.getInstallationOctokit(installation.data.id)
    // The worker can merge, so its key must not open other repos.
    const { data } = await octokit.request("GET /installation/repositories")
    if (data.total_count !== 1) throw new Error(`the GitHub App ${slug} can reach ${data.total_count} repos. Limit it to ${name}`)
    main ??= (await octokit.request(`GET /repos/${name}`)).data.default_branch
    return (clients[role] = octokit)
  }

  // Queries go in `body`, never in `path`: Octokit changes a query that is part of the path.
  async function call(method, path, body, { missing, by } = {}) {
    const octokit = await client(by)
    try {
      // Only reads are repeated after a server error: a repeated write could create a second comment.
      return (await octokit.request(`${method} ${path}`, { ...body, request: { retries: method === "GET" ? 3 : 0, signal: AbortSignal.timeout(120_000) } })).data
    } catch (e) {
      if (missing && e.status === 404) return
      throw new Error(`GitHub ${method} ${path}: ${e.status ?? ""} ${e.message}`)
    }
  }
  const at = (path) => `/repos/${name}${path}`

  // --- tracker ------------------------------------------------------------------------------

  let board
  const QUERY = `query($o:String!,$r:String!,$a:String){repository(owner:$o,name:$r){issues(first:50,after:$a,states:OPEN,orderBy:{field:CREATED_AT,direction:ASC}){
    pageInfo{hasNextPage endCursor} nodes{number title body author{__typename login} labels(first:10){nodes{name}}
    comments(last:100){nodes{body createdAt author{__typename login}}}}}}}`
  const ours = (x) => x.author?.__typename === "Bot" && slugs.has(x.author.login)

  const tracker = {
    async load() {
      const octokit = await client()
      const issues = []
      for (let after = null; ;) {
        const page = (await octokit.graphql(QUERY, { o: owner, r: name.split("/")[1], a: after })).repository.issues
        issues.push(...page.nodes.filter(ours))
        if (!page.pageInfo.hasNextPage) break
        after = page.pageInfo.endCursor
      }
      const all = issues.map((i) => ({ id: i.number, title: i.title, body: strip(i.body), meta: read(i.body) ?? {}, column: i.labels.nodes.map((l) => l.name).find((l) => columns.includes(l)),
        comments: i.comments.nodes.filter(ours) }))
      const kind = (k) => all.filter((i) => i.meta.kind === k)
      const state = kind("state")[0]
      board = {
        tickets: kind("ticket").map((i) => ({ ...i, log: i.comments.flatMap((c) => { const e = read(c.body); return e ? [{ ...e, at: Date.parse(c.createdAt) }] : [] }) })),
        state: { specs: {}, ...state?.meta.data, id: state?.id }, questions: kind("question"), notices: kind("operator"),
      }
      return board
    },
    async save({ id, ...data }) {
      const issue = { title: "Workflow state. Do not edit or close.", body: `${mark({ kind: "state", data })}The worker stores here which version of each spec it handled.` }
      if (id) await call("PATCH", at(`/issues/${id}`), issue)
      else board.state.id = (await call("POST", at("/issues"), issue)).number
    },
    async create({ title, body, meta, column }, by) {
      return (await call("POST", at("/issues"), { title: cut(title, 200), body: mark({ ...meta, kind: "ticket" }) + cut(body), labels: [column] }, { by })).number
    },
    async edit(t, { title = t.title, body = t.body, meta = t.meta }) {
      Object.assign(t, { title, body, meta })
      await call("PATCH", at(`/issues/${t.id}`), { title: cut(title, 200), body: mark({ ...meta, kind: "ticket" }) + cut(body) })
    },
    async record(t, entry, text, by) {
      if (entry.text) entry = { ...entry, text: cut(entry.text, 4000) }
      await call("POST", at(`/issues/${t.id}/comments`), { body: mark(entry) + cut(text) }, { by })
      t.log.push({ ...entry, at: Date.now() })
    },
    async move(t, column) {
      await call("PUT", at(`/issues/${t.id}/labels`), { labels: [column] })
      t.column = column
    },
    close: (t) => call("PATCH", at(`/issues/${t.id}`), { state: "closed" }),
    async ask(spec, questions, person, by) {
      let issue = board.questions.find((q) => q.meta.spec === spec)
      if (!issue) {
        const body = `${mark({ kind: "question", spec })}The work on \`${spec}\` needs an answer. Update the spec to answer. Comments here are not read.`
        issue = { id: (await call("POST", at("/issues"), { title: `Question about ${spec}`, body }, { by })).number, meta: { spec }, comments: [] }
        board.questions.push(issue)
        if (person) await call("POST", at(`/issues/${issue.id}/assignees`), { assignees: [person] }).catch(() => {}) // a person outside the repo cannot be assigned
      }
      for (const q of questions) {
        const body = mark({ question: true }) + cut(q)
        if (issue.comments.some((c) => c.body === body)) continue
        await call("POST", at(`/issues/${issue.id}/comments`), { body }, { by })
        issue.comments.push({ body })
      }
    },
    async answered(spec) {
      for (const q of board.questions.filter((i) => i.meta.spec === spec)) await call("PATCH", at(`/issues/${q.id}`), { state: "closed" })
      board.questions = board.questions.filter((i) => i.meta.spec !== spec)
    },
    async notice(key, text) {
      if (board.notices.some((n) => n.meta.key === key)) return
      const { number } = await call("POST", at("/issues"), { title: "For the operator: the workflow needs help", body: mark({ kind: "operator", key }) + cut(text) + "\n\nClose this issue when the problem is solved." })
      board.notices.push({ id: number, meta: { key } })
    },
  }

  // --- repo ---------------------------------------------------------------------------------

  const branch = (t) => `fence/${t.id}`
  const content = async (path) => { const f = await call("GET", at(`/contents/${path.split("/").map(encodeURIComponent).join("/")}`), undefined, { missing: true }); return f ? Buffer.from(f.content, "base64").toString() : "" }
  const run = async (sha) => (await call("GET", at(`/commits/${sha}/check-runs`), { check_name: "check", filter: "latest" })).check_runs.find((c) => c.app.slug === "github-actions")

  const repo = {
    branch,
    async specs(folder) {
      const tree = await call("GET", at(`/git/trees/${main}`), { recursive: "1" })
      if (tree.truncated) throw new Error("the repo has too many files to list")
      return Object.fromEntries(tree.tree.filter((f) => f.type === "blob" && f.path.startsWith(`${folder}/`) && f.path.endsWith(".md")).map((f) => [f.path, f.sha]))
    },
    spec: content,
    blob: async (sha) => Buffer.from((await call("GET", at(`/git/blobs/${sha}`))).content, "base64").toString(),
    async author(path) {
      const [commit] = await call("GET", at("/commits"), { per_page: 1, path })
      return commit?.author?.type === "User" ? commit.author.login : undefined
    },
    head: async () => (await call("GET", at(`/commits/${main}`))).sha,

    /** The pull request of a ticket. Opens it when the branch has commits. */
    async pull(t, by) {
      const all = await call("GET", at("/pulls"), { state: "all", head: `${owner}:${branch(t)}` })
      let pull = all.find((p) => p.state === "open")
      if (!pull) {
        const diff = await call("GET", at(`/compare/${main}...${encodeURIComponent(branch(t))}`), undefined, { missing: true })
        const merged = all.find((p) => p.merged_at)
        if (merged) return { merged: true, sha: merged.head.sha }
        if (!diff?.ahead_by) return
        pull = await call("POST", at("/pulls"), { title: t.title, head: branch(t), base: main, body: `Ticket #${t.id}` }, { by })
      }
      const [detail, diff] = await Promise.all([call("GET", at(`/pulls/${pull.number}`)), call("GET", at(`/compare/${main}...${pull.head.sha}`))])
      return { id: pull.number, sha: pull.head.sha, conflict: detail.mergeable === null ? undefined : !detail.mergeable, behind: diff.behind_by > 0 }
    },
    /** passed, failed or pending. With `retry`, a failed run gets one more attempt. */
    async check(sha, { retry } = {}) {
      const c = await run(sha)
      if (c?.status !== "completed") return "pending"
      if (c.conclusion === "success") return "passed"
      if (retry) {
        const id = /runs\/(\d+)/.exec(c.details_url)?.[1]
        if (id && (await call("GET", at(`/actions/runs/${id}`))).run_attempt < 2) { await call("POST", at(`/actions/runs/${id}/rerun-failed-jobs`)); return "pending" }
      }
      return "failed"
    },
    async checkLog(sha) {
      const id = /job\/(\d+)/.exec((await run(sha))?.details_url)?.[1]
      const text = id ? await call("GET", at(`/actions/jobs/${id}/logs`), undefined).catch((e) => e.message) : ""
      return failure(text)
    },
    /** True for a merge of the default branch that GitHub made and signed for this App. A deploy key cannot create one. */
    async isOwnUpdate(sha, approved) {
      const c = await call("GET", at(`/commits/${sha}`))
      return c.parents.length === 2 && c.parents[0].sha === approved && c.author?.login === `${apps.worker.slug}[bot]` && c.commit.verification.verified
    },
    /** Shows the decision on the pull request. The approval that counts is in the ticket log. */
    review: (pull, ok, text, by) => call("POST", at(`/pulls/${pull.id}/reviews`), { commit_id: pull.sha, event: ok ? "APPROVE" : "REQUEST_CHANGES", body: cut(text) }, { by }),
    update: (pull) => call("PUT", at(`/pulls/${pull.id}/update-branch`), { expected_head_sha: pull.sha }),
    merge: (pull, t) => call("PUT", at(`/pulls/${pull.id}/merge`), { sha: pull.sha, merge_method: "squash", commit_title: `${t.title} (#${pull.id})`, commit_message: `Ticket #${t.id}, spec ${t.meta.spec}` }),
    async discard(t) {
      for (const p of await call("GET", at("/pulls"), { state: "open", head: `${owner}:${branch(t)}` })) await call("PATCH", at(`/pulls/${p.number}`), { state: "closed" })
      await call("DELETE", at(`/git/refs/heads/${branch(t)}`)).catch(() => {}) // the branch may not exist
    },
  }
  return { tracker, repo }
}
