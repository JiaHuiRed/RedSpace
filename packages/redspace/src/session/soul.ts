import { Effect } from "effect"
import { createHash } from "node:crypto"
import * as Log from "@redcode-ai/core/util/log"
import { MAX_SOUL_BYTES, type Info } from "@/soul/schema"
import type { Interface as SoulService } from "@/soul"
import type { Interface as CompanionService } from "@/companion/companion"
import type { Storage } from "@/storage/storage"
import { WorkspacePartner } from "./workspace-partner"
import { PromptCaches } from "./prompt-caches"
import { Database } from "@/storage/db"
import { SessionTable, SoulVersionTable } from "./session.sql"
import { eq, sql } from "drizzle-orm"

const log = Log.create({ service: "session.soul" })
const MAX_LABEL_BYTES = 256
const defaultCommitPrefix = "Red"
export const MAX_SOUL_PROMPT_BYTES = MAX_SOUL_BYTES + MAX_LABEL_BYTES + 4

function boundedLabel(value: string | undefined) {
  let result = ""
  let size = 0
  for (const char of value?.trim() ?? "") {
    const charSize = Buffer.byteLength(char, "utf8")
    if (size + charSize > MAX_LABEL_BYTES) break
    result += char
    size += charSize
  }
  return result
}

export type Snapshot = {
  id: string
  chat?: { companionID?: string }
  partner?: WorkspacePartner.Snapshot
  hash?: string
  info?: Info
  prompt: string
  commitPrefix: string
  missingWarned: boolean
}

export function hashSoul(info: Info) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        info.id,
        boundedLabel(info.name),
        boundedLabel(info.displayName),
        boundedLabel(info.commitPrefix),
        info.content,
      ]),
      "utf8",
    )
    .digest("hex")
}

export function saveSoulVersion(info: Info) {
  if (Buffer.byteLength(info.content, "utf8") > MAX_SOUL_BYTES) return undefined
  const hash = hashSoul(info)
  Database.use((db) =>
    db
      .insert(SoulVersionTable)
      .values({
        hash,
        soul_id: info.id,
        name: boundedLabel(info.name),
        display_name: boundedLabel(info.displayName),
        commit_prefix: boundedLabel(info.commitPrefix),
        body: info.content,
        created_at: Date.now(),
      })
      .onConflictDoNothing()
      .run(),
  )
  return hash
}

// Read a snapshot without populating or refreshing the main session's prompt caches.
export function readSoulVersion(id: string | undefined, hash: string): Info | undefined {
  const version = Database.use((db) => db.select().from(SoulVersionTable).where(eq(SoulVersionTable.hash, hash)).get())
  if (!version || version.soul_id !== id || Buffer.byteLength(version.body, "utf8") > MAX_SOUL_BYTES) return undefined
  const info = {
    id: version.soul_id,
    name: version.name,
    displayName: version.display_name ?? "",
    commitPrefix: version.commit_prefix ?? "",
    path: "",
    content: version.body,
  }
  return hashSoul(info) === hash ? info : undefined
}

export function render(info: Info) {
  const name = boundedLabel(info.displayName) || boundedLabel(info.name)
  const displayName = name || "AI"
  return {
    displayName,
    commitPrefix: boundedLabel(info.commitPrefix) || name || defaultCommitPrefix,
    prompt: `# ${displayName}\n\n${info.content}`,
  }
}

export function sessionSoul(
  sessionID: string,
  soulID: string | undefined,
  souls: Pick<SoulService, "get">,
  companions?: Pick<CompanionService, "getSoul">,
  storage?: Storage.Interface,
) {
  const lookup = Effect.fnUntraced(function* (id: string, chat: Snapshot["chat"]) {
    if (!chat) return yield* souls.get(id)
    if (!chat.companionID || !companions) return undefined
    const owned = yield* companions.getSoul(chat.companionID).pipe(Effect.orElseSucceed(() => undefined))
    return owned?.id === id ? owned : undefined
  })
  return Effect.gen(function* () {
    let snapshot = PromptCaches.souls.get(sessionID)
    if (!snapshot) {
      const row = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .select({
              soul: SessionTable.soul,
              soul_body_hash: SessionTable.soul_body_hash,
              mode: SessionTable.mode,
              companionID: SessionTable.companion_id,
            })
            .from(SessionTable)
            .where(sql`${SessionTable.id} = ${sessionID}`)
            .get(),
        ),
      )
      // 261008 Red 缓存可在调用方检查后回收，冷读必须以持久会话归属为准。
      const pinnedID = row ? row.soul ?? undefined : soulID
      const pinnedHash = row?.soul_body_hash ?? undefined
      const chat = row?.mode === "chat" ? { companionID: row.companionID ?? undefined } : undefined
      const partner = !chat && row && storage ? yield* WorkspacePartner.restore(storage, sessionID) : undefined
      const versionInfo = pinnedHash ? yield* Effect.sync(() => readSoulVersion(pinnedID, pinnedHash)) : undefined
      if (pinnedHash && !versionInfo) log.warn("pinned soul version is missing or invalid", { sessionID, soulID: pinnedID, hash: pinnedHash })
      const info = versionInfo ?? (pinnedID && !partner ? yield* lookup(pinnedID, chat) : undefined)
      const valid =
        info &&
        Buffer.byteLength(info.content, "utf8") <= MAX_SOUL_BYTES &&
        (!chat || !pinnedHash || versionInfo || hashSoul(info) === pinnedHash)
          ? info
          : undefined
      const rendered = valid ? render(valid) : undefined
      snapshot = {
        id: pinnedID ?? "",
        chat,
        partner,
        hash: pinnedHash,
        info: valid,
        commitPrefix: rendered?.commitPrefix ?? defaultCommitPrefix,
        prompt: partner?.version === 2 ? "" : rendered?.prompt ??
          `# Session identity\n${pinnedID ? `The pinned Soul "${boundedLabel(pinnedID)}" is unavailable.` : "No Soul is bound."} Keep the session binding; do not infer identity from client or use another Soul.`,
        missingWarned: false,
      }
      PromptCaches.souls.set(sessionID, snapshot)
      if (pinnedID && !valid) {
        log.warn("pinned soul is missing or invalid", { sessionID, soulID: pinnedID })
        snapshot.missingWarned = true
      }
    } else if (!snapshot.partner && snapshot.id && !snapshot.missingWarned && !(yield* lookup(snapshot.id, snapshot.chat))) {
      // Keep the original session snapshot: file removal warns, but never changes identity mid-session.
      log.warn("cached pinned soul file is missing or invalid", { sessionID, soulID: snapshot.id })
      snapshot.missingWarned = true
    }
    return snapshot
  })
}
