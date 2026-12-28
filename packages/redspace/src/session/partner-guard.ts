import { EffectFlock } from "@redcode-ai/core/util/effect-flock"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { InstanceState } from "@/effect/instance-state"
import { projectRoot } from "@/project/root"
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
const fail = (msg: string) => new Error(`RedSpace.md: ${msg}`)
const attempt = <A>(fn: () => A) => Effect.try({ try: fn, catch: (e) => fail(errorMessage(e)) })

// A prompt pin can be much older than the last read by the editor.
const seen = new Map<string, string>()
function remember(session: string, file: string, text: string) {
  const id = `${session}/${file}`
  seen.delete(id)
  seen.set(id, History.fingerprint(text))
  if (seen.size > MAX_SESSIONS) seen.delete(seen.keys().next().value ?? "")
}

function matches(file: string) {
  return /[\\/]\.red(?:code|space)[\\/]RedSpace\.md$/i.test(file)
}

export const onRead = Effect.fnUntraced(function* (ctx: Tool.Context, file: string, text: string) {
  if (matches(file)) remember(ctx.sessionID, file, text)
  return ""
})

function entry(root: string) {
  const relative = Partner.relative()
  return { root, relative, file: path.join(root, relative), target: { key: Partner.key(root) } }
}

const binding = Effect.fnUntraced(function* (ctx: Tool.Context) {
  const root = projectRoot(yield* InstanceState.context)
  const row = Database.use((db) => db.select({ mode: SessionTable.mode, parent: SessionTable.parent_id })
    .from(SessionTable).where(eq(SessionTable.id, ctx.sessionID)).get())
  const snapshot = yield* Partner.restore(yield* Storage.Service, ctx.sessionID)
  if (row?.mode !== "code" || row.parent || !snapshot?.file ||
      snapshot.file !== Partner.relative() || path.relative(root, snapshot.root))
    return yield* Effect.fail(fail("Use a main Code session in this workspace"))
  return yield* attempt(() => entry(root))
}, Effect.provide(Storage.defaultLayer))

// Diaries use normal file edits, not the draft's snapshot or version archive.
export const checkDiary = Effect.fnUntraced(function* (ctx: Tool.Context, changes: readonly Pick<Change, "filePath" | "movePath">[]) {
  const files: string[] = []
  for (const { filePath, movePath } of changes) {
    if (Partner.isDiary(filePath)) {
      if (movePath && !Partner.isDiary(movePath)) return yield* Effect.fail(fail("Keep diary entries in the private diary directory"))
      files.push(filePath)
    }
    if (movePath && Partner.isDiary(movePath)) files.push(movePath)
  }
  if (!files.length) return
  const current = yield* binding(ctx)
  const docs = path.join(path.dirname(current.file), "docs")
  const dir = path.join(docs, "diary")
  if (files.some((file) => path.relative(dir, path.dirname(file))))
    return yield* Effect.fail(fail("Use this workspace's diary directory"))
  const relative = files.map((file) => path.relative(current.root, file).replaceAll("\\", "/"))
  yield* Partner.checkPrivate(current.root, relative).pipe(
    Effect.mapError((error) => fail(`${error.message}. Check /docs/diary/ in ${path.posix.dirname(current.relative)}/.gitignore and confirm the file is untracked.`)),
  )
  yield* attempt(() => {
    for (const folder of [docs, dir]) {
      const stat = fs.lstatSync(folder, { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) throw new Error("Use a local diary directory without links")
    }
    for (const file of files) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false })
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Use a private diary file without links")
    }
  })
})

export const history = Effect.fnUntraced(function* (ctx: Tool.Context, options: { query?: string; date?: string }) {
  const current = yield* binding(ctx)
  yield* ctx.ask({ permission: "read", patterns: [current.file], always: [], metadata: { filepath: current.file } })
  return yield* attempt(() => History.search(current.target, options))
})

function locked<A>(key: string, operation: Effect.Effect<A, Error>) {
  return EffectFlock.Service.use((lock) => lock.withLock(operation, `partner:${key}`)).pipe(
    Effect.provide(EffectFlock.defaultLayer),
    Effect.mapError((e) => fail(errorMessage(e))),
  )
}

const commit = Effect.fnUntraced(function* (current: ReturnType<typeof entry>, old: string, text: string,
  before?: () => void, signal?: AbortSignal) {
  const { root, relative, file, target } = current
  if (Buffer.byteLength(text) > Partner.maxBytes)
    return yield* Effect.fail(fail("Over 48 KiB. Move longer material into linked docs."))
  const temp = `${path.posix.dirname(relative)}/.partner-${randomUUID()}.tmp`
  yield* Partner.checkPrivate(root, [relative, temp])
  yield* attempt(() => {
    const pending = path.join(root, temp)
    fs.writeFileSync(pending, text, { flag: "wx", mode: 0o600, flush: true })
    try {
      signal?.throwIfAborted()
      if (Partner.key(root) !== target.key || Partner.readLocal(file, rescueLimit) !== old)
        throw fail("Read the latest draft and merge the changes")
      History.archive(target, old)
      before?.()
      fs.renameSync(pending, file)
    } finally {
      fs.rmSync(pending, { force: true })
    }
  })
})

export const save = Effect.fnUntraced(function* (ctx: Tool.Context, changes: readonly Change[], before?: () => void) {
  const saved = new Set<string>()
  const managed = changes.filter((change) => matches(change.filePath) || (change.movePath && matches(change.movePath)))
  if (!managed.length) return { saved, notice: "" }
  const current = yield* binding(ctx)
  const change = managed[0]
  const old = change.oldContent
  if (managed.length !== 1 || path.relative(current.file, change.filePath) || change.type === "delete" ||
      change.movePath || old === undefined)
    return yield* Effect.fail(fail("Update the workspace file in place"))
  if (seen.get(`${ctx.sessionID}/${change.filePath}`) !== History.fingerprint(old))
    return yield* Effect.fail(fail("Read the latest draft before editing and merge any changes"))
  yield* locked(current.target.key, commit(current, old, change.newContent, before, ctx.abort))
  remember(ctx.sessionID, change.filePath, change.newContent)
  saved.add(change.filePath)
  return { saved, notice: "" }
})

export const maintenance = Effect.fn("WorkspacePartner.maintenance")(function* (options: {
  query?: string
  date?: string
  backup?: boolean
  restore?: string
  expect?: string
}) {
  const root = projectRoot(yield* InstanceState.context)
  const current = yield* attempt(() => entry(root))
  const { relative, file, target } = current
  return yield* locked(target.key, Effect.gen(function* () {
    yield* Partner.checkPrivate(root, [relative])
    const old = yield* attempt(() => Partner.readLocal(file, rescueLimit))
    const version = History.fingerprint(old)
    const status = `${relative}: ${Buffer.byteLength(old)}/${Partner.maxBytes} B current=${version}`
    const restore = options.restore
    if (restore !== undefined) {
      if (options.expect !== version) return yield* Effect.fail(fail("Inspect first, then pass --expect <current>"))
      const text = yield* attempt(() => History.load(target, restore))
      yield* commit(current, old, text)
      return `${relative}: restored ${restore}, previous=${version}`
    }
    if (options.backup) {
      yield* attempt(() => History.archive(target, old))
      return `${status}\nArchived ${version}`
    }
    return `${status}\n${yield* attempt(() => History.search(target, options))}`
  }))
})
