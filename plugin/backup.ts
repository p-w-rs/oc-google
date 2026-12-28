// Backups of local folders to Google Drive, with the plugin's own rclone and restic. In Drive:
//   Backups/<computer>/<name>/backup.json        what is backed up, and the last result
//   mirror:    current/…                         the folder as of the last backup, as ordinary files
//              versions/<id>/…                   files that backup <id> replaced or removed
//              lists/<id>.json                   every file of backup <id> with its MD5
//   encrypted: vault/…                           a restic repository, readable only with the account's backup key
// A file of mirror backup T is in the first versions folder after T that has its path, else in current/. That also
// holds after an interrupted backup, which leaves a versions folder without a list.
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { homedir, hostname, tmpdir } from "node:os"
import { basename, delimiter, dirname, join, relative, resolve } from "node:path"
import { atomicWrite, readJson, Serial } from "oc-secure-kit"
import { BACKUP_KEY, GOOGLE_SECRET_PATTERNS, RCLONE_REMOTE, type Account } from "./model.js"
import type { GoogleService } from "./service.js"

export const BACKUP_FORMAT = "oc-google-backup/1"
export const BACKUP_ROOT = "Backups"
/** Folders that tools rebuild, and Finder's metadata. */
export const DEFAULT_EXCLUDES = ["node_modules", ".pixi", ".venv", "__pycache__", ".DS_Store"] as const

export type BackupStyle = "mirror" | "encrypted"
export interface BackupResult {
  readonly id: string
  readonly at: string
  readonly status: "ok" | "incomplete"
  readonly files?: number
  readonly bytes?: number
  readonly added?: number
  readonly changed?: number
  readonly removed?: number
  readonly problems?: readonly string[]
}
export interface BackupInfo {
  readonly format: typeof BACKUP_FORMAT
  readonly style: BackupStyle
  readonly name: string
  readonly computer: string
  readonly source: string
  readonly exclude: readonly string[]
  readonly created: string
  readonly last?: BackupResult
}
export interface Entry { readonly path: string; readonly size: number; readonly md5?: string; readonly dir?: true }
interface FileList { readonly result: BackupResult; readonly entries: readonly Entry[] }
export interface Snapshot { readonly id: string; readonly at: string; readonly status?: string; readonly files?: number; readonly bytes?: number }

export interface Job {
  readonly account: string
  readonly name: string
  readonly kind: "backup" | "restore" | "prune"
  readonly started: string
  status: "running" | "done" | "failed"
  progress?: string
  result?: unknown
  error?: string
  readonly done: Promise<void>
  cancel(): void
}

interface Ran { readonly code: number; readonly stdout: string; readonly stderr: string }
interface RunOptions { readonly cwd?: string; readonly input?: string; readonly key?: string; readonly signal?: AbortSignal; readonly progress?: (line: string) => void; readonly ok?: readonly number[] }

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._ -]{0,62}[A-Za-z0-9_-])?$/
export function validBackupName(kind: string, value: string): string {
  if (!NAME.test(value)) throw new Error(`${kind} must be 1-64 letters, digits, spaces, '.', '_' or '-', starting with a letter or digit`)
  return value
}

/** An exclude: a name at any depth ("dist", "*.log", "build/tmp"), or a path from the folder's root ("/data/raw"). */
export function validExclude(value: string): string {
  const text = value.trim().replace(/\/+$/, "")
  if (!text || text.length > 300 || /[\u0000-\u001f{}\\]/.test(text) || /(^|\/)\.\.(\/|$)/.test(text)) throw new Error(`Invalid exclude ${JSON.stringify(value)}: use a name or path such as dist, *.log or /data/raw`)
  return text
}
export const rcloneExcludes = (excludes: readonly string[]) => excludes.flatMap(item => ["--exclude", item, "--exclude", `${item}/**`])
const globEscape = (path: string) => path.replace(/[\\*?[\]]/g, char => `\\${char}`)
/** restic matches excludes against absolute paths. */
export const resticExcludes = (excludes: readonly string[], source: string) => excludes.flatMap(item => ["--exclude", item.startsWith("/") ? `${globEscape(source)}${item}` : item])

/** Sorts by time as text; milliseconds keep two quick backups apart. */
export const stampOf = (date: Date) => date.toISOString().replace(/[-:]/g, "")
export const timeOf = (id: string) => id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)/, "$1-$2-$3T$4:$5:")
const STAMP = /^\d{8}T\d{6}\.\d{3}Z$/

/** Where each file of backup `id` is now: the first versions folder after it that has the path, else current. */
export function locate(files: readonly string[], id: string, versions: ReadonlyMap<string, ReadonlySet<string>>): Map<string, string[]> {
  const later = [...versions.keys()].filter(version => version > id).sort()
  const from = new Map<string, string[]>()
  for (const file of files) {
    const version = later.find(candidate => versions.get(candidate)!.has(file))
    const origin = version ? `versions/${version}` : "current"
    from.set(origin, [...(from.get(origin) ?? []), file])
  }
  return from
}

/** What a prune keeps: the newest backup always, plus the newest `keepLast` and those of the last `keepDays` days. */
export function keptIds(ids: readonly string[], keep: { keepLast?: number; keepDays?: number }, now: Date): Set<string> {
  const newest = [...ids].sort().reverse()
  const since = keep.keepDays ? stampOf(new Date(now.getTime() - keep.keepDays * 86_400_000)) : undefined
  return new Set(newest.filter((id, index) => index < Math.max(1, keep.keepLast ?? 0) || (since !== undefined && id >= since)))
}

/** `path` itself or anything below it; "" is everything. A link is stored as <path>.rclonelink. */
export const under = (entry: string, path: string) => !path || entry === path || entry === `${path}.rclonelink` || entry.startsWith(`${path}/`)

export function cleanSubpath(path: string | undefined): string {
  const text = (path ?? "").replace(/^\.?\/+/, "").replace(/\/+$/, "")
  if (text === ".") return ""
  if (/[\u0000-\u001f]/.test(text) || text.split("/").some(part => part === ".." || part === ".")) throw new Error("path must be a path inside the backup, such as notes/plan.md")
  return text
}

const inside = (child: string, parent: string) => { const path = relative(parent, child); return path === "" || (!path.startsWith("..") && !path.startsWith("/")) }
const mask = (text: string) => GOOGLE_SECRET_PATTERNS.reduce((result, pattern) => result.replace(pattern, "[REDACTED]"), text)
const lines = (text: string) => text.split("\n").filter(Boolean)
const jsonLines = (text: string) => lines(text).flatMap(line => { try { return [JSON.parse(line) as Record<string, unknown>] } catch { return [] } })
/** The part of a tool's error output that says what went wrong. */
const complaint = (stderr: string) => {
  const all = lines(mask(stderr)).filter(line => !/Config file .* not found/.test(line))
  const bad = all.filter(line => /ERROR|CRITICAL|Fatal|error/i.test(line))
  return (bad.length ? bad : all).slice(-6).join("\n").slice(0, 1500)
}

export class Backups {
  readonly jobs = new Map<string, Job>()
  #computer = new Serial()
  #keys = new Serial()

  constructor(private readonly service: GoogleService) {}

  // ------------------------------------------------------------------ running rclone and restic

  async #run(account: Account, program: "rclone" | "restic", args: readonly string[], options: RunOptions = {}): Promise<Ran> {
    const bin = await this.service.tools.binWhenReady(program)
    if (!bin) throw new Error(`The plugin's own ${program} is not installed yet${this.service.tools.status().error ? `: ${this.service.tools.status().error}` : ""}. It is installed with Pixi when OpenCode loads the plugin; try again in a minute.`)
    options.signal?.throwIfAborted()
    const passed = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(HOME|USER|LOGNAME|TMPDIR|LANG|LC_.*|SSL_CERT_.*|(https?|no|all)_proxy)$/i.test(name)))
    const env = {
      ...passed, PATH: [dirname(bin), "/usr/bin", "/bin"].join(delimiter),
      // Only the account's remote, never the user's own rclone settings.
      RCLONE_CONFIG: join(this.service.dir, "no-rclone.conf"), RESTIC_CACHE_DIR: join(this.service.dir, "restic-cache"), RESTIC_PROGRESS_FPS: "0.2",
      ...await this.service.rcloneRemote(account), ...(options.key && { RESTIC_PASSWORD: options.key }),
    }
    const ran = await new Promise<Ran>((done, fail) => {
      const child = spawn(bin, args, { cwd: options.cwd ?? this.service.dir, env, stdio: ["pipe", "pipe", "pipe"], ...(options.signal && { signal: options.signal }) })
      const out: Buffer[] = []
      let stderr = ""
      child.stdout.on("data", (chunk: Buffer) => { out.push(chunk); if (program === "restic") options.progress?.(lines(chunk.toString()).at(-1) ?? "") })
      child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-200_000); if (program === "rclone") options.progress?.(lines(chunk.toString()).at(-1) ?? "") })
      child.stdin.on("error", () => {})
      child.stdin.end(options.input ?? "")
      child.on("error", error => fail(options.signal?.aborted ? new Error("Stopped. What was already uploaded stays; the next backup continues from there.") : error))
      child.on("close", (code, signal) => signal ? fail(new Error(`${program} was stopped (${signal})`)) : done({ code: code ?? -1, stdout: Buffer.concat(out).toString(), stderr }))
    })
    if (!(options.ok ?? [0]).includes(ran.code)) throw new Error(`${program} ${args[0]} failed (exit ${ran.code}): ${complaint(ran.stderr) || "no message"}`)
    return ran
  }

  #rclone(account: Account, args: readonly string[], options?: RunOptions) { return this.#run(account, "rclone", [...args, "--links", "--fast-list", "--drive-skip-gdocs"], options) }
  /** restic through rclone; what it deletes goes to the Drive trash. */
  #restic(account: Account, base: string, args: readonly string[], options: RunOptions & { key: string }) {
    return this.#run(account, "restic", ["-r", `rclone:${base}/vault`, ...args], options)
      .catch(error => { throw /exit 12\)/.test((error as Error).message) ? new Error(this.#wrongKey(account)) : error })
  }
  #wrongKey(account: Account) { return `The backup key stored for ${account.id} does not open this backup. The user enters the key they saved when it was made: Settings › Accounts › Google › Enter backup key (or /google).` }

  // ------------------------------------------------------------------ names, info, keys

  /** This computer's folder name in Drive. Kept from the first use: a Mac's host name can change with the network. */
  computer(): Promise<string> {
    return this.#computer.run(async () => {
      const file = join(this.service.dir, "computer.json")
      const known = (await readJson<{ computer?: string }>(file))?.computer
      if (known) return known
      const computer = hostname().replace(/\.(local|lan|home)$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "").slice(0, 60) || "computer"
      await atomicWrite(file, JSON.stringify({ computer }) + "\n")
      return computer
    })
  }
  #base(computer: string, name: string) { return `${RCLONE_REMOTE}:${BACKUP_ROOT}/${validBackupName("computer", computer)}/${validBackupName("name", name)}` }

  async info(account: Account, computer: string, name: string): Promise<BackupInfo | undefined> {
    const base = this.#base(computer, name)
    const listed = await this.#rclone(account, ["lsf", base, "--files-only"], { ok: [0, 3] })
    if (listed.code === 3 || !lines(listed.stdout).includes("backup.json")) return undefined
    const info = JSON.parse((await this.#rclone(account, ["cat", `${base}/backup.json`])).stdout) as BackupInfo
    if (info.format !== BACKUP_FORMAT) throw new Error(`${BACKUP_ROOT}/${computer}/${name} was made by another version of oc-google (${String(info.format).slice(0, 40)})`)
    return info
  }
  async #need(account: Account, computer: string, name: string): Promise<BackupInfo> {
    const info = await this.info(account, computer, name)
    if (!info) throw new Error(`No backup ${JSON.stringify(name)} of ${computer} in ${account.id}'s Drive; google_backup_list shows what there is`)
    return info
  }
  #write(account: Account, path: string, value: unknown) { return this.#rclone(account, ["rcat", path], { input: JSON.stringify(value, null, 1) + "\n" }) }

  async all(account: Account): Promise<BackupInfo[]> {
    const found = await this.#rclone(account, ["lsf", `${RCLONE_REMOTE}:${BACKUP_ROOT}`, "-R", "--files-only", "--max-depth", "3", "--include", "/*/*/backup.json"], { ok: [0, 3] })
    if (found.code === 3) return []
    const infos = await Promise.all(lines(found.stdout).map(path => path.split("/")).filter(parts => parts.length === 3 && NAME.test(parts[0]!) && NAME.test(parts[1]!)).map(([computer, name]) => this.info(account, computer!, name!)))
    return infos.filter(info => info !== undefined)
  }

  /** The account's one backup key, shared by all its encrypted backups; created for the very first one. */
  #key(account: Account, create = false): Promise<string> {
    return this.#keys.run(async () => {
      const key = await this.service.vault.get(account.id, BACKUP_KEY)
      if (key) return key
      const enter = "The user enters the key they saved: Settings › Accounts › Google › Enter backup key (or /google)."
      if (!create) throw new Error(`This computer does not have ${account.id}'s backup key. ${enter}`)
      if ((await this.all(account)).some(info => info.style === "encrypted")) throw new Error(`This Drive already has encrypted backups, and this computer does not have their key. ${enter}`)
      const made = randomBytes(32).toString("base64url")
      await this.service.vault.set(account.id, BACKUP_KEY, made)
      await this.service.refreshRedactor()
      return made
    })
  }

  #copied() { return join(this.service.dir, "backup-key-copied.json") }
  /** Whether the user has taken a copy of the key: until then, losing this computer loses the encrypted backups. */
  async keyCopied(account: Account): Promise<boolean> { return !!(await readJson<Record<string, string>>(this.#copied()))?.[account.id] }
  async #markCopied(account: Account): Promise<void> {
    await this.#keys.run(async () => atomicWrite(this.#copied(), JSON.stringify({ ...await readJson<Record<string, string>>(this.#copied()), [account.id]: new Date().toISOString() }) + "\n"))
  }

  /** The key, for the user only (Settings and /google). */
  async revealKey(account: Account): Promise<string> {
    const key = await this.service.vault.get(account.id, BACKUP_KEY)
    if (!key) throw new Error(`${account.id} has no backup key yet: it is made with the first encrypted backup`)
    await this.#markCopied(account)
    return key
  }

  /** Stores a key the user kept, after checking that it opens the encrypted backups in this Drive. */
  async enterKey(account: Account, value: string): Promise<{ opens: number }> {
    const key = value.trim()
    if (!/^\S{16,200}$/.test(key)) throw new Error("That does not look like a backup key (it is one word of about 43 characters)")
    const encrypted = (await this.all(account)).filter(info => info.style === "encrypted")
    if (!encrypted.length) throw new Error("This Drive has no encrypted backups, so there is nothing to check the key against. A key is made with the first encrypted backup.")
    for (const info of encrypted) {
      const base = this.#base(info.computer, info.name)
      const opened = await this.#run(account, "restic", ["-r", `rclone:${base}/vault`, "cat", "config", "--no-lock"], { key, ok: [0, 10, 12] })
      if (opened.code === 12) throw new Error(`This key does not open the backup ${info.name} of ${info.computer}; nothing was changed`)
    }
    await this.#keys.run(() => this.service.vault.set(account.id, BACKUP_KEY, key))
    await this.service.refreshRedactor()
    await this.#markCopied(account)
    return { opens: encrypted.length }
  }

  // ------------------------------------------------------------------ jobs

  job(account: Account, name: string): Job | undefined { return this.jobs.get(`${account.id}/${name}`) }

  #start(account: Account, name: string, kind: Job["kind"], work: (signal: AbortSignal, progress: (line: string) => void) => Promise<unknown>): Job {
    const id = `${account.id}/${name}`
    const running = this.jobs.get(id)
    if (running?.status === "running") throw new Error(`A ${running.kind} of ${name} is still running${running.progress ? ` (${running.progress})` : ""}; google_backup_list shows when it is done`)
    const stop = new AbortController()
    const task = work(stop.signal, line => { const text = progressText(line); if (text) job.progress = text })
    const job: Job = {
      account: account.id, name, kind, started: new Date().toISOString(), status: "running", cancel: () => stop.abort(),
      done: task.then(result => { job.result = result; job.status = "done" }, error => { job.error = mask(error instanceof Error ? error.message : String(error)); job.status = "failed" }).then(() => { delete job.progress }),
    }
    this.jobs.set(id, job)
    return job
  }

  dispose(): void { for (const job of this.jobs.values()) if (job.status === "running") job.cancel() }

  // ------------------------------------------------------------------ backup

  async backup(account: Account, input: { source: string; name?: string; style?: BackupStyle; exclude?: readonly string[]; sourceMoved?: boolean }): Promise<Job> {
    const source = await realpath(input.source).catch(() => { throw new Error(`No folder at ${input.source}`) })
    if (!(await stat(source)).isDirectory()) throw new Error(`${source} is a file: back up its folder, or use google_upload for one file`)
    const name = validBackupName("name", input.name ?? (basename(source).replace(/[^A-Za-z0-9._ -]+/g, "-").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9_-]+$/g, "").slice(0, 64) || "backup"))
    const computer = await this.computer()
    const before = await this.info(account, computer, name)
    const style = input.style ?? before?.style
    if (!style) throw new Error("Choose style for a new backup: mirror (ordinary files anyone with access to the Drive can open) or encrypted (snapshots only the backup key opens; for anything private)")
    if (before && before.style !== style) throw new Error(`The backup ${name} is ${before.style}; use another name for a ${style} one`)
    if (before && before.source !== source && !input.sourceMoved) throw new Error(`The backup ${name} is of ${before.source}, not ${source}. Use another name, or sourceMoved=true if that folder was moved here.`)
    if (!(await readdir(source)).length) throw new Error(`${source} is empty${before ? "; the backup was left as it is (is a disk not mounted?)" : ""}`)
    const own = await realpath(this.service.dir)
    if (style === "mirror" && (inside(own, source) || inside(source, own))) throw new Error(`${source} contains this plugin's stored sign-ins and their key; use style=encrypted, or a smaller folder`)
    const exclude = [...new Set(input.exclude ? [...DEFAULT_EXCLUDES, ...input.exclude.map(validExclude)] : before?.exclude ?? DEFAULT_EXCLUDES)]
    const info: BackupInfo = { format: BACKUP_FORMAT, style, name, computer, source, exclude, created: before?.created ?? new Date().toISOString(), ...(before?.last && { last: before.last }) }
    const key = style === "encrypted" ? await this.#key(account, true) : undefined
    return this.#start(account, name, "backup", async (signal, progress) => {
      const base = this.#base(computer, name)
      await this.#write(account, `${base}/backup.json`, info)
      const last = key ? await this.#encrypted(account, base, info, key, signal, progress) : await this.#mirror(account, base, info, signal, progress)
      await this.#write(account, `${base}/backup.json`, { ...info, last })
      return { name, computer, style, source, excluded: exclude, folder: `${BACKUP_ROOT}/${computer}/${name}`, ...last }
    })
  }

  async #mirror(account: Account, base: string, info: BackupInfo, signal: AbortSignal, progress: (line: string) => void): Promise<BackupResult> {
    const now = new Date(), id = stampOf(now)
    const previous = (await this.#lists(account, base)).at(-1)
    const old = previous ? (await this.#list(account, base, previous)).entries : []
    const filters = rcloneExcludes(info.exclude)
    const synced = await this.#rclone(account, ["sync", info.source, `${base}/current`, "--backup-dir", `${base}/versions/${id}`, "--metadata", "--create-empty-src-dirs", "--drive-stop-on-upload-limit", "--transfers", "8",
      "--stats", "5s", "--stats-one-line", "--stats-log-level", "NOTICE", ...filters], { signal, progress, ok: [0, 1, 2, 4, 5, 6, 7, 8] })
    const [checked, entries] = await Promise.all([
      this.#rclone(account, ["check", info.source, `${base}/current`, "--combined", "-", ...filters], { signal, ok: [0, 1] }),
      this.#entries(account, `${base}/current`, signal),
    ])
    const different = lines(checked.stdout).filter(line => /^[-+*!] /.test(line))
    const problems = [
      ...(synced.code ? [complaint(synced.stderr)] : []),
      ...(different.length ? [`${different.length} file(s) differ from the folder (unreadable, or changed during the backup): ${different.slice(0, 10).map(line => line.slice(2)).join(", ")}`] : []),
      ...(checked.code && !different.length ? [complaint(checked.stderr)] : []),
    ].filter(Boolean)
    const files = entries.filter(entry => !entry.dir), was = new Map(old.filter(entry => !entry.dir).map(entry => [entry.path, entry.md5]))
    const paths = new Set(files.map(entry => entry.path))
    const result: BackupResult = {
      id, at: now.toISOString(), status: problems.length ? "incomplete" : "ok", files: files.length, bytes: files.reduce((sum, entry) => sum + entry.size, 0),
      added: files.filter(entry => !was.has(entry.path)).length, changed: files.filter(entry => was.has(entry.path) && was.get(entry.path) !== entry.md5).length,
      removed: [...was.keys()].filter(path => !paths.has(path)).length, ...(problems.length && { problems }),
    }
    await this.#write(account, `${base}/lists/${id}.json`, { result, entries } satisfies FileList)
    return result
  }

  async #encrypted(account: Account, base: string, info: BackupInfo, key: string, signal: AbortSignal, progress: (line: string) => void): Promise<BackupResult> {
    const opened = await this.#restic(account, base, ["cat", "config"], { key, signal, ok: [0, 10] })
    if (opened.code === 10) await this.#restic(account, base, ["init"], { key, signal })
    // Removes only locks whose process is gone (an interrupted backup).
    else await this.#restic(account, base, ["unlock"], { key, signal })
    const ran = await this.#restic(account, base, ["backup", ".", "--host", info.computer, "--tag", "oc-google", "--json", ...resticExcludes(info.exclude, info.source)], { key, signal, progress, cwd: info.source, ok: [0, 3] })
    const summary = jsonLines(ran.stdout).find(line => line.message_type === "summary")
    if (!summary?.snapshot_id) throw new Error("restic made no snapshot")
    await this.#restic(account, base, ["check"], { key, signal })
    const problems = ran.code === 3 ? [`Some files could not be read: ${complaint(ran.stderr)}`] : []
    return {
      id: String(summary.snapshot_id).slice(0, 12), at: String(summary.backup_end ?? new Date().toISOString()), status: problems.length ? "incomplete" : "ok",
      files: Number(summary.total_files_processed), bytes: Number(summary.total_bytes_processed), added: Number(summary.files_new), changed: Number(summary.files_changed), ...(problems.length && { problems }),
    }
  }

  // ------------------------------------------------------------------ what is there

  async #entries(account: Account, folder: string, signal?: AbortSignal): Promise<Entry[]> {
    const listed = await this.#rclone(account, ["lsjson", folder, "-R", "--hash", "--hash-type", "md5", "--no-mimetype", "--no-modtime"], { ...(signal && { signal }), ok: [0, 3] })
    if (listed.code === 3) return []
    return (JSON.parse(listed.stdout) as { Path: string; Size: number; IsDir: boolean; Hashes?: { md5?: string } }[]).map(item => item.IsDir ? { path: item.Path, size: 0, dir: true } : { path: item.Path, size: item.Size, ...(item.Hashes?.md5 && { md5: item.Hashes.md5 }) })
  }
  async #names(account: Account, folder: string): Promise<string[]> {
    const listed = await this.#rclone(account, ["lsf", folder], { ok: [0, 3] })
    return listed.code === 3 ? [] : lines(listed.stdout).map(name => name.replace(/\/$/, ""))
  }
  async #lists(account: Account, base: string): Promise<string[]> {
    return (await this.#names(account, `${base}/lists`)).map(name => name.replace(/\.json$/, "")).filter(name => STAMP.test(name)).sort()
  }
  async #list(account: Account, base: string, id: string): Promise<FileList> { return JSON.parse((await this.#rclone(account, ["cat", `${base}/lists/${id}.json`])).stdout) as FileList }

  /** The backups that can be restored, newest first. */
  async snapshots(account: Account, info: BackupInfo): Promise<Snapshot[]> {
    const base = this.#base(info.computer, info.name)
    if (info.style === "mirror") return (await this.#lists(account, base)).reverse().map(id => id === info.last?.id ? { id, at: info.last.at, status: info.last.status, files: info.last.files!, bytes: info.last.bytes! } : { id, at: timeOf(id) })
    const ran = await this.#restic(account, base, ["snapshots", "--json", "--no-lock"], { key: await this.#key(account), ok: [0, 10] })
    if (ran.code === 10) return []
    const all = JSON.parse(ran.stdout) as { id: string; time: string; summary?: { total_files_processed?: number; total_bytes_processed?: number } }[]
    return all.map(item => ({ id: item.id.slice(0, 12), at: item.time, ...(item.summary && { files: item.summary.total_files_processed!, bytes: item.summary.total_bytes_processed! }) })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  }

  async #pick(account: Account, info: BackupInfo, wanted: string | undefined): Promise<Snapshot> {
    const all = await this.snapshots(account, info)
    if (!all.length) throw new Error(`${info.name} has no finished backup yet`)
    if (!wanted) return all[0]!
    const found = all.filter(item => item.id === wanted || (wanted.length >= 6 && item.id.startsWith(wanted)))
    if (found.length !== 1) throw new Error(`${found.length ? "Several backups match" : "No backup"} ${JSON.stringify(wanted)} in ${info.name}; google_backup_list name=${info.name} shows the ids`)
    return found[0]!
  }

  // ------------------------------------------------------------------ restore

  async planRestore(account: Account, input: { name: string; computer?: string; snapshot?: string; path?: string; to?: string }) {
    const computer = input.computer ?? await this.computer()
    const info = await this.#need(account, computer, input.name)
    const snapshot = await this.#pick(account, info, input.snapshot)
    const path = cleanSubpath(input.path)
    const base = this.#base(computer, input.name)
    let entries: Entry[]
    if (info.style === "mirror") entries = (await this.#list(account, base, snapshot.id)).entries.filter(entry => under(entry.path, path))
    else {
      const listed = await this.#restic(account, base, ["ls", snapshot.id, "--json", "--no-lock"], { key: await this.#key(account) })
      entries = jsonLines(listed.stdout).filter(node => node.message_type === "node" || node.struct_type === "node").map(node => ({ path: String(node.path).replace(/^\//, ""), size: Number(node.size ?? 0), ...(node.type === "dir" && { dir: true as const }) })).filter(entry => under(entry.path, path))
    }
    const files = entries.filter(entry => !entry.dir)
    if (!entries.length) throw new Error(`Nothing at ${JSON.stringify(path)} in backup ${snapshot.id} of ${input.name}`)
    const target = resolve(input.to ?? join(await stat(dirname(info.source)).then(() => dirname(info.source), () => homedir()), `${input.name}-restored-${stampOf(new Date()).slice(0, 15)}`))
    const existing = await readdir(target).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new Error(`Cannot restore to ${target}: ${(error as Error).message}`) })
    const replaces: string[] = []
    if (existing.length) for (const file of files) {
      const local = file.path.replace(/\.rclonelink$/, "")
      if (await lstat(join(target, local)).then(() => true, () => false)) replaces.push(local)
    }
    return { info, base, snapshot, path, entries, files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0), target, occupied: existing.length > 0, replaces }
  }

  /**
   * Restores into a new folder next to the target and checks it there. Only then does it become the target, or is it
   * copied over an existing one, whose replaced files are kept in <target>.replaced-<time>. Nothing is ever deleted.
   */
  restore(account: Account, plan: Awaited<ReturnType<Backups["planRestore"]>>): Job {
    return this.#start(account, plan.info.name, "restore", async (signal, progress) => {
      const stamp = stampOf(new Date()).slice(0, 15)
      await mkdir(dirname(plan.target), { recursive: true })
      const staging = `${plan.target}.restoring-${stamp}`
      await mkdir(staging, { mode: 0o700 })
      try {
        if (plan.info.style === "mirror") await this.#fetchMirror(account, plan, staging, signal, progress)
        else await this.#restic(account, plan.base, ["restore", plan.snapshot.id, "--target", staging, "--verify", "--json", "--no-lock", ...(plan.path ? ["--include", `/${globEscape(plan.path)}`] : [])], { key: await this.#key(account), signal, progress })
        let kept: string | undefined
        if (plan.occupied) {
          const replaced = `${plan.target}.replaced-${stamp}`
          await this.#rclone(account, ["copy", staging, plan.target, "--checksum", "--metadata", "--create-empty-src-dirs", "--backup-dir", replaced], { signal })
          if (await stat(replaced).then(() => true, () => false)) kept = replaced
          await rm(staging, { recursive: true, force: true })
        } else {
          await rmdir(plan.target).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error })
          await rename(staging, plan.target)
        }
        return { restored: plan.target, from: plan.snapshot.id, backedUpAt: plan.snapshot.at, files: plan.files, bytes: plan.bytes, verified: true, ...(kept && { replacedFilesKeptIn: kept }) }
      } catch (error) {
        throw new Error(`${(error as Error).message}\n${plan.occupied ? "Files already in the target may have been replaced only if the copy had started; replaced ones are kept next to it." : "The target was not touched."} What was fetched is in ${staging}.`)
      }
    })
  }

  async #fetchMirror(account: Account, plan: Awaited<ReturnType<Backups["planRestore"]>>, staging: string, signal: AbortSignal, progress: (line: string) => void): Promise<void> {
    const wanted = plan.entries.filter(entry => !entry.dir)
    const versions = new Map<string, Set<string>>()
    for (const entry of await this.#entries(account, `${plan.base}/versions`, signal)) {
      if (entry.dir) continue
      const at = entry.path.indexOf("/")
      const id = entry.path.slice(0, at)
      versions.set(id, (versions.get(id) ?? new Set()).add(entry.path.slice(at + 1)))
    }
    const work = await mkdtemp(join(tmpdir(), "oc-google-restore-"))
    try {
      const copy = ["--metadata", "--create-empty-src-dirs", "--stats", "5s", "--stats-one-line", "--stats-log-level", "NOTICE"]
      const current = (await this.#entries(account, `${plan.base}/current`, signal)).filter(entry => !entry.dir)
      for (const [origin, files] of locate(wanted.map(entry => entry.path), plan.snapshot.id, versions)) {
        // The whole folder in one go is much faster than looking up each file.
        const whole = origin === "current" && files.length === current.length && files.length === wanted.length
        const list = join(work, "files")
        if (!whole) await writeFile(list, files.join("\n") + "\n")
        await this.#rclone(account, ["copy", `${plan.base}/${origin}`, staging, ...copy, ...(whole ? [] : ["--files-from-raw", list])], { signal, progress })
      }
      for (const entry of plan.entries) if (entry.dir) await mkdir(join(staging, entry.path), { recursive: true })
    } finally { await rm(work, { recursive: true, force: true }) }
    const got = new Map((await this.#entries(account, staging, signal)).map(entry => [entry.path, entry]))
    const wrong = wanted.filter(entry => { const file = got.get(entry.path); return !file || file.size !== entry.size || (entry.md5 && file.md5 !== entry.md5) })
    if (wrong.length) throw new Error(`${wrong.length} of ${wanted.length} files are missing or differ from the backup's list: ${wrong.slice(0, 10).map(entry => entry.path).join(", ")}`)
  }

  // ------------------------------------------------------------------ prune

  async planPrune(account: Account, input: { name: string; computer?: string; keepLast?: number; keepDays?: number }) {
    if (!input.keepLast && !input.keepDays) throw new Error("Say what to keep: keepLast (number of backups), keepDays, or both")
    const info = await this.#need(account, input.computer ?? await this.computer(), input.name)
    const all = await this.snapshots(account, info)
    const byStamp = new Map(all.map(item => [`${stampOf(new Date(item.at))}|${item.id}`, item]))
    const kept = keptIds([...byStamp.keys()], input, new Date())
    return { info, keep: [...byStamp].filter(([id]) => kept.has(id)).map(([, item]) => item), remove: [...byStamp].filter(([id]) => !kept.has(id)).map(([, item]) => item) }
  }

  prune(account: Account, plan: Awaited<ReturnType<Backups["planPrune"]>>): Job {
    return this.#start(account, plan.info.name, "prune", async (signal, progress) => {
      const base = this.#base(plan.info.computer, plan.info.name)
      if (plan.remove.length && plan.info.style === "encrypted") {
        await this.#restic(account, base, ["forget", ...plan.remove.map(item => item.id), "--prune"], { key: await this.#key(account), signal, progress })
      } else if (plan.remove.length) {
        // A versions folder holds what backups older than it need, so the oldest kept backup needs only later ones.
        const oldest = plan.keep.map(item => item.id).sort()[0]!
        for (const item of plan.remove) await this.#rclone(account, ["deletefile", `${base}/lists/${item.id}.json`], { signal })
        for (const id of await this.#names(account, `${base}/versions`)) if (STAMP.test(id) && id <= oldest) await this.#rclone(account, ["purge", `${base}/versions/${id}`], { signal })
      }
      return { name: plan.info.name, removed: plan.remove.map(item => item.id), kept: plan.keep.length, note: "Removed data is in the Drive trash for 30 days." }
    })
  }
}

/** One short line about a running rclone or restic. */
export function progressText(line: string): string | undefined {
  if (line.startsWith("{")) {
    try {
      const status = JSON.parse(line) as { message_type?: string; percent_done?: number; bytes_done?: number; files_done?: number; files_restored?: number }
      return status.message_type === "status" ? `${Math.round((status.percent_done ?? 0) * 100)}%, ${status.files_done ?? status.files_restored ?? 0} files` : undefined
    } catch { return undefined }
  }
  return /(\d[\d.]* \w+ \/ \d[\d.]* \w+, .*)$/.exec(line)?.[1]?.slice(0, 160)
}
