import type { ModelMessage, Tool } from "ai"
import * as Log from "@redcode-ai/core/util/log"
import { isRecord } from "@/util/record"
import { MAX_SESSIONS, SESSION_TTL_MS, sessionEvictor } from "@/util/session-evictor"
import { PromptPin, type SystemPin, type GoalNotice } from "./prompt-pin"
import type { Snapshot as SoulSnapshot } from "./soul"
import type { StreamInput } from "./llm"
import type { SearchProvider } from "./llm/tool-search"
import type { NoticePosition } from "./request-notices"
import type * as SummaryImages from "./summary-images"

const log = Log.create({ service: "prompt-caches" })

type SystemCache = SystemPin & {
  sessionID: string
  modelKey: string
  companion?: string
  companionRevision?: string
  // 260904 cc MCP 服务器自报的用途说明块。与上面几项同样按会话缓存——MCP 是后台连接的，
  // 不缓存的话这段会在会话中途出现，把前缀缓存打掉。没有服务器提供说明时为 undefined。
  mcpGuide: string | undefined
}
type MessagePinCache = {
  sessionID: string
  messages: Map<string, unknown[]>
  transformed: Set<string>
  goalNotices?: GoalNotice[]
  notices?: NoticePosition[]
  nativeRevision?: string
  /** Only a fresh message generation has outstanding image cleanup. */
  imageBoundary?: number
  /** 261202 图片驱逐结算：一张图被判驱逐后固定下来，冷恢复沿用，不在重开后按新的
   *  尾部重数——重数会让同一段历史换个序列化，把整条前缀打断。 */
  evicted: Set<string>
}
type ModelMessagesCache = { sessionID: string; modelKey: string; voiceScope?: string; messages: ModelMessage[] }
type ToolCache = { sessionID: string; defs: Map<string, { description: string; inputSchema: unknown }> }
// 261104 Red 已收到模型响应的主请求快照；modelMsgs 只是下轮组装缓存，不能当作已发送。
// 只存压缩消费的字段，且**不深拷贝**：agent/tools 这类活对象带函数与运行时内部结构，
// 生产上 structuredClone 曾让每个主请求都以「The object can not be cloned」失败
// （261104 回归，日志 service=session.processor）。工具只取供应商转换后的声明，
// 不保留执行器、输入回调或本地发现目录。调用方不得原地改写已发送的 agent。
// 决策：docs/notes/implemented/feature/2026-10-10-native-compaction.md
export type RequestSnapshot = {
  sessionID: string
  modelKey: string
  variant?: string
  search?: SearchProvider
  /** Only the reference layout, never the original text, plugin additions or attachments. */
  unreferenced?: ReadonlySet<string>
  /** Only acknowledged user image fingerprints. Never retain attachment bytes. */
  images?: SummaryImages.Snapshot
  /** 主请求实际使用的 agent：压缩沿用它，最终 system 的第一段才与主请求一致。 */
  agent: StreamInput["agent"]
  permission?: StreamInput["permission"]
  parentSessionID?: string
  userSystem?: StreamInput["user"]["system"]
  userTools?: StreamInput["user"]["tools"]
  system: string[]
  tools: Record<string, Tool>
}
type PromptCacheState = {
  system: Map<string, Map<string, SystemCache>>
  msgPin: Map<string, MessagePinCache>
  modelMsgs: Map<string, Map<string, ModelMessagesCache>>
  tools: Map<string, ToolCache>
  request: Map<string, RequestSnapshot>
  souls: Map<string, SoulSnapshot>
  // 260819 cc audit：会话最后一次被使用的时刻，供 TTL/数量回收用。跟四个缓存放同一个
  // globalThis 槽 —— 分开放会让「模块被实例化多次」时各实例按各自的视图回收共享的缓存。
  seen: Map<string, number>
}

// 260617 Red session-level caches: snapshot once per session to stabilize system prompt for prefix caching.
// Without caching, instruction.system() re-reads disk every turn — any file change (MEMORY.md, AGENTS.md,
// skill files) mutates the system prompt and invalidates DeepSeek prefix cache mid-session.
// 260620 Red use globalThis for cache storage — bun compile may instantiate module multiple times,
// causing module-level `let` to be duplicated across instances. globalThis ensures single shared cache.
// 260811 cc audit R4: 从 prompt.ts 抽出为独立模块，让 compact 边界的"分代结算"可以被
// 会话循环调用而不制造循环依赖。
const globalWithCaches = globalThis as typeof globalThis & { __rc_prompt_caches?: PromptCacheState }
export const PromptCaches = (globalWithCaches.__rc_prompt_caches ??= {
  system: new Map<string, Map<string, SystemCache>>(),
  msgPin: new Map<string, MessagePinCache>(),
  modelMsgs: new Map<string, Map<string, ModelMessagesCache>>(),
  // 260706 Red cache tool definitions (description+inputSchema) for prefix stability.
  // Skills use the permission-scoped snapshot in SystemPin. Other tool descriptions
  // remain fixed if files or agent descriptions change mid-session.
  // 260804 Red tools cache is model-agnostic (descriptions come from disk, not model) — no modelKey.
  tools: new Map<string, ToolCache>(),
  request: new Map<string, RequestSnapshot>(),
  souls: new Map<string, SoulSnapshot>(),
  seen: new Map<string, number>(),
})
// 老实例先建好对象、新实例只拿到引用时补齐字段（`??=` 只认整个对象存不存在）
PromptCaches.seen ??= new Map<string, number>()
PromptCaches.souls ??= new Map<string, SoulSnapshot>()

// 261104 Red 压缩请求的前缀复用：只返回与该模型、同一推理档位匹配的主请求快照。
// 模型切换、variant 切换或快照已被回收时返回 undefined，调用方退回独立请求。
export function requestSnapshot(sessionID: string, modelKey: string, variant?: string, search?: SearchProvider) {
  // 原生压缩可以在本轮首次 touch 之前启动。
  expireIdleSession(sessionID, Date.now())
  const snapshot = PromptCaches.request.get(sessionID)
  if (!snapshot || snapshot.modelKey !== modelKey || snapshot.variant !== variant || snapshot.search !== search) return undefined
  return snapshot
}

export function recordRequest(input: RequestSnapshot) {
  PromptCaches.request.set(input.sessionID, {
    ...input,
    system: [...input.system],
    tools: Object.fromEntries(Object.entries(input.tools).map(([name, tool]) => [name,
      tool.type === "provider"
        ? { type: tool.type, id: tool.id, args: tool.args, inputSchema: tool.inputSchema,
            isProviderExecuted: tool.isProviderExecuted, providerOptions: tool.providerOptions }
        : { description: tool.description, inputSchema: tool.inputSchema, strict: tool.strict, providerOptions: tool.providerOptions },
    ])),
  })
}

// 260811 cc audit R4 分代结算（哥哥拍板：缓存优先）：
// msgPin/modelMsgs 把已发送的消息钉死在首次快照上——这是前缀缓存的命根子，但也意味着
// 一切对旧消息的改写（compaction prune 打的 compacted 标记、DCP 的压缩改写）在平时
// 全部被钉回去、不生效。这不是 bug 而是取舍：改写必然从改写点起炸掉前缀缓存。
// 结算点选在 compact 边界——摘要重写反正要重建缓存，累积改写搭同一班车等于免费：
//   soft(0.6)  提醒，不动前缀
//   prune(0.8) 只记账（标记入库，prompt 仍走钉死快照）
//   compact    结算：丢弃 msgPin/modelMsgs → 下一轮从库里重新钉（prune 标记、DCP 改写
//              一并生效），内存里的整套快照双份同时释放
// system/tools 两个缓存与消息历史无关，不参与结算。
export function settlePromptCaches(sessionID: string, reason: string) {
  // 261117 Red F-07：消息快照必须同步作废。压缩改写在内存结算后于下一轮生效，
  // 磁盘快照若留着，冷恢复会把它钉回去——压缩白做且可能撑爆上下文预算。
  // system/tools/mcpGuide 与消息历史无关，不参与结算（见 prompt-pin.ts）。
  PromptPin.dropMessages(sessionID)
  const dropped = dropMessageCaches(sessionID)
  if (dropped > 0) log.info("settled", { sessionID, reason, droppedEntries: dropped })
  return dropped
}

/** 只摘内存里的两个消息缓存。261222 从 settlePromptCaches 抽出：evict 要留盘上消息快照。 */
function dropMessageCaches(sessionID: string) {
  let dropped = 0
  const msgPin = PromptCaches.msgPin.get(sessionID)
  if (msgPin) {
    dropped += msgPin.messages.size
    PromptCaches.msgPin.delete(sessionID)
  }
  const modelMsgs = PromptCaches.modelMsgs.get(sessionID)
  if (modelMsgs) {
    dropped += Array.from(modelMsgs.values()).reduce((total, cache) => total + cache.messages.length, 0)
    PromptCaches.modelMsgs.delete(sessionID)
  }
  return dropped
}

// 260819 cc audit：会话维度此前零回收。settlePromptCaches 只删 msgPin/modelMsgs，
// system/tools 没有任何删除点，全仓也没有订阅 Session.Event.Deleted 做缓存清理——
// 四个 Map 按会话数只增不减。CLI 无影响（进程即会话），但 GUI sidecar 与 `serve`
// 是长驻多会话进程：每个会话留下 system（skills+env+instructions 全文，按模型再分桶）、
// tools（全部工具的 description+inputSchema）、以及尚未在 compact 边界结算掉的
// msgPin/modelMsgs（整段被钉死的消息历史，长会话可达数 MB）。
//
// 回收口径与阈值见 util/session-evictor.ts —— 那里也解释了为什么上限取得宽松：
// 回收活跃会话要付一次全额前缀重建，正是 5670d86 刚花力气避免的那种。
const evictor = sessionEvictor({
  ttlMs: SESSION_TTL_MS,
  max: MAX_SESSIONS,
  drop: (sessionID) => dropSession(sessionID),
  seen: PromptCaches.seen,
})

/** 清除一个会话的所有内存缓存及其活跃记录。 */
export function dropSession(sessionID: string) {
  // 261222 Red 只清内存：磁盘 pin 留给空档后的冷恢复复用旧 system/历史（生命周期见 prompt-pin.ts 的 PIN_TTL_MS），
  // 显式删除会话走 Session.remove 的 PromptPin.drop。此前一并删除导致空闲 >1h 后 system 重读最新 MEMORY.md，
  // 前缀从头改写，供应商缓存再新也救不回来。也不能调 settlePromptCaches：它会 dropMessages 把历史快照删掉。
  const dropped =
    dropMessageCaches(sessionID) +
    (PromptCaches.system.delete(sessionID) ? 1 : 0) +
    (PromptCaches.tools.delete(sessionID) ? 1 : 0) +
    (PromptCaches.request.delete(sessionID) ? 1 : 0) +
    (PromptCaches.souls.delete(sessionID) ? 1 : 0)
  evictor.forget(sessionID)
  return dropped
}

function expireIdleSession(sessionID: string, now: number) {
  const last = PromptCaches.seen.get(sessionID)
  if (last !== undefined && now - last > PromptPin.PIN_TTL_MS) dropSession(sessionID)
}

/** 每轮 prompt 构造时调用一次：登记本会话活跃时刻并顺手回收冷会话。 */
export function touchSession(sessionID: string, now = Date.now()) {
  // 通用回收器先刷新当前 key，只有在刷新前才能识别进程独自闲置超过复用窗口的情况。
  expireIdleSession(sessionID, now)
  const evicted = evictor.touch(sessionID, now)
  if (evicted.length > 0) log.info("evicted", { sessions: evicted.length, live: evictor.size() })
  return evicted
}

// 261017 Red StructuredOutput 的 inputSchema 来自本轮请求的 format，不是静态工具定义：
// 同一会话先要 answer:number 再要 name:string 时，用首轮缓存的 schema 覆盖新建的工具，
// 模型会继续看到旧结构，执行器也会把旧结构当作本次成功结果。它的 description 仍是
// 静态字符串，照常钉住，前缀缓存不受影响。
// search_tools accepts signature only when this request's run_code SDK is compact.
const VOLATILE_TOOL_SCHEMAS = new Set(["StructuredOutput", "search_tools"])

function readRanges(input: unknown) {
  const schema = PromptPin.extractSchema(input)
  const fields = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {}
  return ["media", "pages"].filter((name) => name in fields).join(",")
}

/** 会话首轮只固定静态字段，随请求变化的描述和参数保留本轮值。 */
export function overlayToolDefs(
  tools: Record<string, { type?: unknown; description?: unknown; inputSchema?: unknown }>,
  cached: Map<string, { description: string; inputSchema: unknown }> | undefined,
  live: (name: string) => boolean = () => false,
) {
  if (!cached) return false
  let changed = false
  for (const [name, tool] of Object.entries(tools)) {
    const def = cached.get(name)
    if (tool.type === "provider") continue
    // Live MCP schemas may contain new enum/required fields, or come from
    // another account. Never overlay a validator or instructions from disk.
    if (live(name)) {
      if (typeof tool.description !== "string") continue
      const previous = PromptPin.extractSchema(def?.inputSchema)
      const current = PromptPin.extractSchema(tool.inputSchema)
      if (!def || def.description !== tool.description ||
          (previous !== current && JSON.stringify(previous) !== JSON.stringify(current))) {
        cached.set(name, { description: tool.description, inputSchema: tool.inputSchema })
        changed = true
      }
      continue
    }
    if (!def) continue
    // A pre-upgrade or different-model pin must neither hide nor advertise unsupported read ranges.
    if (name === "read" && readRanges(tool.inputSchema) !== readRanges(def.inputSchema)) continue
    // Discovery, program bindings and skills reflect the current permission scope.
    if (name !== "run_code" && name !== "skill" && name !== "search_tools") tool.description = def.description
    if (VOLATILE_TOOL_SCHEMAS.has(name)) continue
    tool.inputSchema = def.inputSchema
  }
  return changed
}
