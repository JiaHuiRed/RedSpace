import { createHash } from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Global } from "@redcode-ai/core/global"
import { isRecord } from "@/util/record"
import { ComputerPrivacy } from "./computer-privacy"
import type { NoticePosition, ShellNotice } from "./request-notices"

// 261029 Red 会话级 prompt 钉住的磁盘延伸：把冷组装定型的工具定义与 MCP guide 落盘，
// 重启续接时优先恢复，让「重启后重建的前缀」与「未重启时钉住的前缀」逐字节一致。
//
// 动机（261029 实测 ses_ffe5e79dfe72dffepQHyeFoM1yyZjy）：关闭 exe 35 秒后重进同一会话，
// 供应商报告的缓存命中率 99.7% → 0，321k token 全价重建。根因不是供应商缓存过期——
// 进程内钉住（PromptCaches.tools / SystemCache.mcpGuide）随进程消失，续接重组时 MCP
// 工具定义与自述已随服务器升级（jcodemunch 当天更新，system 段 +51B / tools 段 +64B），
// 供应商逐字节比对失败。本文件把 prompt-caches 的会话内钉住语义原样延伸到磁盘：
//   - settle（压缩结算）只作废消息快照，保留 system/tools，见 prompt-caches.ts
//   - 261222 Red 内存回收（evictor 的 1h TTL）不再连盘上 pin 一起删。空档 1h+ 后冷恢复仍要
//     靠旧 system/消息快照保住前缀：本机实测空档 108 分钟重建 system（会话中途改过
//     MEMORY.md，+555B）导致 152k token 全量 miss；而同一前缀空档 74 分钟仍有命中。
//     删除会话时主动清理磁盘副本，另有按时间和数量的定期修剪。

// 261029 Red v2：v1 落盘的 inputSchema 是 AI SDK Schema 对象序列化后的残缺对象
// （丢 Symbol 标记只剩 { jsonSchema: ... }），消费端重建会发出双层嵌套 schema。
// v2 起落盘纯 JSON Schema 数据（见 extractSchema），旧格式靠版本号整体弃用回退现算。
//
// 261117 Red v3（0.19.1 审计 F-07）：v2 只钉工具定义，消息侧仍只在内存。冷恢复时
// msgPin 为空 → 历史消息重新走 messages.transform，而插件（memory-recall）按会话 seen
// 去重、非幂等 → 同一条消息两次 pin 长度不同（实测 1776 vs 80）→ 历史中段改写、
// 整段 prefix 全价重建。v3 把已钉住的消息 parts 一并落盘，冷恢复优先复用。
// 决策：docs/notes/implemented/feature/2026-11-17-prompt-pin-messages.md
const VERSION = 3

// 261122 Red 会话消息与系统快照分别限额。系统快照超限时由冷组装重建，截断会改变前缀。
const MESSAGE_BYTES_MAX = 512 * 1024
const SYSTEM_BYTES_MAX = 256 * 1024
// 内存与磁盘共用空闲复用窗口。参考 DeepInfer 的 Agent 缓存周期，实际命中取决于服务端。
export const PIN_TTL_MS = 72 * 60 * 60 * 1000

export type SystemPin = {
  scope: string
  env: string[]
  instructions: string[]
  skills?: string
  skillScope?: string
  skillNames?: string
}

// Active goals too large for a snapshot rehydrate from Goal.Service at the same message.
export type GoalNotice = { anchor: string } & ({ text: string } | { digest: string })
export const GOAL_NOTICES_MAX = 8
export const GOAL_NOTICE_BYTES = 8192
// Bound the disk supplement independently of packed message parts.
const RECEIPT_BATCHES_MAX = 32

export interface Pin {
  version: number
  sessionID: string
  savedAt: number
  tools: Record<string, { description: string; inputSchema: unknown }>
  mcpGuide?: string
  system?: SystemPin
  /** 已钉住消息的 parts 快照，按消息 ID 索引。冷恢复灌回 msgPin，避免重新 transform。 */
  messages?: Record<string, unknown[]>
  /** Separate from messages so older readers never send attachment references as parts. */
  referencedMessages?: Record<string, unknown[]>
  transformed?: string[]
  goalNotices?: GoalNotice[]
  receipts?: ShellNotice[]
  /** 快照对应的 native compaction 版本；不匹配时整份消息快照作废。 */
  nativeRevision?: string
  /** 已结算的图片驱逐 part key。冷恢复原样沿用，不再按当前历史尾部重数。 */
  evicted?: string[]
}

// 261029 Red 路径可覆盖（测试隔离）：每次取值而非模块加载时定，照 prefix-probe 的模式
const dir = () => process.env["REDCODE_PROMPT_PIN_DIR"] || path.join(Global.Path.data, "prompt-pin")

function sanitize(name: string) {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_")
}

const file = (sessionID: string) => path.join(dir(), `${sanitize(sessionID)}.json`)

// 写盘串成一条链：save/drop 是异步 fire-and-forget，但保持彼此顺序；flush 供测试排空
let writeChain: Promise<void> = Promise.resolve()
export const flush = () => writeChain
// 同一会话可能连续结算，只有最后一次落盘可以解除读屏障。
const settling = new Map<string, symbol>()

function clearMessages(pin: Pin) {
  delete pin.messages
  delete pin.referencedMessages
  delete pin.transformed
  delete pin.goalNotices
  delete pin.receipts
  delete pin.nativeRevision
}

type History = readonly { info: { id: string; sessionID: string }; parts: readonly unknown[] }[]

/**
 * 同步读会话 pin。缺失/损坏/版本或会话不匹配都返回 undefined——调用方回退现算，
 * 行为与本特性部署前完全一致。只在冷缓存轮次被调用（cachedTools/cachedSystem 命中时
 * 短路），不在热路径上。
 */
export function load(sessionID: string, history?: History): Pin | undefined {
  const pin = readPin(sessionID)
  if (!pin) return
  if (settling.has(sessionID)) clearMessages(pin)
  if (!pin.referencedMessages) return pin
  // Resolve against this session's unmodified database projection only. A miss discards
  // the entire override, so text and its attachments can never come from different turns.
  const refs = pin.referencedMessages
  delete pin.referencedMessages
  const restored = new Map(Object.entries(pin.messages ?? {}))
  for (const message of history ?? []) {
    const id = message.info.id
    if (message.info.sessionID !== sessionID || !Object.hasOwn(refs, id)) continue
    const saved = refs[id]
    if (!Array.isArray(saved) || saved.some(isTypingPart) || message.parts.some(isTypingPart)) continue
    if (!saved.some((item) => isRecord(item) && item.type === "attachment-ref")) continue
    const parts = saved.map((item) => {
      if (!isRecord(item) || item.type !== "attachment-ref") return item
      const source = message.parts.find((part) => isRecord(part) && part.id === item.id)
      return restoreAttachment(item, source, sessionID, id)
    })
    if (parts.every(isRecord)) restored.set(id, structuredClone(parts))
  }
  pin.messages = Object.fromEntries(restored)
  pin.transformed = pin.transformed?.filter((id) => restored.has(id))
  return pin
}

function readPin(sessionID: string): Pin | undefined {
  let raw: string
  try {
    raw = fs.readFileSync(file(sessionID), "utf-8")
  } catch {
    // 无 pin 是常态（新会话），读失败等同无 pin
    return undefined
  }
  try {
    const parsed = JSON.parse(raw) as Pin
    if (parsed?.version !== VERSION || parsed.sessionID !== sessionID) return undefined
    // Older Responses sessions saved only the placeholder input type of the freeform tool.
    // Rebuild that tool live; keep the rest of the snapshot subject to the usual validation.
    const patch = parsed.tools?.apply_patch
    if (
      isRecord(patch) && Object.keys(patch).length === 1 &&
      isRecord(patch.inputSchema) && Object.keys(patch.inputSchema).length === 1 && patch.inputSchema.type === "string"
    ) delete parsed.tools.apply_patch
    // 261029 Red 语法合法但结构损坏（tools 为 null/数组/条目缺字段）同样弃用回退：
    // 否则坏 pin 流到消费端的 Object.entries/overlay 上炸掉冷启动轮，违背「损坏一律回退」
    if (
      typeof parsed.tools !== "object" ||
      parsed.tools === null ||
      Array.isArray(parsed.tools) ||
      !Object.values(parsed.tools).every(
        (t) => typeof t === "object" && t !== null && typeof t.description === "string" && "inputSchema" in t,
      )
    )
      return undefined
    if (parsed.system !== undefined && !isSystemPin(parsed.system)) delete parsed.system
    // 261117 Red 消息快照是可选增量：结构不对就单独丢掉，不影响工具 pin 的复用
    if (parsed.messages !== undefined) {
      if (typeof parsed.messages !== "object" || parsed.messages === null || Array.isArray(parsed.messages))
        delete parsed.messages
      else if (!Object.values(parsed.messages).every((parts) => Array.isArray(parts))) delete parsed.messages
    }
    if (!isRecord(parsed.referencedMessages)) delete parsed.referencedMessages
    if (parsed.messages) {
      for (const [id, parts] of Object.entries(parsed.messages)) {
        if (parts.some(isTypingPart)) delete parsed.messages[id]
      }
    }
    if (!parsed.messages || !isStringArray(parsed.transformed)) delete parsed.transformed
    if (parsed.goalNotices !== undefined && (
      !Array.isArray(parsed.goalNotices) || parsed.goalNotices.length > GOAL_NOTICES_MAX ||
      !parsed.goalNotices.every((item, index, items) =>
        item && typeof item.anchor === "string" && item.anchor.length <= 128 &&
        ("text" in item
          ? typeof item.text === "string" && Buffer.byteLength(item.text) <= GOAL_NOTICE_BYTES
          : index === items.length - 1 && typeof item.digest === "string" && /^[a-f0-9]{64}$/.test(item.digest)),
      )
    )) delete parsed.goalNotices
    if (parsed.receipts !== undefined && (
      !Array.isArray(parsed.receipts) || parsed.receipts.length > RECEIPT_BATCHES_MAX ||
      !parsed.receipts.every((item) =>
        item && typeof item.anchor === "string" && /^msg_[a-zA-Z0-9_-]{1,124}$/.test(item.anchor) &&
        isStringArray(item.lines) && item.lines.length > 0 && item.lines.length <= 16 &&
        item.lines.every((line) => line.length <= 96 &&
          /^background-[a-zA-Z0-9_-]+: (?:stopped: )?(?:exit (?:-?\d+|unknown)|signal [A-Z0-9]+)$/.test(line)),
      )
    )) delete parsed.receipts
    if (parsed.evicted !== undefined && !isStringArray(parsed.evicted)) delete parsed.evicted
    if (!Number.isSafeInteger(parsed.savedAt)) return undefined
    const age = Date.now() - parsed.savedAt
    if (age < 0 || age > PIN_TTL_MS) return undefined
    return parsed
  } catch {
    // 损坏的 pin 直接弃用：下次冷组装会用新内容覆盖它
    return undefined
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function isSystemPin(system: SystemPin | null) {
  return (
    system !== null &&
    typeof system.scope === "string" &&
    isStringArray(system.env) &&
    isStringArray(system.instructions) &&
    (system.skillScope === undefined || typeof system.skillScope === "string") &&
    (system.skillNames === undefined || typeof system.skillNames === "string") &&
    (system.skills === undefined || typeof system.skills === "string") &&
    Buffer.byteLength(JSON.stringify(system)) <= SYSTEM_BYTES_MAX
  )
}

// 261029 Red inputSchema 运行时是 AI SDK Schema 对象（Symbol 标记 + getter + validate），
// 直接 JSON.stringify 会丢标记只剩 { jsonSchema: ... } 残缺对象——消费端 prepareTools 的
// asSchema() 分派会把它当函数调用直接 TypeError。落盘前提取纯 JSON Schema 数据；
// 已是裸数据的（测试构造/非 SDK 形态）原样保留。
export function extractSchema(value: unknown): unknown {
  if (typeof value === "object" && value !== null && "jsonSchema" in value) {
    const s = (value as { jsonSchema: unknown }).jsonSchema
    if (typeof s === "object" && s !== null) return s
  }
  return value
}

// 261122 Red 优先保存数据库无法复原的改写，从历史开头开始以保住最长前缀。
// 剩余空间仍给近期消息。比可用空间大的改写会被跳过，后面的较小改写仍可入盘。
// 决策更新：docs/notes/implemented/feature/2026-11-17-prompt-pin-messages.md「体积硬上限」节
// Cache only size, not the serialized body. Replacing or dropping a snapshot also drops its cache key.
const pinnedPartBytes = new WeakMap<unknown[], number>()

// Rebuild these messages from the masked session record. This also prevents
// old snapshots from restoring unmasked arguments on a cold restart.
function isTypingPart(value: unknown) {
  return isRecord(value) && value.type === "tool" && ComputerPrivacy.isTyping(value.tool)
}

const digest = (part: unknown) => createHash("sha256").update(JSON.stringify(part)).digest("hex")
// Keyed by the same immutable array as pinnedPartBytes. Do not hash multi-MiB files every step.
const attachmentRefs = new WeakMap<unknown[], unknown[]>()

function inlineFile(value: unknown): value is Record<string, unknown> & { url: string } {
  return isRecord(value) && typeof value.url === "string" && value.url.length >= 64 * 1024 && value.url.startsWith("data:")
}

function attachmentFiles(part: Record<string, unknown>): unknown[] {
  if (part.type === "file") return [part]
  if (part.type === "tool" && isRecord(part.state) && Array.isArray(part.state.attachments)) return part.state.attachments
  return []
}

function attachmentRef(part: unknown) {
  if (!isRecord(part) || typeof part.id !== "string") return part
  const files = attachmentFiles(part)
  if (!files.some(inlineFile)) return part
  // Only the payload is borrowed. Preserve the plugin's filename and metadata in their original key order.
  return {
    type: "attachment-ref",
    id: part.id,
    digest: digest(part),
    files: files.map((file) => inlineFile(file) ? { ...file, url: null } : null),
  }
}

function restoreAttachment(ref: Record<string, unknown>, source: unknown, sessionID: string, messageID: string) {
  if (!isRecord(source) || typeof source.id !== "string" || typeof ref.digest !== "string") return
  if (source.sessionID !== sessionID || source.messageID !== messageID) return
  const files = attachmentFiles(source)
  if (!files.some(inlineFile)) return
  if (files.some((file) => inlineFile(file) && (file.sessionID !== sessionID || file.messageID !== messageID))) return
  // Older references contain only the complete part's digest.
  if (ref.files === undefined) return digest(source) === ref.digest ? source : undefined
  if (!Array.isArray(ref.files) || ref.files.length !== files.length) return
  const restored = ref.files.map((meta, index) => {
    const file = files[index]
    if (meta === null) return file
    if (!inlineFile(file) || !isRecord(meta) || meta.url !== null) return
    if (file.id !== meta.id || file.sessionID !== meta.sessionID || file.messageID !== meta.messageID) return
    if (file.mime !== meta.mime || file.type !== meta.type) return
    const trust = (part: Record<string, unknown>) => isRecord(part.metadata) ? part.metadata.trust : undefined
    if (trust(file) !== trust(meta)) return
    return { ...meta, url: file.url }
  })
  if (!restored.every(isRecord)) return
  const part = source.type === "tool" && isRecord(source.state)
    ? { ...source, state: { ...source.state, attachments: restored } }
    : restored[0]
  return digest(part) === ref.digest ? part : undefined
}

function compactAttachments(parts: unknown[], stable?: boolean) {
  const cached = stable && attachmentRefs.get(parts)
  if (cached) return cached
  const mapped = parts.map(attachmentRef)
  const compact = mapped.some((part, index) => part !== parts[index]) ? mapped : parts
  if (stable) attachmentRefs.set(parts, compact)
  return compact
}

function packMessages(messages: Map<string, unknown[]>, transformed?: ReadonlySet<string>, stableMessages?: boolean) {
  const entries = [...messages].filter(([, parts]) => !parts.some(isTypingPart))
  const changed = entries.filter(([id]) => transformed?.has(id))
  const recent = entries.filter(([id]) => !transformed?.has(id)).reverse()
  const kept = new Set<string>()
  const references = new Map<string, unknown[]>()
  let bytes = 2
  for (const [id, original] of [...changed, ...recent]) {
    const parts = compactAttachments(original, stableMessages)
    let partBytes = stableMessages ? pinnedPartBytes.get(parts) : undefined
    if (partBytes === undefined) {
      partBytes = Buffer.byteLength(JSON.stringify(parts))
      if (stableMessages) pinnedPartBytes.set(parts, partBytes)
    }
    const size = Buffer.byteLength(JSON.stringify(id)) + partBytes + 2 +
      (parts !== original && !references.size ? 2 : 0)
    if (size + 2 > MESSAGE_BYTES_MAX) continue
    if (bytes + size > MESSAGE_BYTES_MAX) {
      if (transformed?.has(id)) continue
      break
    }
    bytes += size
    kept.add(id)
    if (parts !== original) references.set(id, parts)
  }
  if (kept.size === 0) return {}
  return {
    messages: Object.fromEntries(entries.filter(([id]) => kept.has(id) && !references.has(id))),
    ...(references.size ? { referencedMessages: Object.fromEntries(references) } : {}),
    transformed: changed.flatMap(([id]) => (kept.has(id) ? [id] : [])),
  }
}

export function save(input: {
  sessionID: string
  tools: Map<string, { description: string; inputSchema: unknown }>
  mcpGuide: string | undefined
  system?: SystemPin
  messages?: Map<string, unknown[]>
  /** Opt in only for pinned snapshots that are replaced rather than mutated. */
  stableMessages?: boolean
  transformed?: ReadonlySet<string>
  goalNotices?: GoalNotice[]
  notices?: readonly NoticePosition[]
  nativeRevision?: string
  evicted?: readonly string[]
}): void {
  const receipts = input.notices?.filter((item) => "lines" in item).slice(-RECEIPT_BATCHES_MAX)
  const pin: Pin = {
    version: VERSION,
    sessionID: input.sessionID,
    savedAt: Date.now(),
    tools: Object.fromEntries(
      [...input.tools].map(([k, t]) => [k, { description: t.description, inputSchema: extractSchema(t.inputSchema) }]),
    ),
    ...(input.mcpGuide !== undefined ? { mcpGuide: input.mcpGuide } : {}),
    ...(input.system && isSystemPin(input.system) ? { system: input.system } : {}),
    ...(input.messages ? packMessages(input.messages, input.transformed, input.stableMessages) : {}),
    ...(input.goalNotices?.length ? { goalNotices: input.goalNotices } : {}),
    ...(receipts?.length ? { receipts } : {}),
    ...(input.nativeRevision !== undefined ? { nativeRevision: input.nativeRevision } : {}),
    ...(input.evicted?.length ? { evicted: [...input.evicted] } : {}),
  }
  // 短命 CLI 可能永远累积不到 200 次写入。首次写入也清理，在入队时定格避免重复扫描。
  const shouldPrune = writes++ % PRUNE_EVERY === 0
  writeChain = writeChain
    .then(async () => {
      await AppFileSystem.writeFileAtomic(file(input.sessionID), JSON.stringify(pin), 0o600)
      if (shouldPrune) await prune()
    })
    .catch(() => {}) // 写失败不影响请求主路径：最坏下次重启没有 pin，多付一次全价重建（即部署前行为）
}

/** 显式删除会话时清理 pin（Session.remove）。内存回收不删：空档后冷恢复还要靠它保前缀。失败留孤儿文件无害：同 id 未来 save 会覆盖。 */
export function drop(sessionID: string): void {
  writeChain = writeChain
    .then(() => fsp.rm(file(sessionID), { force: true }))
    .catch(() => {}) // 回收路径上的清理，失败不追溯
}

/**
 * 261117 Red compaction 结算：只丢消息快照，工具定义与 MCP guide 继续复用。
 * 压缩改写必须在下一轮生效——消息快照若留在磁盘，冷恢复会把它钉回去，
 * 压缩白做且可能撑爆上下文预算。settle 语义见 prompt-caches.ts。
 */
export function dropMessages(sessionID: string): void {
  // 冷会话压缩后可能立即续跑，磁盘写入排队期间也必须让 load 看不到旧消息。
  const token = Symbol()
  settling.set(sessionID, token)
  writeChain = writeChain
    .then(async () => {
      const pin = readPin(sessionID)
      if (!pin?.messages && !pin?.referencedMessages && !pin?.goalNotices && !pin?.receipts) return
      clearMessages(pin)
      pin.savedAt = Date.now()
      await AppFileSystem.writeFileAtomic(file(sessionID), JSON.stringify(pin), 0o600)
    })
    // 无法替换时尽量移除过时的快照，后续请求可从数据库重新组装。
    .catch(() => fsp.rm(file(sessionID), { force: true }).catch(() => {}))
    .finally(() => {
      if (settling.get(sessionID) === token) settling.delete(sessionID)
    })
}

// 原子替换会更新 mtime，定期按文件时间回收过期副本，避免在写入队列中解析数百份历史。
// 复用资格始终由 readPin 按 savedAt 判断。
const DISK_MAX = 500
const PRUNE_EVERY = 200
let writes = 0

async function prune() {
  // 目录尚不存在视为无可修剪
  const root = dir()
  const names = await fsp.readdir(root).catch(() => [] as string[])
  const stats = await Promise.all(
    names
      .filter((name) => /^[a-zA-Z0-9_-]+\.json$/.test(name))
      .map((name) =>
        fsp.stat(path.join(root, name)).then(
          (stat) => ({ name, at: stat.mtimeMs }),
          () => undefined,
        ),
      ),
  )
  const cutoff = Date.now() - PIN_TTL_MS
  const stale = stats
    .filter((entry) => entry !== undefined)
    .sort((a, b) => b.at - a.at)
    .filter((entry, index) => entry.at < cutoff || index >= DISK_MAX)
  await Promise.all(stale.map((x) => fsp.rm(path.join(root, x.name), { force: true }).catch(() => {})))
}

export * as PromptPin from "./prompt-pin"
