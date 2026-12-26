import { EffectFlock } from "@redcode-ai/core/util/effect-flock"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { projectRoot } from "@/project/root"
import { Soul } from "@/soul"
import { Database } from "@/storage/db"
import { Storage } from "@/storage/storage"
import type { Tool } from "@/tool/tool"
import { errorMessage } from "@/util/error"
import { MAX_SESSIONS } from "@/util/session-evictor"
import { PartnerHistory as History } from "./partner-history"
import { SessionTable } from "./session.sql"
import { WorkspacePartner as Partner } from "./workspace-partner"

type Change = {
  filePath: string
  oldContent?: string
  newContent: string
  type: "add" | "update" | "delete" | "move"
  movePath?: string
}

const rescueLimit = 1024 * 1024
const fail = (msg: string) => new Error(`partner/v1.2: ${msg}`)
const attempt = <A>(fn: () => A) => Effect.try({ try: fn, catch: (e) => fail(errorMessage(e)) })
const marker = ".redcode/.partner"
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

// Unlike the prompt snapshot, the edit base is the last actual read in this
// session. Eviction or process restart requires a fresh read, never a blind write.
const seen = new Map<string, { version: string; warned?: string }>()

function remember(ctx: Tool.Context, target: History.Target, text: string, limit: number, old = text) {
  const key = `${ctx.sessionID}/${target.key}/${target.soul ?? ""}`
  const turn = ctx.messages.findLast((m) => m.info.role === "user")?.info.id ?? ctx.messageID
  const bytes = Buffer.byteLength(text)
  const version = History.fingerprint(text)
  const warned = seen.get(key)?.warned
  const notify = bytes * 10 >= limit * 6 && warned !== turn
  seen.delete(key)
  seen.set(key, { version, warned: notify ? turn : warned })
  if (seen.size > MAX_SESSIONS * 2) seen.delete(seen.keys().next().value ?? "")
  if (!notify) return ""
  const action = bytes * 10 >= limit * 8
    ? "Use memory to consolidate this draft toward 60% after the task; protect the original base."
    : "Merge related notes in place."
  return `\npartner/v1.2 ${target.soul ? "self" : "project"} ${Buffer.byteLength(old)}→${bytes}/${limit} B ${version}. ${action}`
}

const binding = Effect.fnUntraced(function* (ctx: Tool.Context) {
  const root = projectRoot(yield* InstanceState.context)
  const row = Database.use((db) => db.select({
    mode: SessionTable.mode, parent: SessionTable.parent_id, soul: SessionTable.soul,
  }).from(SessionTable).where(eq(SessionTable.id, ctx.sessionID)).get())
  if (row?.mode !== "code" || row.parent) return yield* Effect.fail(fail("Only the bound main Code session can maintain a handoff"))
  const storage = yield* Storage.Service
  const snapshot = yield* Partner.restore(storage, ctx.sessionID)
  if (!snapshot || path.relative(root, snapshot.root) || !Partner.marked(root))
    return yield* Effect.fail(fail("No active binding in this workspace"))
  return { root, soul: row.soul ?? undefined }
}, Effect.provide(Storage.defaultLayer))

const projectLimit = Config.Service.use((config) => config.get()).pipe(
  Effect.provide(Config.defaultLayer),
  Effect.map((cfg) => Math.min(cfg.instruction_budget?.max_source_bytes ?? Partner.maxBytes, Partner.maxBytes)),
)

function targetFile(root: string, soul?: string) {
  const relative = soul === undefined ? Partner.brief : Partner.soulPath(soul)
  const target = { key: Partner.verifyRoot(root, !!soul), soul }
  return { root, target, relative, file: path.join(root, relative) }
}

type File = ReturnType<typeof targetFile>

function locate(file: string) {
  const relative = /[\\/]\.redcode[\\/](?:RedSpace|souls[\\/]([^\\/]+))\.md$/i.exec(file)
  if (!relative) return
  const root = path.dirname(relative[1] ? path.dirname(path.dirname(file)) : path.dirname(file))
  if (!fs.existsSync(path.join(root, marker))) return
  return { root, soul: relative[1] }
}

function resolveFile(owner: { root: string; soul?: string }, file: string) {
  const personal = path.relative(path.join(owner.root, Partner.brief), file) !== ""
  if (personal && !owner.soul) throw fail("No personal file is bound")
  const entry = targetFile(owner.root, personal ? owner.soul : undefined)
  if (path.relative(entry.file, file)) throw fail("Handoff belongs to another workspace or Soul")
  return entry
}

export const onRead = Effect.fnUntraced(function* (ctx: Tool.Context, file: string, text: string) {
  if (!locate(file)) return ""
  const owner = yield* binding(ctx)
  const entry = yield* attempt(() => resolveFile(owner, file))
  yield* Partner.checkPrivate(owner.root, [marker, entry.relative])
  const limit = entry.target.soul ? Soul.MAX_SOUL_BYTES : yield* projectLimit
  return remember(ctx, entry.target, text, limit)
})

export const history = Effect.fnUntraced(function* (ctx: Tool.Context, scope: "project" | "self", options: {
  query?: string
  date?: string
}) {
  const owner = yield* binding(ctx)
  if (scope === "self" && !owner.soul) return yield* Effect.fail(fail("No personal file is bound"))
  const entry = yield* attempt(() => targetFile(owner.root, scope === "self" ? owner.soul : undefined))
  yield* Partner.checkPrivate(owner.root, [marker, entry.relative])
  yield* ctx.ask({ permission: "read", patterns: [entry.file], always: [], metadata: { filepath: entry.file } })
  return yield* attempt(() => History.search(entry.target, options))
})

// One workspace lock covers a patch touching both drafts, in either order.
function locked<A>(key: string, operation: Effect.Effect<A, Error>) {
  return EffectFlock.Service.use((lock) => lock.withLock(operation, `partner:${key}`)).pipe(
    Effect.provide(EffectFlock.defaultLayer),
    Effect.mapError((e) => fail(errorMessage(e))),
  )
}

function validate(entry: File, old: string, text: string, limit: number, restore = false) {
  const bytes = Buffer.byteLength(text)
  const size = Buffer.byteLength(old)
  const name = entry.target.soul ? "self" : "project"
  if (bytes > limit || (!restore && bytes > size && bytes * 10 >= limit * 9))
    throw fail(`${name} ${size}→${bytes}/${limit} B. No growth at 90%. Use memory to consolidate before saving.`)
  if (decoder.decode(Buffer.from(text)) !== text) throw fail("Invalid UTF-8")
  if (!entry.target.soul) return
  if (!Soul.parseWorkspaceSoul(entry.file, text, entry.target.soul)) throw fail("Invalid or mismatched Soul")
  const length = History.baseLength(entry.target, old)
  if (length === undefined && !text.startsWith(old))
    throw fail("Unknown original Soul boundary. Append only, or have the user pin the original with debug partner.")
  const base = old.slice(0, length)
  if (!text.startsWith(base) || (text.length > base.length && !/[\r\n]$/.test(base) && !/^\r?\n/.test(text.slice(base.length))))
    throw fail("Preserve the original Soul and start personal notes on a new line")
}

type Plan = File & { old: string; text: string; limit: number; temp: string }

const plan = Effect.fnUntraced(function* (entry: File, old: string, text: string, limit: number, restore = false) {
  yield* attempt(() => validate(entry, old, text, limit, restore))
  const temp = `.redcode/.partner-${randomUUID()}.tmp`
  const relative = yield* Partner.checkPrivate(entry.root, [marker, entry.relative, temp]).pipe(
    Effect.as(temp),
    // Some existing projects ignore just the two files and souls/, not .redcode/.
    Effect.catch(() => {
      const nested = temp.replace(".redcode/", ".redcode/souls/")
      return Partner.checkPrivate(entry.root, [marker, entry.relative, nested]).pipe(Effect.as(nested))
    }),
  )
  return { ...entry, old, text, limit, temp: path.join(entry.root, relative) }
})

function unchanged(item: Plan) {
  if (Partner.verifyRoot(item.root, !!item.target.soul) !== item.target.key ||
      Partner.readLocal(item.file, rescueLimit) !== item.old)
    throw fail("Draft changed; read the current version and merge")
}

function commit(plans: Plan[], before?: () => void, signal?: AbortSignal) {
  const staged: Plan[] = []
  try {
    for (const item of plans) {
      signal?.throwIfAborted()
      unchanged(item)
      if (!item.text.startsWith(item.old)) History.archive(item.target, item.old)
      const dir = path.dirname(item.temp)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!fs.lstatSync(dir).isDirectory() || path.relative(dir, fs.realpathSync.native(dir)))
        throw fail("Unsafe staging directory")
      const fd = fs.openSync(item.temp, "wx", 0o600)
      staged.push(item)
      try {
        fs.writeFileSync(fd, item.text, "utf8")
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      if (Partner.readLocal(item.temp, item.limit) !== item.text) throw fail("Failed to stage draft")
    }
    signal?.throwIfAborted()
    for (const item of plans) unchanged(item)
    before?.()
    for (const item of plans) {
      fs.renameSync(item.temp, item.file)
      staged.shift()
      if (Partner.readLocal(item.file, item.limit) !== item.text) throw fail("Verify saved draft before retrying")
    }
  } finally {
    for (const item of staged) fs.rmSync(item.temp, { force: true })
  }
}

export const save = Effect.fnUntraced(function* (ctx: Tool.Context, changes: readonly Change[], before?: () => void) {
  const saved = new Set<string>()
  const managed = changes.filter((change) => locate(change.filePath) || (change.movePath && locate(change.movePath)))
  if (!managed.length) return { saved, notice: "" }
  const owner = yield* binding(ctx)
  const key = yield* attempt(() => Partner.verifyRoot(owner.root, false))
  const max = yield* projectLimit
  return yield* locked(key, Effect.gen(function* () {
    const plans: Plan[] = []
    for (const change of managed) {
      if (change.type === "delete" || change.movePath || change.oldContent === undefined)
        return yield* Effect.fail(fail("Handoffs must be updated in place"))
      const entry = yield* attempt(() => resolveFile(owner, change.filePath))
      if (plans.some((p) => p.relative === entry.relative)) return yield* Effect.fail(fail("Duplicate handoff in patch"))
      const prior = seen.get(`${ctx.sessionID}/${key}/${entry.target.soul ?? ""}`)
      if (prior?.version !== History.fingerprint(change.oldContent))
        return yield* Effect.fail(fail("Read the latest draft before editing and merge any changes"))
      const limit = entry.target.soul ? Soul.MAX_SOUL_BYTES : max
      plans.push(yield* plan(entry, change.oldContent, change.newContent, limit))
      saved.add(change.filePath)
    }
    yield* attempt(() => commit(plans, before, ctx.abort))
    const notice = plans.map((p) => remember(ctx, p.target, p.text, p.limit, p.old)).join("")
    return { saved, notice }
  }))
})

// Out-of-session repair must still work when Partner.open cannot create a new session.
export const maintenance = Effect.fn("WorkspacePartner.maintenance")(function* (options: {
  soul?: string
  query?: string
  date?: string
  backup?: boolean
  restore?: string
  expect?: string
  pinLines?: number
}) {
  const root = projectRoot(yield* InstanceState.context)
  const entry = yield* attempt(() => targetFile(root, options.soul))
  const limit = options.soul ? Soul.MAX_SOUL_BYTES : yield* projectLimit
  const target = entry.target
  return yield* locked(target.key, Effect.gen(function* () {
    yield* Partner.checkPrivate(root, [marker, entry.relative])
    const old = yield* attempt(() => Partner.readLocal(entry.file, rescueLimit))
    const version = History.fingerprint(old)
    const status = `${entry.relative}: ${Buffer.byteLength(old)}/${limit} B current=${version}`
    if (options.expect !== undefined && version !== options.expect)
      return yield* Effect.fail(fail("Draft changed; inspect the current version again"))
    if (options.restore !== undefined || options.pinLines !== undefined) {
      if (!options.expect) return yield* Effect.fail(fail("Inspect first, then pass --expect <current>"))
      if (options.pinLines !== undefined) {
        const n = options.pinLines
        const lines = old.match(/[^\n]*\n|[^\n]+$/g) ?? []
        const base = lines.slice(0, n).join("")
        if (!target.soul || !Number.isSafeInteger(n) || n < 1 || n > lines.length ||
          !Soul.parseWorkspaceSoul(entry.file, base, target.soul)?.content)
          return yield* Effect.fail(fail("Choose a valid original Soul prefix including the metadata and body"))
        yield* attempt(() => History.pinBase(target, base))
        return `${status}\nProtected the first ${n} lines.`
      }
      const text = yield* attempt(() => History.load(target, options.restore ?? ""))
      const item = yield* plan(entry, old, text, limit, true)
      yield* attempt(() => commit([item]))
      return `${entry.relative}: restored ${options.restore}; previous=${version}`
    }
    if (options.backup) {
      yield* attempt(() => History.archive(target, old))
      return `${status}\nArchived ${version}`
    }
    const base = target.soul ? yield* attempt(() => History.baseLength(target, old)) : undefined
    const protectedBytes = base === undefined ? "unknown" : Buffer.byteLength(old.slice(0, base))
    const hits = yield* attempt(() => History.search(target, options))
    return `${status}${target.soul ? ` baseBytes=${protectedBytes}` : ""}\n${hits}`
  }))
})
