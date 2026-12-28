import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { PolicyStore, SecretRequests, ToolEnv, Vault } from "oc-secure-kit"
import plugin, { createPlugin, parseOptions, PLUGIN_ID } from "./index.js"
import { CLIENT_ID, CLIENT_SECRET, startFakeGoogle, type FakeGoogle } from "./testgoogle.js"

const dirs: string[] = []
let fake: FakeGoogle
/** The plugin's own rclone and restic, installed once per tools version and shared by the test runs. */
const TOOLS_DIR = fileURLToPath(new URL("../.local/test-tools/", import.meta.url))
before(async () => {
  await new ToolEnv({ plugin: "oc-google", manifestDir: fileURLToPath(new URL("../tools/", import.meta.url)), dir: TOOLS_DIR }).ensure(line => console.log(line))
  fake = await startFakeGoogle()
})
after(async () => { await fake.stop(); await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) })

type Effect = "allow" | "ask" | "deny"
type Tool = { name: string; description: string; execute: (input: unknown, context: unknown) => Promise<{ content: string }> }

async function host(reply: "approve" | "reject" = "approve", options: Record<string, unknown> = {}) {
  fake.reset()
  const dir = await mkdtemp(join(tmpdir(), "ocg-"))
  dirs.push(dir)
  const hooks = { evaluate: [] as any[], before: [] as any[], after: [] as any[], shell: [] as any[] }
  const transforms: ((editor: any) => void)[] = []
  const tools = new Map<string, Tool>()
  const skills: { id: string; content: string }[] = []
  const prompts: { action: string; metadata?: Record<string, unknown> }[] = []
  let rpc: any
  const registration = (list: unknown[], item: unknown) => { list.push(item); return { dispose: async () => { const i = list.indexOf(item); if (i >= 0) list.splice(i, 1) } } }
  const rebuild = () => { tools.clear(); for (const transform of transforms) transform({ add: (tool: Tool) => tools.set(tool.name, tool) }) }
  const ctx = {
    options: { dataDirectory: dir, toolsDirectory: TOOLS_DIR, authUrl: fake.authUrl, tokenUrl: fake.tokenUrl, revokeUrl: fake.revokeUrl, apiBase: fake.apiBase, ...options },
    session: { get: async () => ({ parentID: undefined, location: { directory: dir } }), hook: async () => ({ dispose: async () => {} }) },
    permission: {
      hook: async (_: string, callback: any) => registration(hooks.evaluate, callback),
      assert: async (input: any) => {
        const event = { ...input, effect: "allow" as Effect }
        for (const hook of hooks.evaluate) await hook(event)
        if (event.effect === "deny") throw new Error(event.message ?? "denied")
        if (event.effect === "ask") { prompts.push({ action: input.action, metadata: input.metadata }); if (reply === "reject") throw new Error("rejected by user") }
      },
    },
    tool: {
      transform: async (callback: any) => { transforms.push(callback); rebuild(); return { dispose: async () => { transforms.splice(transforms.indexOf(callback), 1); rebuild() } } },
      reload: async () => rebuild(),
      hook: async (name: string, callback: any) => registration(name === "execute.before" ? hooks.before : hooks.after, callback),
    },
    shell: { hook: async (_: string, callback: any) => registration(hooks.shell, callback) },
    skill: { transform: async (callback: any) => { callback({ add: (skill: any) => skills.push(skill) }); return { dispose: async () => { skills.length = 0 } } } },
    event: { subscribe: () => (async function* () {})() },
    agent: { list: async () => ({ data: [{ id: "build", name: "build", mode: "primary", hidden: false }] }) },
    rpc: { register: async (_: unknown, handlers: any) => { rpc = handlers; return { dispose: async () => { rpc = undefined } } } },
  }
  const cleanup = await createPlugin().setup(ctx as unknown as Plugin.Context) as () => Promise<void>
  let n = 0
  /** Calls a tool the way OpenCode does, including the redaction hook; returns parsed JSON or text. */
  const raw = async (name: string, input: unknown, agent = "build") => {
    const tool = tools.get(name)
    if (!tool) throw new Error(`no tool ${name}`)
    const c = { sessionID: "s", agent, messageID: "m", id: `c${++n}`, signal: new AbortController().signal, progress: async () => {} }
    let event: any
    try { event = { tool: name, id: c.id, input, status: "completed", result: await tool.execute(input, c) } }
    catch (error) { event = { tool: name, id: c.id, input, status: "error", error } }
    for (const hook of hooks.after) await hook(event)
    if (event.status === "error") throw event.error
    return event.result.content as string
  }
  const call = async (name: string, input: unknown, agent = "build") => { const text = await raw(name, input, agent); try { return JSON.parse(text) } catch { return text } }
  /** The user enters the secret in the GUI. */
  const enterSecret = (id = "personal") => rpc.setSecret({ id, secret: CLIENT_SECRET })
  const signIn = async (id = "personal", input: Record<string, unknown> = {}, approve: { as?: string; deny?: boolean } = {}) => {
    await call("google_account_upsert", { id, clientId: CLIENT_ID, email: "pat@example.com", ...input })
    await enterSecret(id)
    const started = await call("google_signin", { account: id })
    await fake.approve(/(http\S+\/o\/oauth2\/v2\/auth\?\S+?)(\s|$)/.exec(started.tellUser)![1]!, approve)
    for (let i = 0; i < 100; i++) { const list = await call("google_list", {}); const account = list.accounts.find((a: { id: string }) => a.id === id); if (account.signedInAs || account.signInFailed) return account; await new Promise(r => setTimeout(r, 30)) }
    throw new Error("sign-in did not settle")
  }
  /** Runs a command through the native shell path: execute.before, shell create.before, a real sh, execute.after. */
  const shell = async (command: string, env: Record<string, string> = {}) => {
    const c = { sessionID: "s", agent: "build", messageID: "m", id: `c${++n}` }
    const input = { command, description: "test" }
    for (const hook of hooks.before) await hook({ tool: "shell", ...c, input })
    const create = { command, cwd: dir, timeout: 60_000, shell: "/bin/sh", env: {} as Record<string, string | undefined> }
    for (const hook of hooks.shell) await hook(create)
    const { exit, output } = await new Promise<{ exit: number; output: string }>((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", command], { cwd: dir, env: { ...process.env, ...env, ...create.env } as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] })
      let output = ""
      child.stdout.on("data", chunk => { output += chunk }); child.stderr.on("data", chunk => { output += chunk })
      child.on("error", reject)
      child.on("close", code => resolve({ exit: code ?? -1, output }))
    })
    const event: any = { tool: "shell", id: c.id, input, status: "completed", result: { output: { exitCode: exit, wallTimeSeconds: 0.01, output }, content: [{ type: "text", text: output }], metadata: { status: "completed", truncated: false, exit } } }
    for (const hook of hooks.after) await hook(event)
    return { exit, text: event.result.content[0].text as string, env: create.env }
  }
  return { dir, tools, skills, prompts, raw, call, shell, signIn, enterSecret, cleanup, rpc: () => rpc, policy: () => PolicyStore.open(dir), vault: () => Vault.open({ dir, plugin: PLUGIN_ID }), requests: () => SecretRequests.open(dir) }
}

test("identity, tools, skill, and safe failure", async () => {
  assert.equal(plugin.id, PLUGIN_ID)
  const h = await host()
  assert.equal(h.tools.size, 13)
  assert.equal(h.skills[0]!.id, "google")
  assert.match(h.skills[0]!.content, /write backwards/i)
  assert.match(h.tools.get("google_list")!.description, /No Google accounts are configured yet/)
  await h.cleanup()
  assert.equal(h.tools.size, 0)
  const broken = await host("approve", { apiBase: "ftp://x" })
  assert.equal(broken.tools.size, 0)
  assert.throws(() => parseOptions({ tokenUrl: 1 }), /string/)
})

test("setup: client ID, secret requested and entered outside the chat, browser sign-in with PKCE on 127.0.0.1", async () => {
  const h = await host()
  const created = await h.call("google_account_upsert", { id: "personal", email: "pat@example.com" })
  assert.match(created.next, /Desktop app OAuth client/)
  await assert.rejects(h.call("google_account_upsert", { id: "personal", clientSecret: CLIENT_SECRET }), /additional|Unknown|not allowed|clientSecret/)
  await assert.rejects(h.call("google_request_secret", { account: "personal" }), /Set the client ID first/)
  const withClient = await h.call("google_account_upsert", { id: "personal", clientId: CLIENT_ID })
  assert.equal(withClient.clientSecret, "unset")
  assert.match(withClient.next, /google_request_secret/)
  await assert.rejects(h.call("google_signin", { account: "personal" }), /client secret for personal is not entered yet/)

  const asked = await h.call("google_request_secret", { account: "personal", purpose: "to sign in to Drive" })
  assert.equal(asked.status, "unset")
  assert.match(asked.tellUser, /Settings → Google.*pixi run secret-set personal/)
  const state = await h.rpc().state({})
  assert.deepEqual(state.requests.map((r: { entity: string; label: string; purpose: string }) => [r.entity, r.label, r.purpose]), [["personal", "client secret for personal", "to sign in to Drive"]])
  assert.match(state.setup.join(" "), /auth\/overview\/personal.*Desktop app/)
  assert.equal(state.links.apis.length, 5)
  await assert.rejects(h.rpc().setSecret({ id: "personal", secret: "short" }), /does not look like/)
  await h.enterSecret()
  assert.deepEqual((await h.rpc().state({})).requests, [], "the request is cleared once the secret is set")
  assert.equal((await h.call("google_list", {})).accounts[0].clientSecret, "set")

  const started = await h.call("google_signin", { account: "personal" })
  assert.equal(started.status, "waiting")
  await fake.approve(/(http\S+\/o\/oauth2\/v2\/auth\?\S+?)(\s|$)/.exec(started.tellUser)![1]!)
  const query = fake.lastAuthorize!
  assert.equal(query.get("code_challenge_method"), "S256")
  assert.equal(query.get("access_type"), "offline")
  assert.equal(query.get("prompt"), "consent")
  assert.equal(query.get("include_granted_scopes"), null)
  assert.equal(query.get("login_hint"), "pat@example.com")
  assert.match(query.get("redirect_uri")!, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.match(query.get("scope")!, /auth\/drive .*auth\/documents/)
  let account: any
  for (let i = 0; i < 100 && !account?.signedInAs; i++) { account = (await h.call("google_list", {})).accounts[0]; await new Promise(r => setTimeout(r, 30)) }
  assert.equal(account.signedInAs, "Pat Lee <pat@example.com>")
  assert.ok(account.grantedScopes.includes("https://www.googleapis.com/auth/drive"))
  assert.deepEqual(account.youMay, { read: "allow", write: "allow", share: "ask", delete: "ask", overwrite: "ask" })
  await new Promise(r => setTimeout(r, 30))
  assert.match(h.tools.get("google_list")!.description, /personal: Pat Lee <pat@example\.com>/)
  assert.doesNotMatch(h.tools.get("google_list")!.description, /GB/, "storage stays out of the tool description (it would break every session's prompt cache)")
})

test("sign-in errors: Personal-mode creator mismatch and access denied are explained", async () => {
  const h = await host()
  const mismatch = await h.signIn("personal", {}, { as: "other@example.com" })
  assert.match(mismatch.signInFailed, /only the Google account that created it can sign in/)
  const denied = await h.signIn("personal", {}, { deny: true })
  assert.match(denied.signInFailed, /declined/)
})

test("API calls: reads and edits run; sharing and permanent deletes ask; trash is an edit; batchUpdate edits a Doc", async () => {
  const h = await host()
  await h.signIn()
  const list = await h.call("google_api", { api: "drive", path: "files", query: { q: "name contains 'plan' and trashed = false", fields: "files(id,name,mimeType)", pageSize: 10 } })
  assert.deepEqual(list.files.map((f: { id: string }) => f.id), ["f-doc"])
  assert.ok(fake.requests.some(r => r.path.includes("q=name contains 'plan' and trashed = false")), "query passed through")
  await h.call("google_api", { path: "/drive/v3/files/f-report", method: "PATCH", query: { addParents: "f-folder", removeParents: "root" } })
  assert.deepEqual(fake.files.get("f-report")!.parents, ["f-folder"])
  await h.call("google_api", { api: "drive", path: "files/f-report", method: "PATCH", body: { trashed: true } })
  const edit = await h.call("google_api", { api: "docs", method: "POST", path: "documents/f-doc:batchUpdate", body: { requests: [{ replaceAllText: { containsText: { text: "Ship it", matchCase: true }, replaceText: "Shipped" } }] } })
  assert.equal(edit.writeControl.requiredRevisionId, "rev-2")
  assert.equal(fake.docEdits.at(-1)!.documentId, "f-doc")
  const doc = await h.call("google_api", { path: "/v1/documents/f-doc" })
  assert.equal(doc.title, "Plan")
  await h.call("google_api", { api: "sheets", method: "PUT", path: "spreadsheets/f-sheet/values/Sheet1!A1:B2", query: { valueInputOption: "USER_ENTERED" }, body: { values: [["a", "b"], ["c", "=1+2"]] } })
  assert.deepEqual((await h.call("google_api", { api: "sheets", path: "spreadsheets/f-sheet/values/Sheet1!A1:B2" })).values, [["a", "b"], ["c", "=1+2"]])
  await h.call("google_api", { api: "slides", method: "POST", path: "presentations/p1:batchUpdate", body: { requests: [{ createSlide: { slideLayoutReference: { predefinedLayout: "TITLE_AND_BODY" } } }] } })
  assert.deepEqual(h.prompts, [], "reading, editing, moving and trashing do not ask")

  await h.call("google_api", { api: "drive", method: "POST", path: "files/f-doc/permissions", query: { sendNotificationEmail: false }, body: { type: "user", role: "reader", emailAddress: "sam@example.com" } })
  await h.call("google_api", { api: "drive", method: "DELETE", path: "files/f-sheet" })
  await h.call("google_api", { api: "drive", method: "DELETE", path: "files/trash" })
  assert.deepEqual((h.prompts as { action: string }[]).map(p => p.action), ["oc-google.share", "oc-google.delete", "oc-google.delete"])
  assert.match(String((h.prompts as { metadata?: Record<string, unknown> }[])[0]!.metadata?.request), /POST drive \/drive\/v3\/files\/f-doc\/permissions\?sendNotificationEmail=false/)
  assert.equal(fake.permissions.at(-1)!.fileId, "f-doc")
  assert.ok(!fake.files.has("f-report") && !fake.files.has("f-sheet"))

  const rejecting = await host("reject")
  await rejecting.signIn()
  const before = fake.permissions.length
  await assert.rejects(rejecting.call("google_api", { api: "drive", method: "POST", path: "files/f-doc/permissions", query: { transferOwnership: true }, body: { type: "user", role: "owner", emailAddress: "sam@example.com" } }), /rejected by user/)
  assert.equal(fake.permissions.length, before, "nothing shared when rejected")
  await (await h.policy()).setCells([{ entity: "personal", row: { agent: "plan" }, capability: "write", effect: "deny" }])
  await assert.rejects(h.call("google_api", { api: "docs", method: "POST", path: "documents/f-doc:batchUpdate", body: { requests: [] } }, "plan"), /Denied by the oc-google permissions table \(write on personal\)/)
  const activity = await h.call("google_api", { api: "activity", method: "POST", path: "activity:query", body: { itemName: "items/f-9", pageSize: 5 } })
  assert.equal(activity.activities[0].targets[0].driveItem.name, "items/f-9")
  await assert.rejects(h.call("google_api", { path: "https://evil.example/drive/v3/files" }), /Only Google Drive, Docs, Sheets, Slides and Drive Activity API URLs/)
  await assert.rejects(h.call("google_api", { path: "files" }), /Cannot tell which API/)
  await assert.rejects(h.call("google_api", { api: "drive", path: "files", headers: { Authorization: "x" } }), /not allowed/)
  await assert.rejects(h.call("google_api", { api: "drive", path: "files/nope" }), /404 notFound: File not found/)
})

test("an API that is not enabled is explained with a link to enable it", async () => {
  const h = await host()
  await h.signIn()
  fake.disabled.add("docs")
  try { await assert.rejects(h.call("google_api", { api: "docs", path: "documents/f-doc" }), /Google Docs API is not enabled.*https:\/\/console\.cloud\.google\.com\/apis\/library\/docs\.googleapis\.com\?project=123456789012/s) }
  finally { fake.disabled.delete("docs") }
})

test("tokens refresh transparently; the refresh token is kept when Google does not send a new one", async () => {
  const h = await host()
  await h.signIn()
  const vault = await h.vault()
  const refresh = await vault.get("personal", "refresh-token")
  const access = await vault.get("personal", "access-token")
  fake.expireTokens()
  assert.equal((await h.call("google_api", { api: "drive", path: "about", query: { fields: "user" } })).user.displayName, "Pat Lee")
  assert.notEqual(await vault.get("personal", "access-token"), access)
  assert.equal(await vault.get("personal", "refresh-token"), refresh)
})

test("downloads: binary as is, Google files exported (default docx, md, csv), into a folder, 10 MB export limit", async () => {
  const h = await host()
  await h.signIn()
  const pdf = await h.call("google_download", { fileId: "f-report", to: "out/" })
  assert.equal(pdf.saved, join(h.dir, "out", "Q3 report.pdf"))
  assert.equal(await readFile(pdf.saved, "utf8"), "%PDF-fake Q3\n")
  const md = await h.call("google_download", { fileId: "f-doc", format: "md", to: "plan.md" })
  assert.equal(md.exportedAs, "text/markdown")
  assert.equal(await readFile(join(h.dir, "plan.md"), "utf8"), "# Plan\n\nShip it.\n")
  const docx = await h.call("google_download", { fileId: "f-doc", to: "out/" })
  assert.equal(docx.saved, join(h.dir, "out", "Plan.docx"))
  assert.match(await readFile(docx.saved, "utf8"), /wordprocessingml/)
  const csv = await h.call("google_download", { fileId: "f-sheet", format: "csv", to: join(h.dir, "budget.csv") })
  assert.equal(csv.bytes, 20)
  const raw = await h.call("google_download", { path: "/drive/v3/files/f-report?alt=media", to: "raw.pdf" })
  assert.equal(raw.bytes, 13)
  await assert.rejects(h.call("google_download", { fileId: "f-folder", to: "x/" }), /is a folder, not a file/)
  await assert.rejects(h.call("google_download", { fileId: "f-report", format: "md", to: "x" }), /regular file/)
  await assert.rejects(h.call("google_download", { fileId: "f-sheet", format: "pptx", to: "x" }), /exports as xlsx/)
  fake.files.set("f-huge", { id: "f-huge", name: "Huge", mimeType: "application/vnd.google-apps.document", parents: ["root"], content: Buffer.alloc(0) })
  await assert.rejects(h.call("google_download", { fileId: "f-huge", format: "pdf", to: "huge.pdf" }), /limited to 10 MB/)
  assert.deepEqual(h.prompts, [])
})

test("uploads: multipart below 5 MB, resumable in 256 KiB-multiple chunks above, convert, replace content", async () => {
  const h = await host()
  await h.signIn()
  await writeFile(join(h.dir, "notes.md"), "# Notes\n\nhello\n")
  const small = await h.call("google_upload", { from: "notes.md", parents: ["f-folder"], convert: "document" })
  const created = fake.files.get(small.uploaded.id)!
  assert.equal(created.name, "notes.md")
  assert.equal(created.mimeType, "application/vnd.google-apps.document")
  assert.deepEqual(created.parents, ["f-folder"])
  assert.equal(created.content.toString(), "# Notes\n\nhello\n")
  assert.ok(fake.requests.some(r => r.path.startsWith("/upload/drive/v3/files?uploadType=multipart")))

  const big = Buffer.alloc(9 * 1024 * 1024 + 123)
  for (let i = 0; i < big.length; i++) big[i] = i % 251
  await writeFile(join(h.dir, "big.bin"), big)
  const large = await h.call("google_upload", { from: "big.bin", name: "Data.bin" })
  const stored = fake.files.get(large.uploaded.id)!
  assert.equal(stored.name, "Data.bin")
  assert.ok(stored.content.equals(big), "resumable upload reassembled")
  assert.ok(fake.chunks.length >= 2 && fake.chunks.slice(0, -1).every(size => size % (256 * 1024) === 0), `chunks ${fake.chunks}`)

  await writeFile(join(h.dir, "v2.md"), "# Notes v2\n")
  const replaced = await h.call("google_upload", { from: "v2.md", fileId: small.uploaded.id })
  assert.equal(replaced.uploaded.id, small.uploaded.id)
  assert.equal(fake.files.get(small.uploaded.id)!.content.toString(), "# Notes v2\n")
  assert.equal(fake.files.get(small.uploaded.id)!.name, "notes.md", "replacing keeps the name")
  fake.chunks.length = 0
  const bigReplace = await h.call("google_upload", { from: "big.bin", fileId: large.uploaded.id })
  assert.equal(bigReplace.uploaded.id, large.uploaded.id)
  assert.ok(fake.chunks.length >= 2)
  await assert.rejects(h.call("google_upload", { from: "v2.md", fileId: "x", parents: ["y"] }), /parents applies to new files/)
  assert.deepEqual(h.prompts, [], "uploads are edits")
})

test("secrets never reach the agent: tokens and the client secret are redacted from any tool output", async () => {
  const h = await host()
  await h.signIn()
  const vault = await h.vault()
  const values = [CLIENT_SECRET, (await vault.get("personal", "access-token"))!, (await vault.get("personal", "refresh-token"))!]
  const outputs = [await h.raw("google_list", {}), await h.raw("google_refresh", {}), await h.raw("google_account_upsert", { id: "personal", label: "Home" })]
  // A file whose content happens to contain the secret is masked too.
  fake.files.set("f-leak", { id: "f-leak", name: "leak", mimeType: "application/vnd.google-apps.document", parents: ["root"], content: Buffer.from(`secret ${CLIENT_SECRET} token ${values[1]}`) })
  outputs.push(await h.raw("google_api", { api: "drive", path: "files/f-leak/export", query: { mimeType: "text/plain" } }))
  for (const output of outputs) for (const value of values) assert.ok(!output.includes(value), "a secret leaked")
  assert.match(outputs.at(-1)!, /\[REDACTED:personal\/client-secret\].*\[REDACTED:personal\/access-token\]/)
  const state = JSON.stringify(await h.rpc().state({}))
  for (const value of values) assert.ok(!state.includes(value), "a secret reached the GUI state")
})

test("account changes: new client ID drops the secret and sign-in; read preset; remove revokes and asks", async () => {
  const h = await host()
  await h.signIn()
  await h.rpc().updateAccount({ id: "personal", preset: "read" })
  let view = (await h.rpc().state({})).accounts[0]
  assert.equal(view.signedIn, false, "changing access requires signing in again")
  assert.equal(view.clientSecret, "set", "the client secret is kept")
  assert.ok(view.requested.includes("https://www.googleapis.com/auth/drive.readonly"))
  await h.call("google_account_upsert", { id: "personal", clientId: "999999999999-otherclient0123.apps.googleusercontent.com" })
  view = (await h.rpc().state({})).accounts[0]
  assert.equal(view.clientSecret, "unset", "a new client needs its own secret")

  const other = await host()
  await other.signIn()
  const refresh = await (await other.vault()).get("personal", "refresh-token")
  await other.call("google_account_remove", { account: "personal" })
  assert.deepEqual(other.prompts.map(p => p.action), ["oc-google.remove"])
  assert.ok(fake.revoked.includes(refresh!), "the grant was revoked at Google")
  assert.equal((await (await other.vault()).list("personal")).length, 0)
  assert.equal((await other.call("google_list", {})).accounts.length, 0)
})

test("GUI admin: create with secret, export and import keep the sign-in, dismiss a request", async () => {
  const h = await host()
  await h.rpc().createAccount({ id: "home", clientId: CLIENT_ID, email: "pat@example.com" })
  await h.call("google_request_secret", { account: "home" })
  const request = (await h.rpc().state({})).requests[0]
  await h.rpc().dismissRequest({ id: request.id })
  assert.deepEqual((await h.rpc().state({})).requests, [])
  await h.rpc().setSecret({ id: "home", secret: CLIENT_SECRET })
  const started = await h.rpc().signIn({ id: "home" })
  await fake.approve(started.url)
  for (let i = 0; i < 100 && !(await h.rpc().state({})).accounts[0].who; i++) await new Promise(r => setTimeout(r, 30))
  const state = await h.rpc().state({ sessionID: "s" })
  assert.equal(state.accounts[0].who, "Pat Lee")
  await h.rpc().setCells({ changes: [{ entity: "home", capability: "share", effect: "deny", agent: "*" }] })
  const exported = await h.rpc().exportBundle({ passphrase: "export passphrase 1" })
  const bundleDir = await mkdtemp(join(tmpdir(), "bundle-"))
  const bundlePath = join(bundleDir, exported.name)
  await writeFile(bundlePath, exported.content)
  assert.ok(!exported.content.includes(CLIENT_SECRET))
  const other = await host()
  await other.rpc().applyImport({ path: bundlePath, passphrase: "export passphrase 1", mode: "merge" })
  await rm(bundleDir, { recursive: true, force: true })
  assert.equal((await other.call("google_api", { api: "drive", path: "about", query: { fields: "user" } })).user.emailAddress, "pat@example.com", "the imported sign-in works")
  assert.equal((await other.rpc().state({})).cells.home["*"].share, "deny")
  await assert.rejects(other.call("google_api", { api: "drive", method: "POST", path: "files/f-doc/permissions", body: { type: "anyone", role: "reader" } }), /Denied by the oc-google permissions table \(share on home\)/)
  await other.rpc().signOut({ id: "home" })
  assert.equal((await other.rpc().state({})).accounts[0].signedIn, false)
})

test("rclone: the gdrive: remote gets the signed-in account (env only, masked); deletes and links ask; other commands untouched", async () => {
  const h = await host("reject")
  await h.signIn()
  const home = join(h.dir, "home")
  await mkdir(home, { recursive: true })
  const env = { HOME: home }
  const conf = join(home, "rclone.conf")
  const previous = process.env.RCLONE_CONFIG
  process.env.RCLONE_CONFIG = conf
  after(() => { if (previous === undefined) delete process.env.RCLONE_CONFIG; else process.env.RCLONE_CONFIG = previous })
  const listed = await h.shell('rclone lsd gdrive: 2>/dev/null; echo "type=$RCLONE_CONFIG_GDRIVE_TYPE id=$RCLONE_CONFIG_GDRIVE_CLIENT_ID"; echo "$RCLONE_CONFIG_GDRIVE_TOKEN"; echo "$RCLONE_CONFIG_GDRIVE_CLIENT_SECRET"', env)
  assert.equal(listed.env.RCLONE_CONFIG_GDRIVE_TYPE, "drive")
  assert.equal(listed.env.RCLONE_CONFIG_GDRIVE_SCOPE, "drive")
  const token = JSON.parse(listed.env.RCLONE_CONFIG_GDRIVE_TOKEN!)
  assert.match(token.access_token, /^ya29\./)
  assert.match(token.refresh_token, /^1\/\//)
  assert.ok(Date.parse(token.expiry) > Date.now())
  assert.match(listed.text, new RegExp(`type=drive id=${CLIENT_ID.replace(/\./g, "\\.")}`))
  assert.ok(!listed.text.includes(token.access_token) && !listed.text.includes(token.refresh_token) && !listed.text.includes(CLIENT_SECRET), "tokens and the client secret are masked in the output")
  assert.equal(h.prompts.length, 0, "reads and uploads do not ask")
  assert.equal((await h.shell("pixi exec --spec rclone rclone copy ./a gdrive:backup 2>/dev/null; true", env)).env.RCLONE_CONFIG_GDRIVE_TYPE, "drive")
  assert.equal(h.prompts.length, 0)

  assert.equal((await h.shell("ls; rclone lsd other: 2>/dev/null; true", env)).env.RCLONE_CONFIG_GDRIVE_TYPE, undefined, "commands without gdrive: are untouched")

  const purge = await h.shell("rclone purge gdrive:old 2>/dev/null; true", env)
  assert.equal(h.prompts.length, 1, "a permanent delete asks")
  assert.equal(purge.env.RCLONE_CONFIG_GDRIVE_TYPE, undefined, "rejected: nothing supplied")
  assert.match(purge.text, /delete on personal: not granted/)
  await h.shell("rclone link gdrive:report.pdf 2>/dev/null; true", env)
  assert.equal(h.prompts.length, 2, "a public link asks (share)")

  const login = await h.shell("rclone config reconnect gdrive: 2>/dev/null; true", env)
  assert.match(login.text, /No rclone login is needed/)

  await writeFile(conf, "[gdrive]\ntype = drive\n")
  const own = await h.shell("rclone lsd gdrive: 2>/dev/null; true", env)
  assert.equal(own.env.RCLONE_CONFIG_GDRIVE_TYPE, undefined, "the user's own [gdrive] remote wins")
  assert.match(own.text, /defines \[gdrive\]/)
  await h.cleanup()
})

/** A signed-in host whose backups go to a local folder instead of Drive, and a folder to back up. */
async function backupHost(reply: "approve" | "reject" = "approve", drive?: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ocg-backup-")))
  dirs.push(root)
  const h = await host(reply, { backupFolder: drive ?? join(root, "drive") })
  await mkdir(drive ?? join(root, "drive"), { recursive: true })
  await h.call("google_account_upsert", { id: "personal", clientId: CLIENT_ID })
  const source = join(root, "work")
  await mkdir(join(source, "sub", "empty"), { recursive: true })
  await mkdir(join(source, "node_modules", "x"), { recursive: true })
  await writeFile(join(source, "node_modules", "x", "i.js"), "1")
  await writeFile(join(source, "a.txt"), "one")
  await writeFile(join(source, "gone.txt"), "will be deleted")
  await writeFile(join(source, "sub", "b ü'q [1].txt"), "bee")
  await writeFile(join(source, "run.sh"), "#!/bin/sh\n")
  await chmod(join(source, "run.sh"), 0o750)
  await symlink("a.txt", join(source, "link"))
  return { ...h, root, source, drive: drive ?? join(root, "drive") }
}
const names = async (folder: string) => (await readdir(folder, { recursive: true })).sort()
const ALL = ["a.txt", "gone.txt", "link", "run.sh", "sub", "sub/b ü'q [1].txt", "sub/empty"]

for (const style of ["mirror", "encrypted"] as const) test(`backup (${style}): every state is restorable, nothing is overwritten without asking, old states can go`, async () => {
  const h = await backupHost()
  const { source, root } = h
  await assert.rejects(h.call("google_backup", { source }), /Choose style/)
  const first = await h.call("google_backup", { source, style })
  assert.equal(first.status, "ok", JSON.stringify(first))
  assert.equal(first.added, style === "mirror" ? 5 : 4)
  assert.equal(!!first.tellUser, style === "encrypted", "the user is asked to keep a copy of the key")
  await writeFile(join(source, "a.txt"), "two!")
  await rm(join(source, "gone.txt"))
  await writeFile(join(source, "new.txt"), "new")
  const second = await h.call("google_backup", { source })
  assert.deepEqual([second.status, second.changed, second.style], ["ok", 1, style])
  await writeFile(join(source, "a.txt"), "three")
  const third = await h.call("google_backup", { source })
  assert.equal(third.changed, 1)

  const listed = await h.call("google_backup_list", { name: "work" })
  assert.equal(listed.snapshots.length, 3)
  const [newest, middle, oldest] = listed.snapshots.map((item: { id: string }) => item.id)
  assert.equal((await h.call("google_backup_list", {})).backups[0].last.id, newest)

  const preview = await h.call("google_restore", { name: "work", snapshot: oldest })
  assert.match(preview.next, /Nothing was restored/)
  await assert.rejects(lstat(preview.preview.to), /ENOENT/)
  const back = async (snapshot: string, to: string, more = {}) => h.call("google_restore", { name: "work", snapshot, to, apply: true, ...more })
  await back(oldest, join(root, "r1"))
  assert.deepEqual(await names(join(root, "r1")), ALL)
  assert.equal(await readFile(join(root, "r1", "a.txt"), "utf8"), "one")
  assert.equal((await stat(join(root, "r1", "run.sh"))).mode & 0o777, 0o750)
  assert.ok((await lstat(join(root, "r1", "link"))).isSymbolicLink())
  await back(middle, join(root, "r2"))
  assert.equal(await readFile(join(root, "r2", "a.txt"), "utf8"), "two!")
  assert.ok(!(await names(join(root, "r2"))).includes("gone.txt"))
  await back(oldest, join(root, "r3"), { path: "sub" })
  assert.deepEqual(await names(join(root, "r3")), ["sub", "sub/b ü'q [1].txt", "sub/empty"])

  h.prompts.length = 0
  const over = await back(oldest, source)
  assert.deepEqual(h.prompts.map(prompt => prompt.action.split(/[.:]/).at(-1)).filter(action => /overwrite/.test(action!)).length, 1, JSON.stringify(h.prompts))
  assert.equal(await readFile(join(source, "a.txt"), "utf8"), "one")
  assert.equal(await readFile(join(source, "new.txt"), "utf8"), "new", "files that are not in the backup stay")
  assert.equal(await readFile(join(over.replacedFilesKeptIn, "a.txt"), "utf8"), "three")

  assert.equal((await h.call("google_backup_prune", { name: "work", keepLast: 2 })).preview.removeCount, 1)
  const pruned = await h.call("google_backup_prune", { name: "work", keepLast: 2, apply: true })
  assert.deepEqual(pruned.removed, [oldest])
  await assert.rejects(back(oldest, join(root, "r4")), /No backup/)
  await back(middle, join(root, "r5"))
  assert.equal(await readFile(join(root, "r5", "a.txt"), "utf8"), "two!", "a kept state is whole after a prune")
  assert.deepEqual((await readdir(root)).filter(name => /restoring/.test(name)), [], "no staging folders are left")
  await h.cleanup()
})

test("backup: refusals that protect existing backups and local files", async () => {
  const h = await backupHost()
  const { source, root } = h
  await h.call("google_backup", { source, style: "mirror" })
  await assert.rejects(h.call("google_backup", { source, style: "encrypted" }), /is mirror; use another name/)
  await rename(source, join(root, "moved"))
  await mkdir(source)
  await assert.rejects(h.call("google_backup", { source }), /is empty; the backup was left/)
  await assert.rejects(h.call("google_backup", { source: join(root, "moved"), name: "work" }), /sourceMoved/)
  assert.equal((await h.call("google_backup", { source: join(root, "moved"), name: "work", sourceMoved: true })).changed, 0)
  await assert.rejects(h.call("google_backup", { source: h.dir, style: "mirror" }), /stored sign-ins/)
  await assert.rejects(h.call("google_backup", { source: join(root, "moved"), name: "../x", style: "mirror" }), /name must be/)
  await assert.rejects(h.call("google_restore", { name: "work", path: "../../etc" }), /inside the backup/)
  // A damaged file in Drive is noticed, and the target stays untouched.
  const computer = (await h.call("google_backup_list", {})).thisComputer
  await writeFile(join(h.drive, "Backups", computer, "work", "current", "a.txt"), "bad")
  await assert.rejects(h.call("google_restore", { name: "work", to: join(root, "out"), apply: true }), /differ from the backup's list: a\.txt[\s\S]*not touched/)
  await assert.rejects(lstat(join(root, "out")), /ENOENT/)
  await h.cleanup()
  const no = await backupHost("reject")
  await no.call("google_backup", { source: no.source, style: "mirror" })
  await assert.rejects(no.call("google_restore", { name: "work", to: no.source, apply: true }))
  assert.equal(await readFile(join(no.source, "a.txt"), "utf8"), "one")
  await no.cleanup()
})

test("backup key: hidden from agents, shown to the user, kept when the account goes, checked when entered", async () => {
  const h = await backupHost()
  await h.call("google_backup", { source: h.source, style: "encrypted" })
  const view = async (from: typeof h) => (await from.rpc().state({})).accounts[0].backupKey
  assert.equal(await view(h), "not copied")
  const { key } = await h.rpc().copyBackupKey({ id: "personal" })
  assert.match(key, /^[\w-]{43}$/)
  assert.equal(await view(h), "set")
  const seen = JSON.stringify([await h.call("google_backup_list", {}), await h.call("google_backup_list", { name: "work" }), await h.call("google_list", {})])
  assert.ok(!seen.includes(key) && !/Save a copy/.test(seen))
  assert.ok(!(await readFile(join(h.drive, "Backups", JSON.parse(seen)[0].thisComputer, "work", "backup.json"), "utf8")).includes(key))
  await h.call("google_account_remove", { account: "personal" })
  await h.call("google_account_upsert", { id: "personal", clientId: CLIENT_ID })
  assert.equal((await h.rpc().copyBackupKey({ id: "personal" })).key, key)

  // Another computer with the same Drive.
  const other = await backupHost("approve", h.drive)
  await assert.rejects(other.call("google_backup", { source: other.source, name: "mine", style: "encrypted" }), /does not have their key/)
  await assert.rejects(other.rpc().setBackupKey({ id: "personal", secret: "x".repeat(43) }), /does not open/)
  assert.equal(await view(other), "unset")
  assert.deepEqual(await other.rpc().setBackupKey({ id: "personal", secret: key }), { opens: 1 })
  const computer = (await other.call("google_backup_list", {})).backups[0].computer
  await other.call("google_restore", { name: "work", computer, to: join(other.root, "r"), apply: true })
  assert.deepEqual(await names(join(other.root, "r")), ALL)
  await other.cleanup()
  await h.cleanup()
})

test("restic and scripts get the remote too; the plugin's own rclone and restic fill in when missing", async () => {
  const h = await host()
  await h.signIn()
  const env = { HOME: h.dir, RCLONE_CONFIG: "" }
  const restic = await h.shell("restic -r rclone:gdrive:x snapshots --help >/dev/null; command -v restic", env)
  assert.equal(restic.env.RCLONE_CONFIG_GDRIVE_TYPE, "drive")
  assert.match(restic.text, /shims\/restic/)
  assert.equal((await h.shell("OC_GOOGLE_ACCOUNT=personal ./backup.sh 2>/dev/null; true", env)).env.RCLONE_CONFIG_GDRIVE_TYPE, "drive")
  assert.equal((await h.shell("./backup.sh 2>/dev/null; true", env)).env.RCLONE_CONFIG_GDRIVE_TYPE, undefined)
  await h.cleanup()
})
