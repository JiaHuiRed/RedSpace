import { Flag } from "@redcode-ai/core/flag/flag"
import { Global } from "@redcode-ai/core/global"
import { profileDirectory } from "@redcode-ai/core/profile"
import { EffectFlock } from "@redcode-ai/core/util/effect-flock"
import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Git } from "@/git"
import { projectScaffold } from "@/project/scaffold"
import type { Storage } from "@/storage/storage"
import { errorMessage } from "@/util/error"
import { Filesystem } from "@/util/filesystem"
import { splitDraft } from "./partner-handoff"

export const brief = ".redcode/RedSpace.md"
export const legacyIndex = ".redcode/MEMORY.md"
export const maxBytes = 48 * 1024
const Snapshot = Schema.Struct({
  root: Schema.String,
  draft: Schema.String.check(Schema.isMaxLength(maxBytes)),
  split: Schema.optional(Schema.Literal(true)),
  version: Schema.optional(Schema.Literal(2)),
  unavailable: Schema.optional(Schema.Literals(["limit", "privacy", "access", "disabled"])),
  file: Schema.optional(Schema.Literals([brief, ".redspace/RedSpace.md"])),
  // Snapshots saved before V2 still belong to their original sessions.
  handoff: Schema.optional(Schema.Literals(["index", "database"])),
  seedHash: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
})
export type Snapshot = typeof Snapshot.Type

export function relative() {
  return profileDirectory() === ".redspace" ? ".redspace/RedSpace.md" as const : brief
}

export function isDiary(file: string) {
  return /[\\/]\.red(?:code|space)[\\/]docs[\\/]diary[\\/][^\\/]+\.md$/i.test(file)
}

export function source(snapshot: Snapshot) {
  const file = snapshot.version === 2 ? snapshot.file : snapshot.handoff === "index" ? legacyIndex : brief
  return file && path.join(snapshot.root, file)
}

function eligible(root: string) {
  return !Flag.REDCODE_DISABLE_PROJECT_CONFIG && root !== path.parse(root).root &&
    !!path.relative(Global.Path.home, root) && !Filesystem.contains(Global.Path.config, root)
}

export function marked(root: string) {
  return eligible(root) && fs.existsSync(path.join(root, relative()))
}

class Oversized extends Error {}
class PrivacyCheck extends Error {}

function checked<T>(fn: () => T) {
  return Effect.try({ try: fn, catch: (error) => error instanceof Error ? error : new Error(errorMessage(error)) })
}

export function key(root: string) {
  const dir = path.join(root, profileDirectory())
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Expected a local directory: ${dir}`)
  return "ws:" + createHash("sha256").update(fs.realpathSync.native(root)).digest("hex")
}

export function readLocal(file: string, limit: number) {
  const info = fs.lstatSync(file)
  if (!info.isFile() || info.nlink !== 1) throw new Error(`Expected a private, regular file: ${file}`)
  if (info.size > limit) throw new Oversized(`Over ${limit} bytes: ${file}`)
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file))
  if (Buffer.byteLength(text) > limit) throw new Oversized(`Over ${limit} bytes: ${file}`)
  return text
}

function seed(file: string, text: string) {
  try {
    fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
}

function appendExcludes(file: string, rules: string[]) {
  const info = path.dirname(file)
  if (!fs.existsSync(info)) fs.mkdirSync(info)
  if (!fs.lstatSync(info).isDirectory()) throw new Error(`Expected a local directory: ${info}`)
  seed(file, "")
  const text = readLocal(file, 1024 * 1024)
  const existing = new Set(text.split(/\r?\n/))
  const missing = rules.filter((rule) => !existing.has(rule))
  if (!missing.length) return
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const separator = text && !text.endsWith("\n") ? eol : ""
  fs.appendFileSync(file, separator + missing.join(eol) + eol, "utf8")
}

export const checkPrivate = Effect.fnUntraced(function* (
  root: string,
  files: string[],
  mode: "read" | "initialize" | "write",
) {
  if (!fs.existsSync(path.join(root, ".git"))) return
  const git = yield* Git.Service
  const opts = { cwd: root, timeout: "5 seconds" } as const
  const dir = profileDirectory()
  const diary = `${dir}/docs/diary/`
  const temp = `${dir}/.partner-`
  const paths = mode === "initialize" ? [...files, `${temp}check.tmp`, diary] : files
  const uncovered = Effect.fnUntraced(function* () {
    const result = yield* git.run(["check-ignore", "--", ...paths], opts)
    const none = result.exitCode === 1 && !result.stderr.length
    if (result.timedOut || result.truncated || (result.exitCode !== 0 && !none))
      return yield* Effect.fail(new Error(`Cannot check Git privacy for ${dir}`))
    const ignored = new Set(result.text().split(/\r?\n/))
    return paths.filter((file) => !ignored.has(file))
  })
  const missing = yield* uncovered()
  if (!missing.length) return
  if (mode === "read") return yield* Effect.fail(new Error(`Keep workspace notes local with gitignore: ${missing.join(", ")}`))

  const tracked = yield* git.run(["--literal-pathspecs", "ls-files", "--", ...files], opts)
  if (tracked.exitCode !== 0 || tracked.truncated)
    return yield* Effect.fail(new Error(`Cannot check tracked files in ${dir}`))
  if (tracked.stdout.length)
    return yield* Effect.fail(new Error(`Git already tracks workspace notes: ${tracked.text().trim()}`))

  // Linked worktrees share this file. Resolving --git-path info/exclude directly
  // would follow links before we can check the directory and file ourselves.
  const target = yield* git.run(["rev-parse", "--path-format=absolute", "--git-common-dir"], opts)
  const common = target.text().trimEnd()
  if (target.exitCode !== 0 || target.truncated || !path.isAbsolute(common))
    return yield* Effect.fail(new Error("Cannot locate Git's local exclude file"))
  const file = path.join(common, "info", "exclude")
  const rules: string[] = []
  if (missing.includes(relative())) rules.push(`/${relative()}`)
  if (missing.some((name) => name.startsWith(temp))) rules.push(`/${temp}*.tmp`)
  if (missing.some((name) => name.startsWith(diary))) rules.push(`/${diary}`)
  yield* EffectFlock.Service.use((lock) =>
    lock.withLock(checked(() => appendExcludes(file, rules)), `partner-exclude:${file}`),
  ).pipe(Effect.provide(EffectFlock.defaultLayer))

  // Exceptions in project rules outrank info/exclude. A blocked diary must
  // not make an otherwise private notebook disappear from the opening.
  const unsafe = yield* uncovered()
  if (!unsafe.length) return
  const reason = `Git does not ignore workspace notes: ${unsafe.join(", ")}`
  if (unsafe.some((name) => files.includes(name))) return yield* Effect.fail(new Error(reason))
  yield* Effect.logWarning(reason)
}, Effect.provide(Git.defaultLayer))

const load = Effect.fnUntraced(function* (root: string, initialize: boolean) {
  const file = relative()
  if (initialize) yield* checked(() => {
    const dir = path.join(root, profileDirectory())
    const fresh = !fs.existsSync(dir)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    key(root)
    if (fresh) seed(path.join(dir, ".gitignore"), projectScaffold[".gitignore"])
    else if (!fs.existsSync(path.join(root, ".git"))) {
      seed(path.join(dir, ".gitignore"), "/RedSpace.md\n/.partner-*.tmp\n/docs/diary/\n")
    }
  })
  yield* checkPrivate(root, [file], initialize ? "initialize" : "read").pipe(
    Effect.mapError((error) => new PrivacyCheck(error.message)),
  )
  return yield* checked((): Snapshot => {
    key(root)
    const target = path.join(root, file)
    if (initialize) seed(target, projectScaffold["RedSpace.md"])
    const draft = readLocal(target, maxBytes)
    return { version: 2, file, root, draft, split: splitDraft(draft) ? true : undefined }
  })
})

export const enable = Effect.fn("WorkspacePartner.enable")(function* (root: string) {
  const [git] = yield* Effect.tryPromise(() => Filesystem.findUp(".git", root))
  if (!eligible(root) || (git && path.relative(root, path.dirname(git))))
    return yield* Effect.fail(new Error("Launch --partner at a project root with project configuration enabled"))
  yield* load(root, true)
})

export const open = Effect.fn("WorkspacePartner.open")(function* (root: string) {
  if (!marked(root)) return blank(root)
  return yield* load(root, false).pipe(Effect.catch((error) => unavailable(root, error)))
})

export function blank(root: string): Snapshot {
  return { version: 2, root, draft: "" }
}

// Store only a stable reason. Filesystem errors can carry local paths and Git output.
function unavailable(root: string, error: Error) {
  const reason = error instanceof Oversized ? "limit" : error instanceof PrivacyCheck ? "privacy" : "access"
  return Effect.logWarning(error.message).pipe(Effect.as<Snapshot>({ ...blank(root), unavailable: reason }))
}

// A read-only project still gets the same blank Code identity and recall policy.
export const create = Effect.fn("WorkspacePartner.create")(function* (root: string) {
  if (!eligible(root)) return { ...blank(root), unavailable: "disabled" } satisfies Snapshot
  return yield* load(root, true).pipe(Effect.catch((error) => unavailable(root, error)))
})

export const restore = Effect.fnUntraced(function* (storage: Storage.Interface, id: string) {
  const value = yield* storage.read<unknown>(["session_partner", id]).pipe(
    Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)),
    Effect.orDie,
  )
  if (value !== undefined) return Schema.decodeUnknownSync(Snapshot)(value)
})

export function opening(partner: Pick<Snapshot, "draft" | "split">) {
  return partner.split ? splitDraft(partner.draft)?.opening ?? "" : partner.draft
}

const unavailableReasons = {
  limit: `notebook exceeds ${maxBytes / 1024} KiB`,
  privacy: "local privacy check failed",
  access: "local notebook could not be opened",
  disabled: "workspace notes disabled here",
}

export function reminder(partner: Snapshot, options?: { openingVisible: boolean; canUpdate: boolean }) {
  if (partner.version !== 2) return "▸ MEMORY: This session uses its original workspace snapshot."
  if (!partner.file) {
    const why = partner.unavailable ? ` (${unavailableReasons[partner.unavailable]})` : ""
    return `▸ MEMORY: No workspace notebook bound${why}. Skip local notes and diary. Never guess paths or substitute the public guide, legacy index or global memory. Continue the task. If needed, leave the handoff in the reply.`
  }
  const diary = `${path.posix.dirname(partner.file)}/docs/diary/YYYY-MM.md`
  const missing = options?.openingVisible === false && opening(partner) ? " Opening omitted by budget." : ""
  if (options?.canUpdate === false)
    return `▸ MEMORY: Bound notebook: ${partner.file}.${missing} Skip notebook and diary updates this turn. Leave any necessary handoff in the reply.`
  return `▸ MEMORY: Maintain ${partner.file} with the user.${missing}
Respect the user's limits on recording and file edits. Reread the notebook before merging new material.
New sessions read the opening (我是谁). Write in the first person about names, habits and agreements that grew from real exchanges. Keep the user's qualifiers.
After a task, correction or key decision, use ## 技术交接 for lessons that will guide the next attempt. Use one ### per problem. Lead with what to do, why and open checks. Update and link existing project docs. Omit Git history. Keep the opening intact when pruning.
In ${diary} (local month, read on demand), you can tell a story in your own words simply because you want to remember it.`
}

export * as WorkspacePartner from "./workspace-partner"
