import * as Attachment from "@/storage/attachment"
import { fileURLToPath } from "node:url"
import { CODEX_VIDEO_REFERENCE_MIME, isCodexVideoFile, isMediaReferenceMime, mediaReferenceKind } from "@redcode-ai/core/util/media-reference"
import { supportsMediaClips } from "@/provider/astra-media"
import { DOCUMENT_REFERENCE_MIME, DOCUMENT_REFERENCE_NAME_BYTES, DOCUMENT_REFERENCE_PATH_BYTES, documentReferenceKind } from "@redcode-ai/core/util/document-reference"
import { isUserTurn } from "@redcode-ai/core/util/message-turn"
import { BusEvent } from "@/bus/bus-event"
import { computerNames } from "@/computer-use/tools"
import { SessionID, MessageID, PartID } from "./schema"
import { ImageTokens } from "@/session/image-tokens"
import { NamedError } from "@redcode-ai/core/util/error"
import {
  APICallError,
  convertToModelMessages,
  LoadAPIKeyError,
  StreamProviderError,
  type ModelMessage,
  type UIMessage,
} from "ai"
import { LSP } from "@/lsp/lsp"
import { Snapshot } from "@/snapshot"
import { SyncEvent } from "../sync"
import { Database } from "@/storage/db"
import { NotFoundError } from "@/storage/storage"
import { and, asc, desc, eq, getTableColumns, inArray, sql, type SQL } from "drizzle-orm"
import { MessageTable, PartTable, SessionTable, partContent } from "./session.sql"
import * as ProviderError from "@/provider/error"
import { errorMessage } from "@/util/error"
import { isMedia } from "@/util/media"
import { pdfRange, pdfReference } from "@/util/pdf"
import { isCompleteSummary } from "./summary-complete"
import { visiblePath } from "./message-tree"
import { withHistoryReader, type HistoryParts } from "./history-parts"
import { isWebQaTool } from "./webqa-preview"
import { ComputerPrivacy } from "./computer-privacy"

export { createHistoryReader } from "./history-parts"
import type { SystemError } from "bun"
import type { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { Effect, Schema, Types } from "effect"
import { NonNegativeInt } from "@redcode-ai/core/schema"
import * as EffectLogger from "@redcode-ai/core/effect/logger"
import { MessageError } from "./message-error"
import { AuthError, OutputLengthError } from "./message-error"
export { AuthError, OutputLengthError } from "./message-error"

/** Error shape thrown by Bun's fetch() when gzip/br decompression fails mid-stream */
interface FetchDecompressionError extends Error {
  code: "ZlibError"
  errno: number
  path: string
}

// The reference itself grants no read access. Only the read tool opens the file,
// under the current directory and file permissions, including on a later turn.
export function mediaReference(part: { filename?: string; url: string; mime?: string }) {
  const name = part.filename ?? ""
  const kind = mediaReferenceKind(name)
  if (!kind || /[\0\r\n]/.test(name) || Buffer.byteLength(name) > DOCUMENT_REFERENCE_NAME_BYTES ||
      part.url.length > DOCUMENT_REFERENCE_PATH_BYTES * 3 + 16) return
  try {
    const url = new URL(part.url)
    if (url.protocol !== "file:" || url.host || url.search || url.hash) return
    const path = fileURLToPath(url)
    if (/^[\\/]{2}|[\0\r\n]/.test(path) || Buffer.byteLength(path) > DOCUMENT_REFERENCE_PATH_BYTES ||
        mediaReferenceKind(path) !== kind) return
    if (part.mime === CODEX_VIDEO_REFERENCE_MIME && (!isCodexVideoFile(name) || !isCodexVideoFile(path))) return
    return { name, path, kind }
  } catch {
    return
  }
}

function documentReferenceText(part: FilePart) {
  try {
    const name = part.filename ?? ""
    const kind = documentReferenceKind(name)
    if (!kind || Buffer.byteLength(name) > DOCUMENT_REFERENCE_NAME_BYTES ||
        part.url.length > DOCUMENT_REFERENCE_PATH_BYTES * 3 + 16) return
    const url = new URL(part.url)
    if (url.protocol !== "file:" || url.search || url.hash) return
    const path = fileURLToPath(url)
    if (Buffer.byteLength(path) > DOCUMENT_REFERENCE_PATH_BYTES || documentReferenceKind(path) !== kind) return
    const hint = kind === "xlsx" ? "Use the available spreadsheet tool (for example MarkItDown) if needed."
      : kind === "docx" || kind === "pptx" ? "Office document. Text extraction depends on the available document tools."
      : kind === "pdf" ? "Read accepts pages, up to 10 at once." : "Use Read if needed."
    return `[Document reference: ${JSON.stringify({ name, path })}. ${hint}]`
  } catch {
    // A malformed imported history part must not prevent the whole session from opening.
    return
  }
}

export const SYNTHETIC_ATTACHMENT_PROMPT = "Attached media from tool result:"
function computerAttachmentPrompt(tool: string, output: string) {
  const observation = /\bObservation ([0-9a-f-]{36})\b/i.exec(output)?.[1]
  if (observation)
    return `The attached screenshot is tool output from ${tool} for Observation ${observation}, not a new user message, and does not reset the screenshot budget. Use observationID ${observation} for your next action.`
  return `The attached screenshot is tool output from ${tool} (read-only view without a usable observationID), not a new user message, and does not reset the screenshot budget. Call computer_observe for a full window before input.`
}
// 261024 Red 跨模型剥离推理后，纯思考轮 assistant 的占位文本——保住 user/assistant
//   交替，同时告诉新模型「这里有段被移除的思考」而不是凭空少一轮。
export const THINKING_REMOVED_PLACEHOLDER = "[Thinking removed]"

// 260923 Red 工具结果被模型侧 token 预算裁掉时给模型的短标记。它自己走 fitToolResult
// 的 notice 入账，占的是同一笔预算，不会把总账顶过线。
const BUDGET_NOTICE = "\n[tool result truncated to fit the model-visible token budget]"
export { isMedia }

/**
 * 把附件 url 规整成 AI SDK v7 能接受的形态。
 *
 * 260808 Red：v7 的 convertToModelMessages 对 file part 的 url 做**真 `new URL()` 解析**，
 * 裸 base64 直接抛 `ERR_INVALID_URL`。v6 时代恰恰相反——那时要用 stripDataUrlPrefix 把
 * `data:` 前缀剥掉，防 SDK 双重包裹；v7 语义反转后，那个剥前缀的动作从"必需"变成了"致命"。
 *
 * v7 迁移当时只改了工具结果附件那条路径，**用户手动粘贴/拖入的附件这条漏了**，于是：
 * 会话里一旦有用户附的图，每轮 prompt 构造就抛异常 → 请求根本发不出去 → UI 永远停在
 * "等待模型响应"，且日志只有一条 `service=server error="<整串 base64>" cannot be parsed as a URL`，
 * token 全 0、message.time.completed 恒为 null。同供应商同模型的无图会话完全正常，
 * 所以看起来像"供应商抽风"（实测 ses_020d51950ffe…，08-08）。
 *
 * 规则：已带 scheme（data:/http(s):/file: 等）的原样保留，裸 base64 补包成 data: URL。
 */
function toModelFileUrl(url: string, mime: string) {
  if (url.startsWith("data:")) return url
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url
  return `data:${mime};base64,${url}`
}

export const AbortedError = NamedError.create("MessageAbortedError", { message: Schema.String })
export const StructuredOutputError = NamedError.create("StructuredOutputError", {
  message: Schema.String,
  retries: NonNegativeInt,
})
export const APIError = NamedError.create("APIError", {
  message: Schema.String,
  statusCode: Schema.optional(NonNegativeInt),
  isRetryable: Schema.Boolean,
  responseHeaders: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  responseBody: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})
export type APIError = Schema.Schema.Type<typeof APIError.Schema>
export const ContextOverflowError = NamedError.create("ContextOverflowError", {
  message: Schema.String,
  responseBody: Schema.optional(Schema.String),
})
export const ContentFilterError = NamedError.create("ContentFilterError", {
  message: Schema.String,
})
// 261104 Red 重复工具失败停止本轮：原先只往正文追加说明，finish 仍停在 "tool-calls"，
// 被判成正常完成——task_status/子代理回执报 completed，父代理以为任务成功。
export const ToolFailureStoppedError = NamedError.create("ToolFailureStoppedError", {
  message: Schema.String,
})
// 261113 Red n-gram 流内重复命中停止本轮：与工具熔断同一个理由——只写正文说明时 finish 停在
// 未设置/"tool-calls"，task 子代理回执与 task_status 会把它当正常完成，父代理以为任务成功。
export const TextLoopStoppedError = NamedError.create("TextLoopStoppedError", {
  message: Schema.String,
})
// 261113 Red 摘要输出撞上长度上限（finish="length"）：消息看起来"完成"了，正文其实只有
// 半份。压缩入口必须显式失败，不能让它成为新边界把被压缩的原文顶掉。
export const SummaryTruncatedError = NamedError.create("SummaryTruncatedError", {
  message: Schema.String,
})
// 261113 Red 供应商正常收尾（finish="stop"）却没有吐出摘要正文：空摘要同样是半份结果，
// 不能成为压缩边界。
export const SummaryEmptyError = NamedError.create("SummaryEmptyError", {
  message: Schema.String,
})

export class OutputFormatText extends Schema.Class<OutputFormatText>("OutputFormatText")({
  type: Schema.Literal("text"),
}) {}

export class OutputFormatJsonSchema extends Schema.Class<OutputFormatJsonSchema>("OutputFormatJsonSchema")({
  type: Schema.Literal("json_schema"),
  schema: Schema.Record(Schema.String, Schema.Any).annotate({ identifier: "JSONSchema" }),
  retryCount: NonNegativeInt.pipe(Schema.optional, Schema.withDecodingDefault(Effect.succeed(2))),
}) {}

export const Format = Schema.Union([OutputFormatText, OutputFormatJsonSchema]).annotate({
  discriminator: "type",
  identifier: "OutputFormat",
})
export type OutputFormat = Schema.Schema.Type<typeof Format>

const partBase = {
  id: PartID,
  sessionID: SessionID,
  messageID: MessageID,
}

export const SnapshotPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("snapshot"),
  snapshot: Schema.String,
}).annotate({ identifier: "SnapshotPart" })
export type SnapshotPart = Types.DeepMutable<Schema.Schema.Type<typeof SnapshotPart>>

export const PatchPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("patch"),
  ...Snapshot.Patch.fields,
}).annotate({ identifier: "PatchPart" })
export type PatchPart = Types.DeepMutable<Schema.Schema.Type<typeof PatchPart>>

export const TextPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("text"),
  text: Schema.String,
  synthetic: Schema.optional(Schema.Boolean),
  ignored: Schema.optional(Schema.Boolean),
  time: Schema.optional(
    Schema.Struct({
      start: NonNegativeInt,
      end: Schema.optional(NonNegativeInt),
    }),
  ),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
}).annotate({ identifier: "TextPart" })
export type TextPart = Types.DeepMutable<Schema.Schema.Type<typeof TextPart>>

export const ReasoningPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("reasoning"),
  text: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: Schema.optional(NonNegativeInt),
  }),
}).annotate({ identifier: "ReasoningPart" })
export type ReasoningPart = Types.DeepMutable<Schema.Schema.Type<typeof ReasoningPart>>

const filePartSourceBase = {
  text: Schema.Struct({
    value: Schema.String,
    start: Schema.Finite,
    end: Schema.Finite,
  }).annotate({ identifier: "FilePartSourceText" }),
}

export const FileSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("file"),
  path: Schema.String,
}).annotate({ identifier: "FileSource" })

export const SymbolSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("symbol"),
  path: Schema.String,
  range: LSP.Range,
  name: Schema.String,
  kind: NonNegativeInt,
}).annotate({ identifier: "SymbolSource" })

export const ResourceSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("resource"),
  clientName: Schema.String,
  uri: Schema.String,
}).annotate({ identifier: "ResourceSource" })

export const FilePartSource = Schema.Union([FileSource, SymbolSource, ResourceSource]).annotate({
  discriminator: "type",
  identifier: "FilePartSource",
})

export const FilePart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("file"),
  mime: Schema.String,
  filename: Schema.optional(Schema.String),
  url: Schema.String,
  source: Schema.optional(FilePartSource),
  // 261112 Red 工具结果附件信任标记：MCP/plugin 等外部来源写 trust:"untrusted"，
  // processor 对其跳过 image.normalize（不做 CPU 解码）。只影响运行时投影，不进模型输入。
  // 决策：docs/notes/implemented/feature/2026-11-12-mcp-image-trust-tiering.md
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
}).annotate({ identifier: "FilePart" })
export type FilePart = Types.DeepMutable<Schema.Schema.Type<typeof FilePart>>

export const AgentPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("agent"),
  name: Schema.String,
  source: Schema.optional(
    Schema.Struct({
      value: Schema.String,
      start: NonNegativeInt,
      end: NonNegativeInt,
    }),
  ),
}).annotate({ identifier: "AgentPart" })
export type AgentPart = Types.DeepMutable<Schema.Schema.Type<typeof AgentPart>>

// 触发计数和历史正文估算分开保存。只含数字和枚举，不携带请求内容。
const CompactionTrigger = Schema.Struct({
  source: Schema.Literals(["provider", "preflight", "deferred", "overflow", "manual"]),
  limit: Schema.optional(NonNegativeInt),
  count: Schema.optional(NonNegativeInt),
  context: Schema.optional(NonNegativeInt),
  step: Schema.optional(NonNegativeInt),
  tool_tokens: Schema.optional(NonNegativeInt),
  tail_tokens: Schema.optional(NonNegativeInt),
})
export type CompactionTrigger = Schema.Schema.Type<typeof CompactionTrigger>

export const CompactionPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("compaction"),
  auto: Schema.Boolean,
  native: Schema.optional(Schema.Boolean),
  overflow: Schema.optional(Schema.Boolean),
  trigger: Schema.optional(CompactionTrigger),
  reused_snapshot: Schema.optional(Schema.Boolean),
  queue_ms: Schema.optional(NonNegativeInt),
  tail_start_id: Schema.optional(MessageID),
  // 260813 Red compaction 前后 token 对比：process 完成后回填，UI 分割线展示
  tokens_before: Schema.optional(NonNegativeInt),
  tokens_after: Schema.optional(NonNegativeInt),
  // 261010 Red 本次压缩耗时（毫秒）：与 token 对比同批回填，分割线展示
  duration_ms: Schema.optional(NonNegativeInt),
}).annotate({ identifier: "CompactionPart" })
export type CompactionPart = Types.DeepMutable<Schema.Schema.Type<typeof CompactionPart>>
export const SubtaskPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("subtask"),
  prompt: Schema.String,
  description: Schema.String,
  agent: Schema.String,
  model: Schema.optional(
    Schema.Struct({
      providerID: ProviderID,
      modelID: ModelID,
    }),
  ),
  command: Schema.optional(Schema.String),
}).annotate({ identifier: "SubtaskPart" })
export type SubtaskPart = Types.DeepMutable<Schema.Schema.Type<typeof SubtaskPart>>

export const RetryPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("retry"),
  attempt: NonNegativeInt,
  error: APIError.EffectSchema,
  time: Schema.Struct({
    created: NonNegativeInt,
  }),
}).annotate({ identifier: "RetryPart" })
export type RetryPart = Omit<Types.DeepMutable<Schema.Schema.Type<typeof RetryPart>>, "error"> & {
  error: APIError
}

export const StepStartPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("step-start"),
  snapshot: Schema.optional(Schema.String),
}).annotate({ identifier: "StepStartPart" })
export type StepStartPart = Types.DeepMutable<Schema.Schema.Type<typeof StepStartPart>>

// 261126 Red 账单步骤的请求关联号只有一个生产者：RequestEvidence.withRequest 用
// crypto.randomUUID() 生成的 36 字符 UUID。持久化侧仍给显式上限（UUID 变体/前缀留余量），
// 超出视为契约破坏而不是静默截断。
const REQUEST_ID_MAX_LENGTH = 64

export const StepFinishPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("step-finish"),
  reason: Schema.String,
  snapshot: Schema.optional(Schema.String),
  cost: Schema.Finite,
  // 261113 Red 估算用量标记：自动中止/流断补记的 step-finish 没有供应商实报，tokens 是按可见
  // 输出字节估算的（约 4 字节/token），input 与缓存为 0。缺省 = 供应商实报。
  estimated: Schema.optional(Schema.Boolean),
  // 260930 Red 记账时刻的币种定格（与 cost 同时写入，语义同 260816 的取价定格）：
  //  session 行按它把费用分进 cost_cny / cost_usd 桶。老消息无此字段，回填写 UNKNOWN→USD 并留日志。
  currency: Schema.optional(Schema.Literals(["USD", "CNY"])),
  // 261126 Red 本次账单步骤对应的本地请求关联号（flight_request.id），与 cost/tokens 同一次
  //  写入。只由执行链明确传递的 ID 填入；估算、旧消息或无法对应的记录没有此字段。
  //  请求行被容量淘汰后账单上的关联号仍保留，但不参与成本计算。
  requestID: Schema.optional(Schema.String.check(Schema.isMaxLength(REQUEST_ID_MAX_LENGTH))),
  // Local preflight units, never provider usage. Bound to the same successful step.
  prefixTokens: Schema.optional(NonNegativeInt),
  // 仅随可比的工具回传实报保存。一次写账，不存正文、调用 ID 或另一份请求。
  preflight: Schema.optional(Schema.Struct({
    context_plus_tail: NonNegativeInt,
    projected: NonNegativeInt,
    tool_tokens: NonNegativeInt,
  })),
  tokens: Schema.Struct({
    total: Schema.optional(Schema.Finite),
    // 260819 cc: 本次请求的提示词总量 = 这一刻的真实上下文大小。与 total 的区别要紧：
    // total 在 processor 里跨 step 累加（260706 为让 cost/缓存命中率对账），一次 assistant
    // 消息含几次工具往返就累加几次请求，拿它当上下文会虚高成倍数。context 恒为最后一个
    // step 的值、不累加。可选是为了让历史消息照常解码。
    context: Schema.optional(Schema.Finite),
    input: Schema.Finite,
    output: Schema.Finite,
    reasoning: Schema.Finite,
    cache: Schema.Struct({
      read: Schema.Finite,
      write: Schema.Finite,
      miss: Schema.optional(Schema.Finite),
      covered: Schema.optional(Schema.Finite),
    }),
  }),
}).annotate({ identifier: "StepFinishPart" })
export type StepFinishPart = Types.DeepMutable<Schema.Schema.Type<typeof StepFinishPart>>

export const ToolStatePending = Schema.Struct({
  status: Schema.Literal("pending"),
  input: Schema.Record(Schema.String, Schema.Any),
  raw: Schema.String,
}).annotate({ identifier: "ToolStatePending" })
export type ToolStatePending = Types.DeepMutable<Schema.Schema.Type<typeof ToolStatePending>>

export const ToolStateRunning = Schema.Struct({
  status: Schema.Literal("running"),
  input: Schema.Record(Schema.String, Schema.Any),
  title: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
  }),
}).annotate({ identifier: "ToolStateRunning" })
export type ToolStateRunning = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateRunning>>

export const ToolStateCompleted = Schema.Struct({
  status: Schema.Literal("completed"),
  input: Schema.Record(Schema.String, Schema.Any),
  output: Schema.String,
  title: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.Any),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: NonNegativeInt,
    compacted: Schema.optional(NonNegativeInt),
  }),
  attachments: Schema.optional(Schema.Array(FilePart)),
}).annotate({ identifier: "ToolStateCompleted" })
export type ToolStateCompleted = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateCompleted>>

// 260814 Red head-only → head+tail 4:1（参考 DeepSeek Harness tool-result-pruner 的
// 8192/4096/1024 形态）：长输出的尾部往往是结论/错误栈/退出码——正是摘要器最需要
// 看到的部分，只留头会把「怎么失败的」整个裁掉。
// 261125 Red 摘要请求不再传 maxChars：head 必须与主请求逐字节一致才能命中前缀缓存，
// 压缩体积交给选段与摘要预算控制。
export function truncateToolOutput(text: string, maxChars?: number) {
  if (!maxChars || text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.8)
  const tail = maxChars - head
  const omitted = text.length - maxChars
  return `${text.slice(0, head)}\n[... tool output middle omitted for compaction: ${omitted} chars ...]\n${text.slice(-tail)}`
}

export const ToolStateError = Schema.Struct({
  status: Schema.Literal("error"),
  input: Schema.Record(Schema.String, Schema.Any),
  error: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: NonNegativeInt,
  }),
}).annotate({ identifier: "ToolStateError" })
export type ToolStateError = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateError>>

export const ToolState = Schema.Union([
  ToolStatePending,
  ToolStateRunning,
  ToolStateCompleted,
  ToolStateError,
]).annotate({
  discriminator: "status",
  identifier: "ToolState",
})
export type ToolState = ToolStatePending | ToolStateRunning | ToolStateCompleted | ToolStateError

export const ToolPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("tool"),
  callID: Schema.String,
  tool: Schema.String,
  state: ToolState,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
}).annotate({ identifier: "ToolPart" })
export type ToolPart = Omit<Types.DeepMutable<Schema.Schema.Type<typeof ToolPart>>, "state"> & {
  state: ToolState
}

const messageBase = {
  id: MessageID,
  sessionID: SessionID,
}

export const User = Schema.Struct({
  ...messageBase,
  role: Schema.Literal("user"),
  filesUndone: Schema.optional(Schema.Boolean),
  time: Schema.Struct({
    created: NonNegativeInt,
  }),
 // 261031 Red pending_steer = 忙碌时引导的待消费形态：已落库（用户可编辑/撤回），但尚未被
 // 领取——组装与 reminder 收集都必须排除它，领取（promote→steer）后模型才可见。
 delivery: Schema.optional(Schema.Literals(["queued", "pending_steer", "steer", "delivered"])),
  format: Schema.optional(Format),
  summary: Schema.optional(
    Schema.Struct({
      title: Schema.optional(Schema.String),
      body: Schema.optional(Schema.String),
      diffs: Schema.Array(Snapshot.FileDiff),
    }),
  ),
  agent: Schema.String,
  model: Schema.Struct({
    providerID: ProviderID,
    modelID: ModelID,
    variant: Schema.optional(Schema.String),
  }),
  system: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  // 261114 Red 消息树分支（Phase 1，chat-demo 调研）：分支字段进消息 data JSON，
  //   不是 SQL 列——消息行本就是 JSON blob（与 delivery/revert 同构），加列等于
  //   双份存储还要保持同步。可选 + 存量行缺省 = 零迁移；读取侧按「无显式树字段
  //   = 线性历史」惰性规范化（message-tree.ts），老会话行为不变。
  //   parentID = 线性序上的前一条消息（任何角色；assistant 侧同名字段已存在，
  //   语义即触发的 user 消息，树父链天然成立，无需新字段）。
  //   selectedChildID = 分支选择指针：当前选中的下一条消息，展示与请求上下文
  //   共用这条可见路径。Phase 1 只读不写。
  //   决策：docs/notes/implemented/feature/2026-11-14-message-tree-branching.md
  parentID: Schema.optional(MessageID),
  selectedChildID: Schema.optional(MessageID),
}).annotate({ identifier: "UserMessage" })
export type User = Types.DeepMutable<Schema.Schema.Type<typeof User>>

export const Part = Schema.Union([
  TextPart,
  SubtaskPart,
  ReasoningPart,
  FilePart,
  ToolPart,
  StepStartPart,
  StepFinishPart,
  SnapshotPart,
  PatchPart,
  AgentPart,
  RetryPart,
  CompactionPart,
]).annotate({ discriminator: "type", identifier: "Part" })
export type Part =
  | TextPart
  | SubtaskPart
  | ReasoningPart
  | FilePart
  | ToolPart
  | StepStartPart
  | StepFinishPart
  | SnapshotPart
  | PatchPart
  | AgentPart
  | RetryPart
  | CompactionPart

const AssistantErrorSchema = Schema.Union([
  ...MessageError.Shared,
  AbortedError.EffectSchema,
  StructuredOutputError.EffectSchema,
  ContextOverflowError.EffectSchema,
  ContentFilterError.EffectSchema,
  ToolFailureStoppedError.EffectSchema,
  TextLoopStoppedError.EffectSchema,
  SummaryTruncatedError.EffectSchema,
  SummaryEmptyError.EffectSchema,
  APIError.EffectSchema,
]).annotate({ discriminator: "name" })
type AssistantError = Schema.Schema.Type<typeof AssistantErrorSchema>

// ── Prompt input schemas ─────────────────────────────────────────────────────
//
// Consumers of `SessionPrompt.PromptInput.parts` send part drafts without the
// ambient IDs (`messageID`, `sessionID`) that live on stored parts, and may
// omit `id` to let the server allocate one.  These Schema-Struct variants
// carry that shape so prompt decoding can accept drafts without stored IDs.

export const TextPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("text"),
  text: Schema.String,
  synthetic: Schema.optional(Schema.Boolean),
  ignored: Schema.optional(Schema.Boolean),
  time: Schema.optional(
    Schema.Struct({
      start: NonNegativeInt,
      end: Schema.optional(NonNegativeInt),
    }),
  ),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
}).annotate({ identifier: "TextPartInput" })
export type TextPartInput = Types.DeepMutable<Schema.Schema.Type<typeof TextPartInput>>

export const FilePartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("file"),
  mime: Schema.String,
  filename: Schema.optional(Schema.String),
  url: Schema.String,
  source: Schema.optional(FilePartSource),
}).annotate({ identifier: "FilePartInput" })
export type FilePartInput = Types.DeepMutable<Schema.Schema.Type<typeof FilePartInput>>

export const AgentPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("agent"),
  name: Schema.String,
  source: Schema.optional(
    Schema.Struct({
      value: Schema.String,
      start: NonNegativeInt,
      end: NonNegativeInt,
    }),
  ),
}).annotate({ identifier: "AgentPartInput" })
export type AgentPartInput = Types.DeepMutable<Schema.Schema.Type<typeof AgentPartInput>>

export const SubtaskPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("subtask"),
  prompt: Schema.String,
  description: Schema.String,
  agent: Schema.String,
  model: Schema.optional(
    Schema.Struct({
      providerID: ProviderID,
      modelID: ModelID,
    }),
  ),
  command: Schema.optional(Schema.String),
}).annotate({ identifier: "SubtaskPartInput" })
export type SubtaskPartInput = Types.DeepMutable<Schema.Schema.Type<typeof SubtaskPartInput>>

export const Assistant = Schema.Struct({
  ...messageBase,
  role: Schema.Literal("assistant"),
  time: Schema.Struct({
    created: NonNegativeInt,
    // 首个适配后事件可能只是协议标记。首输出含推理、正文和工具参数，不等于可见正文。
    firstChunk: Schema.optional(NonNegativeInt),
    firstOutput: Schema.optional(NonNegativeInt),
    // 过滤思考和指令回声后实际下发正文的时刻。纯工具步骤可以始终没有正文。
    firstText: Schema.optional(NonNegativeInt),
    // 分别累计各次实报请求的首末输出窗口、并行去重后的本地工具占用；两者可以重叠。
    generationMs: Schema.optional(NonNegativeInt),
    toolMs: Schema.optional(NonNegativeInt),
    completed: Schema.optional(NonNegativeInt),
  }),
  error: Schema.optional(AssistantErrorSchema),
  parentID: MessageID,
  modelID: ModelID,
  providerID: ProviderID,
  /**
   * @deprecated
   */
  mode: Schema.String,
  agent: Schema.String,
  path: Schema.Struct({
    cwd: Schema.String,
    root: Schema.String,
  }),
  summary: Schema.optional(Schema.Boolean),
  cost: Schema.Finite,
  tokens: Schema.Struct({
    total: Schema.optional(Schema.Finite),
    // 260819 cc: 本次请求的提示词总量 = 这一刻的真实上下文大小。与 total 的区别要紧：
    // total 在 processor 里跨 step 累加（260706 为让 cost/缓存命中率对账），一次 assistant
    // 消息含几次工具往返就累加几次请求，拿它当上下文会虚高成倍数。context 恒为最后一个
    // step 的值、不累加。可选是为了让历史消息照常解码。
    context: Schema.optional(Schema.Finite),
    input: Schema.Finite,
    output: Schema.Finite,
    reasoning: Schema.Finite,
    cache: Schema.Struct({
      read: Schema.Finite,
      write: Schema.Finite,
      miss: Schema.optional(Schema.Finite),
      covered: Schema.optional(Schema.Finite),
    }),
  }),
  structured: Schema.optional(Schema.Any),
  variant: Schema.optional(Schema.String),
  finish: Schema.optional(Schema.String),
  routedVia: Schema.optional(Schema.String),
  // 260819 cc 引擎判定的压缩档位（overflow.ts 的 Level）。给 UI 用：侧边栏的上下文
  // 进度条按它上色，颜色的含义因此是「引擎下一步会做什么」而不是某个拍脑袋的百分比。
  // 由服务端算好发出来，不让客户端复刻 ceiling()/maxOutputTokens() 那张按模型家族
  // 匹配的表——复刻等于两处维护，加一个模型漏一处、颜色就悄悄偏。
  contextLevel: Schema.optional(Schema.Literals(["ok", "soft", "prune", "compact"])),
  // 261114 Red 消息树分支（Phase 1）：分支选择指针，语义与 User.selectedChildID 相同
  // （见 UserMessage 注释）。树父链不需要新字段——本消息的 parentID（触发的 user）
  // 就是树父。Phase 1 只读不写。
  // 决策：docs/notes/implemented/feature/2026-11-14-message-tree-branching.md
  selectedChildID: Schema.optional(MessageID),
}).annotate({ identifier: "AssistantMessage" })
export type Assistant = Omit<Types.DeepMutable<Schema.Schema.Type<typeof Assistant>>, "error"> & {
  error?: AssistantError
}

export const Info = Schema.Union([User, Assistant]).annotate({ discriminator: "role", identifier: "Message" })
export type Info = User | Assistant

const UpdatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  info: Info,
})

const RemovedEventSchema = Schema.Struct({
  sessionID: SessionID,
  messageID: MessageID,
})

// 261114 Red 消息树分支 Phase 3：分支切换完成通知。走 Bus 事件而非 SyncEvent——
// 同 PartDelta 先例（纯通知、无投影状态），SyncEvent 的 non-projecting 路径根本
// 不广播。payload 只有 sessionID——切换是「一批行的可见性翻转 + 指针改写」，逐行
// 增量补不可靠（岛行部件在客户端早已随 Removed 删掉），客户端收到后整会话重拉
// 消息，重拉结果是唯一真相源。
const BranchesSwitchedEventSchema = Schema.Struct({
  sessionID: SessionID,
})

const PartUpdatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  part: Part,
  time: NonNegativeInt,
})

const PartRemovedEventSchema = Schema.Struct({
  sessionID: SessionID,
  messageID: MessageID,
  partID: PartID,
})

export const Event = {
  Updated: SyncEvent.define({
    type: "message.updated",
    version: 1,
    aggregate: "sessionID",
    schema: UpdatedEventSchema,
  }),
  Removed: SyncEvent.define({
    type: "message.removed",
    version: 1,
    aggregate: "sessionID",
    schema: RemovedEventSchema,
  }),
  PartUpdated: SyncEvent.define({
    type: "message.part.updated",
    version: 1,
    aggregate: "sessionID",
    schema: PartUpdatedEventSchema,
  }),
  PartDelta: BusEvent.define(
    "message.part.delta",
    Schema.Struct({
      sessionID: SessionID,
      messageID: MessageID,
      partID: PartID,
      field: Schema.String,
      delta: Schema.String,
      version: Schema.optional(Schema.String),
      offset: Schema.optional(NonNegativeInt),
    }),
  ),
  PartRemoved: SyncEvent.define({
    type: "message.part.removed",
    version: 1,
    aggregate: "sessionID",
    schema: PartRemovedEventSchema,
  }),
  BranchesSwitched: BusEvent.define("message.branches.switched", BranchesSwitchedEventSchema),
}

export const WithParts = Schema.Struct({
  info: Info,
  parts: Schema.Array(Part),
})
export type WithParts = {
  info: Info
  parts: Part[]
}

const Cursor = Schema.Struct({
  id: MessageID,
  time: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})
type Cursor = typeof Cursor.Type

const decodeCursor = Schema.decodeUnknownSync(Cursor)

export const cursor = {
  encode(input: Cursor) {
    return Buffer.from(JSON.stringify(input)).toString("base64url")
  },
  decode(input: string) {
    return decodeCursor(JSON.parse(Buffer.from(input, "base64url").toString("utf8")))
  },
  fromMessageID(sessionID: SessionID, messageID: MessageID) {
    const row = Database.use((db) =>
      db
        .select({ id: MessageTable.id, time: MessageTable.time_created })
        .from(MessageTable)
        .where(and(eq(MessageTable.session_id, sessionID), eq(MessageTable.id, messageID)))
        .get(),
    )
    return row && cursor.encode(row)
  },
}

function info(row: typeof MessageTable.$inferSelect): Info {
  const value = { ...row.data, id: row.id, sessionID: row.session_id } as Info
  if (row.storage && value.role === "user") {
    const diffs = JSON.parse(Database.volumes().read("history", row.storage).toString("utf8"))
    value.summary = { ...value.summary, diffs }
  }
  return value
}

// 260928 Red Mark compact rows so legacy missing patch fields are never synthesized.
const STORED_PATCH_MARKER = "_redcodePatchStoredOnce"

export function toStoredPart(part: Part): Part {
  if (part.type !== "tool" || part.tool !== "edit" || part.state.status === "pending")
    return ComputerPrivacy.publicPart(part)
  const metadata = part.state.metadata
  const filediff = metadata?.filediff
  if (typeof metadata?.diff !== "string" || !filediff || typeof filediff !== "object" || Array.isArray(filediff))
    return part
  if (filediff.patch !== metadata.diff) return part
  return {
    ...part,
    state: {
      ...part.state,
      metadata: { ...metadata, filediff: { ...filediff, patch: undefined, [STORED_PATCH_MARKER]: true } },
    },
  }
}

export function fromStoredPart(part: Part): Part {
  return publicStoredPart(Attachment.restore([part])[0])
}

function publicStoredPart(part: Part): Part {
  if (part.type !== "tool" || part.tool !== "edit" || part.state.status === "pending")
    return ComputerPrivacy.publicPart(part)
  const metadata = part.state.metadata
  const filediff = metadata?.filediff
  if (
    typeof metadata?.diff !== "string" ||
    !filediff ||
    typeof filediff !== "object" ||
    Array.isArray(filediff) ||
    filediff[STORED_PATCH_MARKER] !== true ||
    filediff.patch !== undefined
  )
    return part
  const restoredFilediff = { ...filediff, patch: metadata.diff }
  delete restoredFilediff[STORED_PATCH_MARKER]
  return {
    ...part,
    state: {
      ...part.state,
      metadata: { ...metadata, filediff: restoredFilediff },
    },
  }
}

type StoredRow = typeof PartTable.$inferSelect

type PartRow = Omit<StoredRow, "data"> & { data: StoredRow["data"] | string }

function readParts(select: (db: Database.TxOrDb) => PartRow[], attachments?: "reference") {
  function read(db: Database.TxOrDb) {
    const parts = select(db).map((row) => {
      const data = row.storage ? Database.volumes().read("history", row.storage).toString("utf8") : row.data
      return {
        ...(typeof data === "string" ? JSON.parse(data) : data),
        id: row.id,
        sessionID: row.session_id,
        messageID: row.message_id,
      } as Part
    })
    return Attachment.restore(parts, attachments).map(publicStoredPart)
  }
  // A plain Database.use context isn't a transaction, but Database.transaction
  // would reuse it. Pin the part SELECT and restore's raw SELECT on the same client.
  return Database.use((db) => db === Database.Client() ? db.transaction(read) : read(db))
}

// Keep the cursor predicate in the same order as the session/time/id index.
const older = (row: Cursor) =>
  sql`(${MessageTable.time_created}, ${MessageTable.id}) < (${row.time}, ${row.id})`

const newer = (row: Cursor) =>
  sql`(${MessageTable.time_created}, ${MessageTable.id}) > (${row.time}, ${row.id})`

// Keep full output, partial failures, attachments and provider metadata.
function hydrate(rows: (typeof MessageTable.$inferSelect)[], reader?: HistoryParts, projection?: "prompt", attachments?: "reference") {
  // A reference-only view must not consume or populate the prompt history cache.
  if (attachments) reader = undefined
  reader?.selectProjection(projection)
  const ids: MessageID[] = []
  const partByMessage = new Map<string, Part[]>()
  for (const row of rows) {
    const previous = reader?.read(row.id)
    if (previous) partByMessage.set(row.id, previous)
    else ids.push(row.id)
  }
  if (ids.length > 0) {
    const raw = PartTable.data
    const data = projection === "prompt"
      ? sql<string>`CASE WHEN ${PartTable.storage} IS NOT NULL THEN
          CASE WHEN json_extract(${raw}, '$.tool') IN ('edit', 'write', 'apply_patch')
            AND json_extract(${raw}, '$.state.status') = 'completed' AND CAST(${PartTable.storage} AS INTEGER) > 8192
          THEN json_remove(${partContent}, '$.state.metadata.diff', '$.state.metadata.filediff', '$.state.metadata.diagnostics')
          ELSE ${partContent} END
        WHEN length(CAST(${raw} AS BLOB)) > 8192
          AND (instr(${raw}, '"diff"') > 0 OR instr(${raw}, '"filediff"') > 0 OR instr(${raw}, '"diagnostics"') > 0)
          AND json_extract(${raw}, '$.type') = 'tool'
          AND json_extract(${raw}, '$.tool') IN ('edit', 'write', 'apply_patch')
          AND json_extract(${raw}, '$.state.status') = 'completed'
        THEN json_remove(${raw}, '$.state.metadata.diff', '$.state.metadata.filediff', '$.state.metadata.diagnostics')
        ELSE ${raw} END`
      : raw
    const loaded = readParts((db) =>
      db
        .select({ ...getTableColumns(PartTable), data, storage: projection === "prompt" ? sql<null>`null` : PartTable.storage })
        .from(PartTable)
        .where(inArray(PartTable.message_id, ids))
        .orderBy(PartTable.message_id, PartTable.id)
        .all(),
      attachments,
    )
    for (const next of loaded) {
      const list = partByMessage.get(next.messageID)
      if (list) list.push(next)
      else partByMessage.set(next.messageID, [next])
    }
  }

  if (reader) for (const id of ids) reader.remember(id, partByMessage.get(id) ?? [])
  return rows.map((row) => ({
    info: info(row),
    parts: partByMessage.get(row.id) ?? [],
  }))
}

function providerMeta(metadata: Record<string, any> | undefined) {
  if (!metadata) return undefined
  const { providerExecuted: _, viaCallTool: _bridge, ...rest } = metadata
  return Object.keys(rest).length > 0 ? rest : undefined
}

export interface UIMessagesWithTools {
  messages: UIMessage[]
  tools: Record<
    string,
    { toModelOutput(modelOutput: { toolCallId: string; input: unknown; output: unknown }): unknown }
  >
}

// 261201 YuQi evictionInput：图片驱逐窗口按哪段历史数。压缩摘要只序列化 head 子集，
// 但主请求是按整段历史从尾部数保留窗口——只看 head 会把早已驱逐的图当成窗口内，
// 占位符对不上，摘要请求从第一张图起失配。传整段投影即可逐字节对齐，不多发字节。
export type ModelMessageOptions = {
  stripMedia?: boolean
  /** Exception for user images attested on the actual previous request, never tool media. */
  summaryImages?: ReadonlySet<string>
  voiceScope?: string
  toolOutputMaxChars?: number
  keepRecentMedia?: number
  evictionInput?: WithParts[]
  /** 已结算的驱逐集合；传入后不再重算，避免重启改变同一段历史的序列化。 */
  evictedMedia?: ReadonlySet<string>
  goalNotices?: ReadonlyMap<string, string>
  /** IDs of assistant steps that first received a host notice. */
  noticeAnchors?: ReadonlySet<string>
}

// 261024 Red 驱逐标记预扫描：key = "<partID>"（用户附件）或 "<partID>#<attachmentIndex>"
//   （工具附件）。只管图片和录音片段，PDF 不占窗口也不驱逐。keepRecent 为空或负数
//   时整体关闭（返回空集，回放逐字节与关闭前一致）。
export function markEvictedMedia(
  input: WithParts[],
  keepRecent: number | undefined,
  settled?: ReadonlySet<string>,
  activeTurn?: User,
  // undefined: ordinary window; 0: defer; timestamp: rebuild the committed window.
  imageBoundary?: number,
): Set<string> {
  if (keepRecent === undefined || keepRecent < 0) return new Set()
  const evicted = new Set<string>()
  const batch = new Set<string>()
  let seen = 0
  let atCommit = 0
  const consider = (key: string, mime: string, protectedTurn: boolean, created: number) => {
    if (settled?.has(key)) return
    seen++
    // A cold rebuild must not let media added *after* the commit displace
    // surviving images. Audio retains the original rolling batch policy.
    if (imageBoundary !== undefined && created <= imageBoundary) atCommit++
    if (protectedTurn) return
    if (imageBoundary !== undefined && mime !== "audio/wav") {
      if (imageBoundary && created <= imageBoundary && atCommit > keepRecent) evicted.add(key)
    } else if (seen > keepRecent) batch.add(key)
  }
  for (let i = input.length - 1; i >= 0; i--) {
    // Count the current task against the window, but never remove its reference or candidates.
    const protectedTurn = activeTurn !== undefined && compareTime(input[i].info, activeTurn) >= 0
    const created = input[i].info.time.created
    const parts = input[i].parts
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j]
      if (part.type === "file" && (part.mime?.startsWith("image/") || part.mime === "audio/wav"))
        consider(part.id, part.mime, protectedTurn, created)
      if (part.type === "tool" && part.state.status === "completed") {
        const attachments = part.state.attachments ?? []
        for (let k = attachments.length - 1; k >= 0; k--) {
          if (attachments[k].mime?.startsWith("image/") || attachments[k].mime === "audio/wav")
            consider(`${part.id}#${k}`, attachments[k].mime, protectedTurn, created)
        }
      }
    }
  }
  // Only the default main request batches evictions. Explicit windows and summaries stay strict.
  if (!activeTurn || seen >= keepRecent + 4) for (const key of batch) evicted.add(key)
  return evicted
}

function wireToolName(part: ToolPart) {
  return part.metadata?.viaCallTool?.name === part.tool ? "call_tool" : part.tool
}

// A completed part may have been filtered out, shortened or redacted for this request.
// Only look back over the recent assistant/result pairs, without copying the prompt.
export function toolOutputMatcher(messages: readonly ModelMessage[]) {
  const start = Math.max(0, messages.length - 128)
  return (part: ToolPart) => {
    if (part.state.status !== "completed") return false
    for (let i = messages.length - 1; i >= start; i--) {
      const message = messages[i]
      if (message.role !== "tool") continue
      for (const result of message.content) {
        if (result.type !== "tool-result" || result.toolCallId !== part.callID) continue
        return result.toolName === wireToolName(part) &&
          result.output.type === "text" && result.output.value === part.state.output
      }
    }
    return false
  }
}

export const toUIMessages = Effect.fn("Message.toUIMessages")(function* (
  input: WithParts[],
  model: Provider.Model,
  options?: ModelMessageOptions,
) {
  const result: UIMessage[] = []
  const toolNames = new Set<string>()
  // Only used during this conversion. The SDK strips attachment metadata from both file shapes.
  const pdfPages = new Map<string, number>()
  const clips = supportsMediaClips(model)
  let previousAssistant: Pick<Assistant, "providerID" | "modelID"> | undefined
  // Track media from tool results that need to be injected as user messages
  // for providers that don't support that media type in tool results.
  //
  // OpenAI-compatible APIs only support string content in tool results, so we need
  // to extract media and inject as user messages. Some SDKs only support a subset
  // of media in tool results; e.g. Bedrock supports images but not PDFs there.
  //
  // Only apply this workaround if the model actually supports that media input -
  // otherwise unsupportedParts() will turn it into a user-visible error.
  const supportsMediaInToolResult = (attachment: { mime: string }) => {
    if (model.api.npm === "@ai-sdk/anthropic") return true
    if (model.api.npm === "@ai-sdk/openai") return true
    if (model.api.npm === "@ai-sdk/amazon-bedrock") return attachment.mime.startsWith("image/")
    if (model.api.npm === "@ai-sdk/xai") return attachment.mime.startsWith("image/")
    if (model.api.npm === "@ai-sdk/google-vertex/anthropic") return true
    if (model.api.npm === "@ai-sdk/google") {
      const id = model.api.id.toLowerCase()
      return id.includes("gemini-3") && !id.includes("gemini-2")
    }
    return false
  }

  const hostedResults = new Map<string, unknown>()
  const toModelOutput = (opts: { toolCallId: string; input: unknown; output: unknown }) => {
    const output = opts.output
    if (hostedResults.has(opts.toolCallId)) return { type: "json", value: hostedResults.get(opts.toolCallId) }
    if (typeof output === "string") {
      return { type: "text", value: output }
    }

    if (typeof output === "object") {
      const outputObject = output as {
        text: string
        attachments?: Array<{ mime: string; url: string }>
      }
      const attachments = (outputObject.attachments ?? []).filter((attachment) => {
        return attachment.url.startsWith("data:") && attachment.url.includes(",")
      })

      return {
        type: "content",
        value: [
          ...(outputObject.text ? [{ type: "text", text: outputObject.text }] : []),
          ...attachments.map((attachment) => {
            // 260807 Red v7: 工具结果内容的 "media" 变体并入 file 族，内联 base64 用 "file-data"
            // （data 字段是纯 base64；"file" 变体收 URL，会把 base64 当 URL 解析直接抛错）
            const file = {
              type: "file-data",
              mediaType: attachment.mime,
              data: attachment.url.slice(attachment.url.indexOf(",") + 1),
            }
            if (attachment.mime === "application/pdf") ImageTokens.notePdfPages(file, pdfPages.get(attachment.url))
            return file
          }),
        ],
      }
    }

    return { type: "json", value: output as never }
  }

  let processed = 0
  // 主请求沿用已经结算的驱逐集合。独立摘要按自己的窗口计算。
  const evictedMedia =
    options?.evictedMedia ?? markEvictedMedia(options?.evictionInput ?? input, options?.keepRecentMedia)
  // system 标注历史首轮日期。后续日期变更随新一轮追加，重放只依赖 time.created。
  //   决策：docs/notes/implemented/feature/2026-11-14-continue-eligibility-and-date-change-notice.md
  let previousUserDate: string | undefined
  // A restored goal precedes the user. A tool update follows the entire assistant/tool/media group.
  const appendGoal = (text: string) =>
    result.push({ id: MessageID.ascending(), role: "user", parts: [{ type: "text", text }] })
  let pendingGoal: string | undefined
  for (const msg of input) {
    if (pendingGoal) appendGoal(pendingGoal)
    const notice = options?.goalNotices?.get(msg.info.id)
    pendingGoal = msg.info.role === "assistant" ? notice : undefined
    // 260707 Red toUIMessages 同步遍历全部历史消息（含 truncateToolOutput 等重活），
    //   长会话下这个循环本身是一次性同步跑完、中间没有任何让出点——之前 260706 的
    //   yieldNow 只加在循环外（调用前后/msgPin 里），拦不住这个循环内部本身的阻塞。
    //   每处理 10 条消息让一次 Event Loop，避免长会话时心跳/健康检查被这里堵住。
    processed++
    if (processed % 10 === 0) yield* Effect.yieldNow
    if (msg.parts.length === 0) continue

    if (msg.info.role === "user") {
      const userDate = new Date(msg.info.time.created).toDateString()
      previousUserDate ??= userDate
      const userMessage: UIMessage = {
        id: msg.info.id,
        role: "user",
        parts: [],
      }
      for (const part of msg.parts) {
        // User message parts should never be empty
        if (part.type === "text" && !part.ignored && part.text !== "")
          userMessage.parts.push({
            type: "text",
            text: part.text,
          })
        // text/plain and directory files are converted into text parts, ignore them
        if (part.type === "file" && part.mime !== "text/plain" && part.mime !== "application/x-directory") {
          // Provider-facing output is a short path hint, never a fetchable file part.
          const pdf = part.mime === "application/pdf" ? yield* Effect.promise(() => pdfReference(part)) : undefined
          if (typeof pdf === "string") {
            userMessage.parts.push({ type: "text", text: pdf })
          } else if (isMediaReferenceMime(part.mime)) {
            const ref = mediaReference(part)
            if (!ref) continue
            if (part.mime === CODEX_VIDEO_REFERENCE_MIME) {
              const guidance = clips
                ? "Call read directly on this path. Codex requires separate user confirmation before uploading the entire video. Use media for seconds [start,end), up to 24 frames. Never upload it yourself."
                : "Requires OpenAI GPT-6.3 Astra with a ChatGPT subscription. Do not upload it."
              userMessage.parts.push({ type: "text", text: `[Codex video: ${JSON.stringify(ref)}. ${guidance}]` })
              continue
            }
            const hint = clips
              ? "Use read on this path to inspect the recording. Choose media.start/end in seconds to revisit a segment."
              : "Local recording only. Media reads require OpenAI GPT-6.3 Astra."
            userMessage.parts.push({ type: "text", text: `[Local ${ref.kind}: ${JSON.stringify(ref)}. ${hint}]` })
          } else if (part.mime === DOCUMENT_REFERENCE_MIME) {
            const text = documentReferenceText(part)
            if (text) userMessage.parts.push({ type: "text", text })
          } else if (part.mime === "audio/wav" && part.metadata?.voice !== undefined &&
            (!clips || !options?.voiceScope || options.voiceScope !== part.metadata.voice ||
              model.id !== msg.info.model.modelID || model.providerID !== msg.info.model.providerID)) {
            // Keep spoken turns on the selected route. The generic unsupported-file fallback can write bytes to disk.
            userMessage.parts.push({ type: "text", text: "[Voice message: audio unavailable for this request.]" })
          } else if (evictedMedia.has(part.id)) {
            userMessage.parts.push({
              type: "text",
              text: `[Historical ${part.mime === "audio/wav" ? "audio" : "image"} removed: ${part.filename ?? part.mime}]`,
            })
          } else if (options?.stripMedia && isMedia(part.mime) && !options.summaryImages?.has(part.id)) {
            userMessage.parts.push({
              type: "text",
              text: `[Attached ${part.mime}: ${part.filename ?? "file"}]`,
            })
          } else {
            if (typeof pdf === "number") pdfPages.set(part.url, pdf)
            userMessage.parts.push({
              type: "file",
              // 260808 Red：原来是 stripDataUrlPrefix(part.url)，剥掉 data: 前缀留下裸 base64——
              // 在 v7 下必抛 ERR_INVALID_URL（见 toModelFileUrl 注释）。这条是用户手动附件的路径。
              url: toModelFileUrl(part.url, part.mime),
              mediaType: part.mime,
              filename: part.filename,
            })
          }
        }

        if (part.type === "compaction") {
          userMessage.parts.push({
            type: "text",
            text: "What did we do so far?",
          })
        }
        if (part.type === "subtask") {
          userMessage.parts.push({
            type: "text",
            text: "The following tool was executed by the user",
          })
        }
      }
      if (userMessage.parts.length > 0) {
        // 跨天边界在前：先时间线、后身份，两个合成通知都只在实际出站的 user 轮前出现。
        if (previousUserDate !== userDate) {
          result.push({
            id: MessageID.ascending(),
            role: "user",
            parts: [
              {
                type: "text",
                text: `[date changed: the previous turn happened on ${previousUserDate}; it is now ${userDate}]`,
              },
            ],
          })
        }
        const selectedModel = msg.info.model
        // 260910 Red: preserve model identity at the historical switch boundary. Provider
        // metadata is deliberately stripped across models below, so the target model needs
        // this durable, model-visible fact to interpret the turns it is about to continue.
        // Decision: docs/notes/implemented/feature/2026-09-10-model-switch-history-notice.md.
        if (
          previousAssistant &&
          selectedModel &&
          `${previousAssistant.providerID}/${previousAssistant.modelID}` !==
            `${selectedModel.providerID}/${selectedModel.modelID}`
        ) {
          result.push({
            id: MessageID.ascending(),
            role: "user",
            parts: [
              {
                type: "text",
                text: `[model changed: assistant turns above this point were generated by ${previousAssistant.providerID}/${previousAssistant.modelID}; the session continues with ${selectedModel.providerID}/${selectedModel.modelID}]`,
              },
            ],
          })
        }
        if (notice) appendGoal(notice)
        result.push(userMessage)
        // 过滤掉的空轮没有把新日期发给模型，不能提前消耗下一条跨天通知。
        previousUserDate = userDate
      }
    }

    if (msg.info.role === "assistant") {
      const differentModel = `${model.providerID}/${model.id}` !== `${msg.info.providerID}/${msg.info.modelID}`
      const media: Array<{ mime: string; url: string; filename?: string; prompt?: string; label?: string }> = []

      // 261104 Red 流式中的 assistant 不出站：并行请求（记忆召回/摘要类）会在主轮流式
      //   中途读库组装 body，把中间态条目带上线；条目收尾后下一请求前缀在该条目分叉、
      //   尾部缓存作废（实测 ses_ffe5e5 三次中段回退共 ≈20k token，383→8363 字符改写）。
      //   跳过后收尾消息以完整形态首次出现，投影保持纯追加。取证与决策：
      //   docs/notes/archived/bug-fix/2026-10-12-gpt-6.1-sol-cache-instability.md §2026-11-04
      // 261124 Red 流式中改以 completed 缺失为准：idle 兜底掐流（processor 的
      //   Stream.timeoutOrElse → Stream.empty）是正常收尾，既没有 finish 事件也不走中断
      //   error 路径，旧判定把这种「已收尾」消息当在途永久跳过——模型看不到自己上一次
      //   的输出和工具结果，中断后拿同一份旧历史反复重做同一件事（ses_ffe5df6d 连续五步
      //   重跑同一条打包命令；全库 48 会话 111 条消息隐身）。收尾必先落 part 再写
      //   time.completed，所以 completed 才是在途的唯一可靠标志。
      if (!msg.info.finish && !msg.info.error && !msg.info.time.completed) continue

      if (
        msg.info.error &&
        !(
          AbortedError.isInstance(msg.info.error) &&
          msg.parts.some((part) => part.type !== "step-start" && part.type !== "reasoning")
        )
      ) {
        continue
      }
      const assistantMessage: UIMessage = {
        id: msg.info.id,
        role: "assistant",
        parts: [],
      }
      // Anthropic adaptive thinking can persist assistant turns like:
      // step-start, reasoning(signature), text(""), step-start,
      // reasoning(signature). The empty text part is a structural separator,
      // but it does not carry the signature metadata itself. Dropping it shifts
      // signed thinking positions after step-start splitting/provider regrouping;
      // keeping it as "" is filtered by the AI SDK and rejected by Anthropic.
      // It is unclear whether this shape originates in our stream processing,
      // a proxy, or a lower-level library, but preserving a non-empty separator
      // here is the only safe replay point we have.
      // Use a single space so the separator survives replay without changing
      // the neighboring signed reasoning blocks.
      const hasSignedReasoning = msg.parts.some((part) => {
        if (part.type !== "reasoning") return false
        return part.metadata?.anthropic?.signature != null
      })
      for (const original of msg.parts) {
        const part = ComputerPrivacy.publicPart(original)
        if (part.type === "text") {
          // 261010 Red compress 已退役；旧提醒只从模型出站副本剥离，保留原文与账本指纹。
          if (part.synthetic && part.metadata?.native_context_nudge !== undefined) continue
          // 261024 Red RC-A03 跨模型回放跳过空 text：无签名思考轮的 text("") 在推理剥离后
          //   成为唯一的非 step-start part，占位符判定会误判「还有内容」；而它上 wire 后
          //   又被 AI SDK 滤掉——assistant 轮消失、相邻 user 消息、anthropic 协议拒收。
          //   补 " " 分隔符的动机（保住签名推理的位置）在跨模型剥离后不复存在，直接跳过，
          //   让占位符路径自然接管。
          if (differentModel && part.text === "") continue
          const text = part.text === "" && hasSignedReasoning ? " " : part.text
          assistantMessage.parts.push({
            type: "text",
            text,
            ...(differentModel ? {} : { providerMetadata: part.metadata }),
          })
        }
        if (part.type === "step-start")
          assistantMessage.parts.push({
            type: "step-start",
          })
        if (part.type === "tool") {
          if (differentModel && part.tool === "redspace_tool_search" && part.metadata?.providerExecuted) continue
          const wireName = wireToolName(part)
          toolNames.add(wireName)
          // Keep the protocol's tool-call/result pair, not a substitute set of executable arguments.
          const typing = ComputerPrivacy.isTyping(part.tool)
          const input = typing ? {} : wireName !== part.tool
            ? { name: part.tool, arguments: part.state.input }
            : part.state.input
          const explain = (text: string) => (typing ? `${ComputerPrivacy.hiddenArguments}\n${text}` : text)
          if (part.state.status === "completed") {
            // 260923 Red 模型侧硬预算：工具结果在**落地那一刻**已经过 tool/truncate.ts
            // 的 result() 闸门，这里是历史消息的第二道 —— 覆盖本次改动之前落库的结果，
            // 以及绕过 truncate 的写入方。纯函数、不碰 fs，所以这里只能丢不能存。
            // 261024 Red 历史图片驱逐：被标记的图片附件不随工具结果重放，输出文本补一行
            //   说明——否则模型看到「Image read successfully」却没有图，会重读同一张旧图，
            //   一次驱逐省下的 tokens 反手烧回去。
            // A session can switch from a vision model to a text-only model.
            const webqa = isWebQaTool(part.tool)
            const clip = part.tool === "read" && part.state.metadata?.mediaClip === true
            const rawAttachments = webqa && !model.capabilities.input.image ? [] : (part.state.attachments ?? [])
            const remaining = rawAttachments.filter((a, idx) => {
              if (evictedMedia.has(`${part.id}#${idx}`)) return false
              if (clip) return clips && a.metadata?.trust !== "untrusted"
              return a.mime !== "audio/wav"
            })
            // A recovered comparison is ordered. Dropping its first image
            // must not turn the second one into a new "image 1".
            const keptAttachments = part.tool === "context_read" &&
              (remaining.length !== rawAttachments.length || !model.capabilities.input.image || options?.stripMedia)
              ? [] : remaining
            const removed = keptAttachments.length === rawAttachments.length
              ? ""
              : clip
                ? "\n[Recording attachments omitted in part or in full. Re-read if needed.]"
                : "\n[historical image attachment removed]"
            const fitted = ImageTokens.fitToolResult(
              {
                text: part.state.time.compacted
                  ? "[Old tool result content cleared]"
                  : truncateToolOutput(part.state.output, options?.toolOutputMaxChars) + removed,
                attachments: part.state.time.compacted || options?.stripMedia ? [] : keptAttachments,
              },
              model,
              { notice: BUDGET_NOTICE },
            )
            if (part.tool === "redspace_tool_search" && part.metadata?.providerExecuted) {
              // The SDK replays search results as tool_search_output or
              // tool_reference blocks. The persisted tool output is JSON text.
              const empty = model.api.npm === "@ai-sdk/anthropic" ? [] : { tools: [] }
              try {
                hostedResults.set(part.callID, part.state.time.compacted || fitted.truncated ? empty : JSON.parse(fitted.text))
              } catch {
                hostedResults.set(part.callID, empty)
              }
            }
            const outputText = explain(fitted.truncated ? `${fitted.text}${BUDGET_NOTICE}` : fitted.text)
            const attachments = fitted.attachments
            const pdf = attachments.length === 1 ? attachments[0] : undefined
            if (pdf?.mime === "application/pdf" && part.tool === "read") {
              // Older reads persisted the requested range but not the extracted page count.
              const pages = pdf.metadata?.pdfPages
              const range = typeof part.state.input.pages === "string" ? pdfRange(part.state.input.pages) : undefined
              if (typeof pages === "number") pdfPages.set(pdf.url, pages)
              else if (range) pdfPages.set(pdf.url, range.end - range.start + 1)
            }

            // For providers that don't support media in tool results, extract media files
            // (images, PDFs) to be sent as a separate user message
            const mediaAttachments = attachments.filter((a) => isMedia(a.mime))
            // Native and SDK runtimes both accept user media. A file-data tool
            // result would otherwise be serialized as JSON in the native adapter.
            const extractedMedia = mediaAttachments.filter((a) => clip || webqa || !supportsMediaInToolResult(a))
            if (extractedMedia.length > 0) {
              const prompt = computerNames.has(part.tool) ? computerAttachmentPrompt(part.tool, outputText) : undefined
              media.push(...extractedMedia.map((attachment, index) => ({
                ...attachment,
                prompt,
                label: clip ? `read ${part.callID.slice(0, 128)}: ${(attachment.filename ?? attachment.mime).slice(0, 64)}`
                  : part.tool === "context_read" && typeof attachment.metadata?.historySource === "string"
                    ? `Historical image ${index + 1} from ${attachment.metadata.historySource.slice(0, 128)}`
                    : undefined,
              })))
            }
            const finalAttachments = attachments.filter((a) => !extractedMedia.includes(a))

            const output =
              finalAttachments.length > 0
                ? {
                    text: outputText,
                    attachments: finalAttachments,
                  }
                : outputText

            assistantMessage.parts.push({
              type: ("tool-" + wireName) as `tool-${string}`,
              state: "output-available",
              toolCallId: part.callID,
              input,
              output,
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
          }
          if (part.state.status === "error") {
            const output = part.state.metadata?.interrupted === true ? part.state.metadata.output : undefined
            if (typeof output === "string" && /\S/.test(output)) {
              assistantMessage.parts.push({
                type: ("tool-" + wireName) as `tool-${string}`,
                state: "output-available",
                toolCallId: part.callID,
                input,
                output,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            } else {
              assistantMessage.parts.push({
                type: ("tool-" + wireName) as `tool-${string}`,
                state: "output-error",
                toolCallId: part.callID,
                input,
                errorText: explain(part.state.error),
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            }
          }
          // Handle pending/running tool calls to prevent dangling tool_use blocks
          // Anthropic/Claude APIs require every tool_use to have a corresponding tool_result
          if (part.state.status === "pending" || part.state.status === "running")
            assistantMessage.parts.push({
              type: ("tool-" + wireName) as `tool-${string}`,
              state: "output-error",
              toolCallId: part.callID,
              input,
              errorText: explain(typing ? ComputerPrivacy.typingError : "[Tool execution was interrupted]"),
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
        }
        if (part.type === "reasoning") {
          // 261024 Red 换模型回放：推理段直接剥离，不再降级成 text 整段塞给新模型。
          //   降级是上游继承行为而非刻意决策：推理重的会话一切模型就注入几十 K 思考
          //   散文，新模型还会把过程文本当结论读。结论已在 text 部分完整保留；官方
          //   harness（ZCode removeCrossModelReasoning）同判：跨模型推理整段丢弃。
          if (differentModel) continue
          assistantMessage.parts.push({
            type: "reasoning",
            text: part.text,
            providerMetadata: part.metadata,
          })
        }
      }
      // 261024 Red 剥离可能把 assistant 剥到只剩 step-start（纯思考轮）：补占位符而不是
      //   让消息消失——convertToModelMessages 会滤掉只剩 step-start 的消息，消失会造成
      //   相邻 user 消息，anthropic 协议拒收交替违规。
      if (differentModel && !assistantMessage.parts.some((part) => part.type !== "step-start")) {
        assistantMessage.parts.push({ type: "text", text: THINKING_REMOVED_PLACEHOLDER })
      }
      if (assistantMessage.parts.length > 0) {
        result.push(assistantMessage)
        previousAssistant = msg.info
        // Inject pending media as a user message for providers that don't support
        // media (images, PDFs) in tool results
        if (media.length > 0) {
          const prompts = Array.from(
            new Set(media.flatMap((attachment) => (attachment.prompt ? [attachment.prompt] : []))),
          )
          result.push({
            id: MessageID.ascending(),
            role: "user",
            parts: [
              {
                type: "text" as const,
                text: SYNTHETIC_ATTACHMENT_PROMPT,
              },
              ...prompts.map((text) => ({ type: "text" as const, text })),
              ...media.flatMap((attachment) => [
                ...(attachment.label ? [{ type: "text" as const, text: attachment.label }] : []),
                {
                  type: "file" as const,
                  // Normalize the same way as user attachments for the v7 SDK.
                  url: toModelFileUrl(attachment.url, attachment.mime),
                  mediaType: attachment.mime,
                  filename: attachment.filename,
                },
              ]),
            ],
          })
        }
      }
    }
  }

  if (pendingGoal) appendGoal(pendingGoal)
  return {
    messages: result,
    pdfPages,
    tools: Object.fromEntries(Array.from(toolNames).map((toolName) => [toolName, { toModelOutput }])),
  }
})

// 261114 Red 续写资格判定（决策 A，chat-demo 调研）。输出被 max_tokens 硬切
//   （finish="length"）或被用户主动停止（AbortedError）且尾段落在正文文本上时，
//   该 assistant 消息可作为续写请求的末尾 prefill 原样回传。
//   是消息已持久化状态的纯函数——LLM 层的 DeepSeek 自动续写（llm.ts
//   withContinuation，限 DeepSeek 家族且不续工具轮）耗尽后仍会以 finish="length"
//   落库，非 DeepSeek 模型则完全没有续写路径，这是判定存在的前提。
//   与 chat-demo 的差异（决策依据，见对应 note）：它把资格写进流式期的 prefix
//   标记，因为其规则依赖「服务端签名块不可重放 + 导入数据不可信」两个策略；
//   RedCode 的 tool part 原生可重放、判据全部落库，读时纯派生与写时固化等价，
//   而落库点家族（prompt.ts 收尾 5 处 + processor）远大于一个纯函数的维护面。
//   三道门槛：收尾形态（length/中止）、尾段形态（跳过 step-finish 记账件后必须是
//   非空正文，synthetic 通知/ignored 不算）、无悬空工具（pending/running 的 tool
//   part 意味着截断点在工具声明上，prefill 回传会违反配对协议）。
//   note：docs/notes/implemented/feature/2026-11-14-continue-eligibility-and-date-change-notice.md
export function continuable(message: Assistant & { parts: Part[] }): boolean {
  if (message.finish === "length") {
    // 输出上限截断，唯一可续写的正常收尾形态
  } else if (message.error && AbortedError.isInstance(message.error)) {
    // 用户主动停止：已落库的正文允许续写（chat-demo 同规则）；其他 error
    // （content-filter、TextLoopStopped 等）一律不可续
  } else {
    return false
  }
  let tailText = false
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const part = message.parts[i]
    if (part.type === "step-finish") continue
    tailText = part.type === "text" && !part.synthetic && !part.ignored && !!part.text.trim()
    break
  }
  if (!tailText) return false
  return !message.parts.some(
    (part) => part.type === "tool" && (part.state.status === "pending" || part.state.status === "running"),
  )
}

// The SDK emits local tool results after the assistant that requested them. Split
// the UI sequence once, before conversion drops IDs, so preflight can use the
// real outgoing tail (including extracted media and intervening notices).
export const projectModelMessages = Effect.fnUntraced(function* (
  input: WithParts[],
  model: Provider.Model,
  options?: ModelMessageOptions,
  anchor?: MessageID,
) {
  const { messages, tools, pdfPages } = yield* toUIMessages(input, model, options)
  yield* Effect.yieldNow
  const visible = messages.filter((msg) => msg.parts.some((part) => part.type !== "step-start"))
  const index = anchor ? visible.findLastIndex((msg) => msg.role === "assistant" && msg.id === anchor) : -1
  const convert = async (items: typeof visible) => {
    const converted = await convertToModelMessages(items, {
      //@ts-expect-error (convertToModelMessages expects a ToolSet but only actually needs tools[name]?.toModelOutput)
      tools,
    })
    // User uploads and extracted tool media become SDK { data: { type: "url", url } }.
    if (!pdfPages.size) return converted
    for (const message of converted) {
      if (message.role !== "user" || typeof message.content === "string") continue
      for (const part of message.content) {
        if (part.type !== "file" || part.mediaType !== "application/pdf") continue
        if (typeof part.data === "object" && "url" in part.data)
          ImageTokens.notePdfPages(part.data, pdfPages.get(String(part.data.url)))
      }
    }
    return converted
  }
  // Split only between UI messages: one assistant can expand into several
  // tool messages. Never infer its position from the number of stored parts.
  const offsets = new Map<string, number>()
  const cuts = new Map<number, string>()
  if (options?.noticeAnchors?.size) {
    for (const [i, msg] of visible.entries()) {
      if (msg.role === "assistant" && options.noticeAnchors.has(msg.id)) cuts.set(i, msg.id)
    }
  }
  if (index < 0 && !cuts.size) {
    return { messages: yield* Effect.promise(() => convert(visible)), covered: undefined, offsets }
  }
  const ends = new Set([...cuts.keys(), visible.length])
  if (index >= 0) ends.add(index + 1)
  let start = 0
  let covered: number | undefined
  const output: ModelMessage[] = []
  for (const end of [...ends].sort((a, b) => a - b)) {
    if (start < end) {
      const chunk = yield* Effect.promise(() => convert(visible.slice(start, end)))
      for (const message of chunk) output.push(message)
    }
    if (index >= 0 && end === index + 1) covered = output.length - (output.at(-1)?.role === "tool" ? 1 : 0)
    const id = cuts.get(end)
    if (id) offsets.set(id, output.length)
    start = end
  }
  return { messages: output, covered, offsets }
})

export const toModelMessagesEffect = Effect.fnUntraced(function* (
  input: WithParts[],
  model: Provider.Model,
  options?: ModelMessageOptions,
) {
  return (yield* projectModelMessages(input, model, options)).messages
})

// 主请求和摘要共用保留数量。主请求另有默认批量驱逐与已结算记录。
export function mediaEvictionOptions(experimental: { mediaEviction?: { enabled?: boolean; keepRecent?: number } } | undefined) {
  return experimental?.mediaEviction?.enabled === false
    ? undefined
    : { keepRecentMedia: experimental?.mediaEviction?.keepRecent ?? 5 }
}

export function toModelMessages(
  input: WithParts[],
  model: Provider.Model,
  options?: ModelMessageOptions,
): Promise<ModelMessage[]> {
  return Effect.runPromise(toModelMessagesEffect(input, model, options).pipe(Effect.provide(EffectLogger.layer)))
}

// 261007 Red tool-result 配对净化：stabilizedMsgs 的单侧缓存拼接曾在真实会话里让同一批
// tool-result 被复制一份发出——assistant 只声明一次 tool-call，后面却跟了两条 result
// （ses_ffe5eeab…，wire 层 4 条 tool 消息 [t,t,t,t]），DeepSeek 直接 400：
// "Messages with role 'tool' must be a response to a preceding message with 'tool_calls'"。
// 转换链本身逐 part 忠实（不产生重复），所以净化放在发送数组上：每个 tool-call 只接受
// 一次 result 应答，重复/孤儿一律丢弃。正确数据下恒等（内容零改动），KV 前缀不受影响。
export function sanitizeToolResultPairing(messages: ModelMessage[]) {
  const available = new Set<string>()
  const consumed = new Set<string>()
  const droppedIds: string[] = []
  const droppedCallIds: string[] = []
  const result: ModelMessage[] = []
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      // 261021 Red 声明侧同样要去重：中断后迟到的同一 callID 事件会在库里建出第二条 tool part
      //（processor.ensureToolCall 当时只查内存），出站就成了一条 assistant 带两个同 id 的
      // tool-call，DeepSeek 直接 400 "Duplicate value for 'tool_call_id' … in message[N]"
      //（ses_ffe5ea3f9fc6affeVuOAbr0ti96vsW 实证）。同一消息内只认第一次声明。
      const declared = new Set<string>()
      const kept = message.content.filter((part) => {
        if (part.type !== "tool-call") return true
        if (declared.has(part.toolCallId)) {
          droppedCallIds.push(part.toolCallId)
          return false
        }
        declared.add(part.toolCallId)
        available.add(part.toolCallId)
        consumed.delete(part.toolCallId)
        return true
      })
      result.push(kept.length === message.content.length ? message : { ...message, content: kept })
      continue
    }
    if (message.role === "tool" && Array.isArray(message.content)) {
      const kept = message.content.filter((part) => {
        if (part.type !== "tool-result") return true
        if (available.has(part.toolCallId) && !consumed.has(part.toolCallId)) {
          consumed.add(part.toolCallId)
          return true
        }
        droppedIds.push(part.toolCallId)
        return false
      })
      if (kept.length === message.content.length) result.push(message)
      else if (kept.length > 0) result.push({ ...message, content: kept })
      continue
    }
    result.push(message)
  }
  return { messages: result, droppedIds, droppedCallIds }
}

// 261015 Red 把「固定前缀缓存」与「本次转换的后缀」拼成出站数组。
// 此前这段内联在 prompt.ts 的 runLoopImpl 里（2500 行主循环），除了跑整条会话没有别的办法驱动，
// 净化与拼接的**组合**因此一直没被测到 —— 而 261007 那次「净化刚丢掉、又被拼接拼回来」正出在这里
// （审计 A01）。抽成纯函数后可直接喂反例。决策见
// docs/notes/implemented/bug-fix/2026-10-15-tool-result-stitch-sanitize-order.md。
//
// 拼接口径：前缀钉死走缓存（前缀缓存优先），后缀必须取自**净化后**的数组。原实现后缀取自未净化的
// 原始数组，于是净化在尾部丢掉的重复/孤儿 result 会被原样追加回去，出站数组重新违反配对协议。
export function stitchModelMessages(
  cached: ModelMessage[] | undefined,
  raw: ModelMessage[],
  sanitized: { messages: ModelMessage[]; droppedIds: string[] },
): ModelMessage[] {
  if (!cached || cached.length === 0) return sanitized.messages
  // 261015 Red 缓存前缀有效性条件（审计 A01 要求 2）。prevLen 是缓存里**净化后**数组的长度，
  // 拿它当边界的前提是「本轮净化的输出与输入逐条对应」—— 只有消息条数没变才成立：条数变了
  // 说明有整条 tool message 被丢弃（一条 message 里的 result 全无效时整条不进结果），位置已经
  // 移动，缓存下标不再对应当前数组。此时退回本次规范化结果，宁可这一轮重建前缀。
  // 条数相同时位置必然对齐：同一代内 msgPin 钉死了旧消息的 parts，净化是纯函数，输出稳定。
  if (raw.length !== sanitized.messages.length) return sanitized.messages
  if (cached.length >= sanitized.messages.length) return sanitized.messages
  // 后缀必须取自**净化后**的数组。原实现取自 raw，把净化成果在尾部撤销：整条重复/孤儿 result
  // 被拼回来、或把已经在 message 内滤掉的 result 一起带回去 —— 出站数组重新违反配对协议。
  return [...cached, ...sanitized.messages.slice(cached.length)]
}

// 260909 Red summarize/compact 只需要最后一条 user 消息的 agent。此前走
// Session.messages 无 limit 全量翻页——compaction 恰恰发生在会话最长的时候，
// 等于把几百 MB 级历史（含 base64 parts）整体拖进内存只为读一个字符串字段。
// 单行 SQL 走 (session_id, time_created, id) 既有索引，语义与
// latest() 的回合口径一致；人工补充留痕不改变模型/agent 选择。
export const lastUserAgent = Effect.fn("MessageV2.lastUserAgent")(function* (sessionID: SessionID) {
  const row = Database.use((db) =>
    db
      .select({ agent: sql<string | null>`json_extract(${MessageTable.data}, '$.agent')` })
      .from(MessageTable)
      .where(and(
        eq(MessageTable.session_id, sessionID),
        sql`json_extract(${MessageTable.data}, '$.role') = 'user'`,
        sql`not exists (select 1 from ${PartTable} where ${PartTable.message_id} = ${MessageTable.id}
          and json_extract(${PartTable.data}, '$.type') = 'text'
          and json_type(${PartTable.data}, '$.metadata.task_steer_record') is not null)`,
      ))
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(1)
      .get(),
  )
  return row?.agent ?? undefined
})

export const attachedMessage = sql`IFNULL(json_extract(${MessageTable.data}, '$.detached'), 0) = 0`

// Standard reads hide detached branches. The branch switcher uses allIncludingDetached.
function messageRows(
  db: Database.TxOrDb,
  where: SQL | undefined,
  limit: number,
  projection?: "prompt",
  direction?: "newer",
) {
  const order = direction === "newer" ? asc : desc
  const data =
    projection === "prompt"
      ? sql<string>`CASE
        WHEN json_extract(${MessageTable.data}, '$.role') = 'user'
        THEN json_remove(${MessageTable.data}, '$.summary.diffs')
        ELSE ${MessageTable.data}
      END`
      : MessageTable.data
  return db
    .select({ ...getTableColumns(MessageTable), data, storage: projection === "prompt" ? sql<null>`null` : MessageTable.storage })
    .from(MessageTable)
    .where(and(where, attachedMessage))
    .orderBy(order(MessageTable.time_created), order(MessageTable.id))
    .limit(limit)
    .all()
    .map((row) => ({ ...row, data: typeof row.data === "string" ? JSON.parse(row.data) : row.data }))
}

export const page = Effect.fn("MessageV2.page")(function* (input: {
  sessionID: SessionID
  limit: number
  before?: string
  after?: string
  direction?: "newer"
  filter?: (info: Info) => boolean
  history?: HistoryParts
  attachments?: "reference"
  // Prompt 路径不需要 user.summary.diffs；在 SQL 出口裁剪，避免大 blob 出库和 JS 反序列化。
  projection?: "prompt"
}) {
  const before = input.before ? cursor.decode(input.before) : undefined
  const after = input.after ? cursor.decode(input.after) : undefined
  const where = and(
    eq(MessageTable.session_id, input.sessionID),
    before ? older(before) : after ? newer(after) : undefined,
  )
  const rows = Database.use((db) => {
    if (!before && !after) input.history?.begin(db)
    return messageRows(db, where, input.limit + 1, input.projection, input.direction)
  })
  if (rows.length === 0) {
    const row = Database.use((db) =>
      db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, input.sessionID)).get(),
    )
    if (!row) return yield* new NotFoundError({ message: `Session not found: ${input.sessionID}` })
    return {
      items: [] as WithParts[],
      more: false,
    }
  }

  const more = rows.length > input.limit
  const slice = more ? rows.slice(0, input.limit) : rows
  // 261017 Red 游标必须取**原始** slice 的末行：被过滤的行同样占翻页位置，
  // 若按过滤后的末行编码，下一页会跳过这些消息。
  const tail = slice.at(-1)
  const selected = input.filter ? slice.filter((row) => input.filter!(info(row))) : slice
  const items = hydrate(selected, input.history, input.projection, input.attachments)
  if (input.direction !== "newer") items.reverse()
  return {
    items,
    more,
    cursor: more && tail ? cursor.encode({ id: tail.id, time: tail.time_created }) : undefined,
  }
})

// 261114 Red 消息树分支 Phase 3：含弃岛行的全量时序读（规范序 (time_created, id)）。
// 版本切换必须看到岛——page() 的 detached WHERE 对标准读侧是正确的，对切换器
// 是盲区（见 page() 内注释「版本切换器读岛时绕过本原语」）。detached / islandSnapshot
// 是 revert/branch 写的内部簿记（裸 json_set，不进 Info schema），在这里作为行元信息
// 显式带出，不混进 info——派生字段泄漏进 info 正是 Phase 1 否决读时规范化的原因。
// 只供 branch.ts 的切换消费；版本列举单独投影树元数据，不加载 parts。不进标准读路径。
export type BranchRow = WithParts & { detached: boolean; islandSnapshot?: string }
export const allIncludingDetached = Effect.fn("MessageV2.allIncludingDetached")(function* (input: {
  sessionID: SessionID
}) {
  const rows = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(eq(MessageTable.session_id, input.sessionID))
      .orderBy(MessageTable.time_created, MessageTable.id)
      .all(),
  )
  const hydrated = hydrate(rows)
  return hydrated.map((item, i) => {
    const data = rows[i]!.data as { detached?: number; islandSnapshot?: string }
    return {
      ...item,
      detached: Boolean(data.detached),
      islandSnapshot: data.islandSnapshot,
    }
  })
})

const STREAM_PAGE_SIZE = 50

// Split a batch before loading parts older than a possible summary marker
// or retained tail. Only filterCompactedOrdered decides whether to stop.
// A failed/empty summary merely costs another read of the rest of this page.
function historyBatches(reader?: HistoryParts, projection?: "prompt") {
  const stops = new Set<MessageID>()
  return function* (rows: (typeof MessageTable.$inferSelect)[]) {
    let start = 0
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      if (row.data.role === "assistant" && row.data.summary) stops.add(row.data.parentID)
      if (!stops.delete(row.id)) continue
      const group = hydrate(rows.slice(start, i + 1), reader, projection)
      yield* group
      start = i + 1
      const marker = group.at(-1)?.parts.find((part) => part.type === "compaction")
      if (marker?.tail_start_id && !marker.native) stops.add(marker.tail_start_id)
    }
    if (start < rows.length) yield* hydrate(start ? rows.slice(start) : rows, reader, projection)
  }
}

function* compactableHistory(sessionID: SessionID, reader?: HistoryParts, projection?: "prompt") {
  const read = historyBatches(reader, projection)
  let before: Cursor | undefined
  while (true) {
    const rows = Database.use((db) => {
      if (!before) reader?.begin(db)
      const where = and(eq(MessageTable.session_id, sessionID), before && older(before))
      return messageRows(db, where, STREAM_PAGE_SIZE, projection)
    })
    yield* read(rows)
    if (rows.length < STREAM_PAGE_SIZE) return
    const last = rows.at(-1)!
    before = { id: last.id, time: last.time_created }
  }
}

// Walk the covering index once. Only fetch JSON and parts for IDs outside the
// compressed ranges. A whole batch may be hidden or detached, so the index
// cursor always advances on the last scanned key, not the last visible message.
export function* streamUncovered(sessionID: SessionID, hidden: ReadonlySet<MessageID>, history?: HistoryParts) {
  if (!hidden.size) return yield* compactableHistory(sessionID, history, "prompt")
  const batch = historyBatches(history, "prompt")
  const session = eq(MessageTable.session_id, sessionID)
  const indexPageSize = 1024
  let before: Cursor | undefined
  const ids: MessageID[] = []
  function read() {
    const rows = Database.use((db) => messageRows(db, and(session, inArray(MessageTable.id, ids)), ids.length, "prompt"))
    ids.length = 0
    return batch(rows)
  }
  while (true) {
    const keys: Cursor[] = Database.use((db) => {
      if (!before) history?.begin(db)
      return db
        .select({ id: MessageTable.id, time: MessageTable.time_created })
        .from(MessageTable)
        .where(and(session, before && older(before)))
        .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
        .limit(indexPageSize)
        .all()
    })
    for (const key of keys) {
      if (hidden.has(key.id)) continue
      ids.push(key.id)
      if (ids.length === STREAM_PAGE_SIZE) yield* read()
    }
    if (keys.length < indexPageSize) break
    before = keys.at(-1)
  }
  if (ids.length) yield* read()
}

export function* stream(
  sessionID: SessionID,
  filter?: (info: Info) => boolean,
  history?: HistoryParts,
  projection?: "prompt",
) {
  let before: string | undefined
  while (true) {
    const next = Effect.runSync(
      page({ sessionID, limit: STREAM_PAGE_SIZE, before, filter, history, projection }).pipe(
        Effect.catchIf(NotFoundError.isInstance, () =>
          Effect.succeed({ items: [] as WithParts[], more: false, cursor: undefined }),
        ),
      ),
    )
    for (let i = next.items.length - 1; i >= 0; i--) {
      yield next.items[i]
    }
    if (!next.more || !next.cursor) break
    before = next.cursor
  }
}

export function parts(message_id: MessageID, attachments?: "reference") {
  return readParts((db) =>
    db.select().from(PartTable).where(eq(PartTable.message_id, message_id)).orderBy(PartTable.id).all(),
    attachments,
  )
}

export function hasTaskSteerTrace(input: { sessionID: SessionID; taskSessionID: SessionID; requestID: string }) {
  return Database.use((db) =>
    Boolean(
      db
        .select({ id: PartTable.id })
        .from(MessageTable)
        .innerJoin(PartTable, eq(PartTable.message_id, MessageTable.id))
        .where(
          and(
            eq(MessageTable.session_id, input.sessionID),
            sql`json_extract(${PartTable.data}, '$.type') = 'text'`,
            sql`json_extract(${PartTable.data}, '$.metadata.task_steer_record.request_id') = ${input.requestID}`,
            sql`json_extract(${PartTable.data}, '$.metadata.task_steer_record.task_session_id') = ${input.taskSessionID}`,
          ),
        )
        .limit(1)
        .get(),
    ),
  )
}

export function getPart(input: { sessionID: SessionID; messageID: MessageID; partID: PartID }) {
  return readParts((db) =>
    db
      .select(getTableColumns(PartTable))
      .from(PartTable)
      .innerJoin(MessageTable, eq(MessageTable.id, PartTable.message_id))
      .where(
        and(
          eq(PartTable.id, input.partID),
          eq(PartTable.message_id, input.messageID),
          eq(PartTable.session_id, input.sessionID),
          eq(MessageTable.session_id, input.sessionID),
        ),
      )
      .all(),
  ).at(0)
}

// 260806 Red 会话级最近工具分片（按时间正序返回）。空转检测原本只看当前助手消息内部的
// 分片，但 step 类模型的重复是「每步各生成一条独立助手消息、每条里只有一个 tool 分片」，
// 单条消息内永远凑不满阈值 → 检测器从未触发。这里跨消息取样，并跳过 step-start/reasoning
// 等中间分片，只留 tool。
// 260930 Red SQL 过滤与回归边界见 docs/notes/implemented/feature/2026-08-14-repeat-tool-reminder-soft-layer.md
export type ToolCallSummary = {
  id: PartID
  messageID: MessageID
  failure?: string
  type: "tool"
  tool: string
  state: { status: ToolPart["state"]["status"]; input: unknown }
}

// The reminder and the first phase of the hard guard never need the output body.
export function recentToolCalls(session_id: SessionID, limit: number, parentID?: MessageID, before?: MessageID): ToolCallSummary[] {
  const rows = Database.use((db) =>
    db
      .select({
        id: PartTable.id,
        messageID: PartTable.message_id,
        failure: sql<string | null>`json_extract(${PartTable.data}, '$.state.metadata.failureGuard.coreSignature')`,
        tool: sql<string>`json_extract(${PartTable.data}, '$.tool')`,
        status: sql<ToolPart["state"]["status"]>`json_extract(${PartTable.data}, '$.state.status')`,
        input: sql<string | null>`${PartTable.data} -> '$.state.input'`,
      })
      // Keep messages outermost even on a fresh database without index statistics.
      // SQLite can stop at the limit instead of sorting every tool part in the session.
      .from(MessageTable)
      .crossJoin(PartTable)
      .where(
        and(
          eq(MessageTable.id, PartTable.message_id),
          eq(PartTable.session_id, session_id),
          eq(MessageTable.session_id, session_id),
          before === undefined ? undefined : sql`(${MessageTable.time_created}, ${MessageTable.id}) < (select time_created, id from message where id = ${before})`,
          sql`json_extract(${PartTable.data}, '$.type') = 'tool'`,
          // 260930 Red 只取当前用户轮次；读 parentID 投影，不加载整份 message.data。
          parentID === undefined ? undefined : sql`json_extract(${MessageTable.data}, '$.parentID') = ${parentID}`,
        ),
      )
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id), desc(PartTable.id))
      .limit(limit)
      .all(),
  )
  return rows.reverse().map((row) => ({
    id: row.id,
    messageID: row.messageID,
    ...(row.failure ? { failure: row.failure } : {}),
    type: "tool",
    tool: row.tool,
    state: {
      status: row.status,
      input: row.input == null ? undefined : ComputerPrivacy.publicInput(row.tool, JSON.parse(row.input)),
    },
  }))
}

/** Read only the completed outputs selected by the hard guard; preserve exact comparison. */
export function toolOutputKeys(sessionID: SessionID, ids: readonly PartID[]): Map<PartID, string> {
  if (ids.length === 0) return new Map()
  const rows = Database.use((db) =>
    db
      .select({
        id: PartTable.id,
        output: sql<string | null>`${partContent} -> '$.state.output'`,
        reminder: sql<string | null>`${PartTable.data} -> '$.state.metadata.repeatReminder'`,
      })
      .from(PartTable)
      .where(
        and(
          inArray(PartTable.id, ids),
          eq(PartTable.session_id, sessionID),
          sql`json_extract(${PartTable.data}, '$.type') = 'tool'`,
          sql`json_extract(${PartTable.data}, '$.state.status') = 'completed'`,
        ),
      )
      .all(),
  )
  return new Map(rows.map(({ id, output, reminder }) => {
    const text: string = (output == null ? undefined : JSON.parse(output)) ?? ""
    const notice: unknown = reminder == null ? undefined : JSON.parse(reminder)
    const suffix = typeof notice === "string" ? `\n\n${notice}` : undefined
    return [id, suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text]
  }))
}

// 261021 Red 同一 assistant 消息内按 callID 回查 tool part。中断（abort）时 settleToolCall 会删掉
// 内存里的 ctx.toolcalls 条目，迟到的同一 callID 事件随后走「新建」分支，落库出第二条同 callID 的
// tool part ⇒ 出站 assistant.tool_calls 重复 ⇒ DeepSeek 400
// "Duplicate value for 'tool_call_id' of … in message[N]"（ses_ffe5ea3f9fc6affeVuOAbr0ti96vsW 实证）。
// 决策：docs/notes/implemented/bug-fix/2026-10-21-duplicate-tool-call-id.md
export function findToolPartByCallID(messageID: MessageID, callID: string): ToolPart | undefined {
  const item = readParts((db) =>
    db
      .select()
      .from(PartTable)
      .where(
        and(
          eq(PartTable.message_id, messageID),
          sql`json_extract(${PartTable.data}, '$.type') = 'tool'`,
          sql`json_extract(${PartTable.data}, '$.callID') = ${callID}`,
        ),
      )
      .orderBy(PartTable.id)
      .limit(1)
      .all(),
  ).at(0)
  return item?.type === "tool" ? item : undefined
}

// 摘要只需要会话与本轮的首个 start、最后一个 finish。先归并每条消息的首末分片 ID，
// 物化一次再选四个端点，最后按主键读取哈希；底表 JOIN 一次，不把全部 step 行送回 JS。
// 沿用 snapshot partial index；有效值保持 JS 规则，空字符串与数值 0 无效，字符串 "0" 有效。
// 排序必须保持 (message.time_created, message.id, part.id)，不能只按时间编码的 ID。
// 查询范围沿用旧 snapshotParts：不额外过滤 detached / queued，写摘要前另行复核可见性。
export const snapshotSpans = Effect.fn("MessageV2.snapshotSpans")(function* (input: {
  sessionID: SessionID
  messageID: MessageID
}) {
  const row = Database.use((db) =>
    db.get<{
      session_from: string | null
      session_to: string | null
      turn_from: string | null
      turn_to: string | null
    }>(sql`
      WITH messages AS MATERIALIZED (
        SELECT m.time_created AS created, p.message_id AS message_id,
               json_extract(m.data, '$.parentID') AS parent_id,
               min(CASE WHEN json_extract(p.data, '$.type') = 'step-start' THEN p.id END) AS first_part,
               max(CASE WHEN json_extract(p.data, '$.type') = 'step-finish' THEN p.id END) AS last_part
        FROM ${PartTable} p
        JOIN ${MessageTable} m ON m.id = p.message_id
        WHERE p.session_id = ${input.sessionID}
          AND json_extract(p.data, '$.type') IN ('step-start', 'step-finish')
          AND json_extract(p.data, '$.snapshot') IS NOT NULL
          AND json_extract(p.data, '$.snapshot') NOT IN ('', 0)
        GROUP BY p.message_id
      )
      SELECT
        (SELECT json_extract(data, '$.snapshot') FROM ${PartTable} WHERE id = (
          SELECT first_part FROM messages WHERE first_part IS NOT NULL
          ORDER BY created, message_id LIMIT 1
        )) AS session_from,
        (SELECT json_extract(data, '$.snapshot') FROM ${PartTable} WHERE id = (
          SELECT last_part FROM messages WHERE last_part IS NOT NULL
          ORDER BY created DESC, message_id DESC LIMIT 1
        )) AS session_to,
        (SELECT json_extract(data, '$.snapshot') FROM ${PartTable} WHERE id = (
          SELECT first_part FROM messages WHERE first_part IS NOT NULL AND parent_id = ${input.messageID}
          ORDER BY created, message_id LIMIT 1
        )) AS turn_from,
        (SELECT json_extract(data, '$.snapshot') FROM ${PartTable} WHERE id = (
          SELECT last_part FROM messages WHERE last_part IS NOT NULL AND parent_id = ${input.messageID}
          ORDER BY created DESC, message_id DESC LIMIT 1
        )) AS turn_to
    `),
  )!
  return {
    session: row.session_from && row.session_to ? { from: row.session_from, to: row.session_to } : undefined,
    turn: row.turn_from && row.turn_to ? { from: row.turn_from, to: row.turn_to } : undefined,
  }
})

export function getVisibleInfo(input: { sessionID: SessionID; messageID: MessageID }): Info | undefined {
  return Database.use((db) => {
    const attached = and(eq(MessageTable.session_id, input.sessionID), attachedMessage)
    // Match visiblePath in one snapshot. Legacy assistant.parentID identifies the triggering turn.
    // UNION stops cycles. EXISTS stops at the target, whose attachment is checked by the outer query.
    const visible = sql`(NOT EXISTS (
      SELECT 1 FROM ${MessageTable} WHERE ${attached} AND (
        json_extract(data, '$.selectedChildID') IS NOT NULL OR
        (json_extract(data, '$.role') = 'user' AND json_extract(data, '$.parentID') IS NOT NULL)
      )
    ) OR EXISTS (
      WITH RECURSIVE chain(id) AS (
        SELECT coalesce(
          (SELECT id FROM ${MessageTable} WHERE ${attached} AND json_extract(data, '$.role') = 'user'
            AND json_extract(data, '$.parentID') IS NULL ORDER BY time_created, id LIMIT 1),
          (SELECT id FROM ${MessageTable} WHERE ${attached} ORDER BY time_created, id LIMIT 1)
        )
        UNION
        SELECT json_extract(data, '$.selectedChildID')
        FROM chain JOIN ${MessageTable} ON ${MessageTable.id} = chain.id
        WHERE ${attached} AND typeof(chain.id) = 'text' AND chain.id <> ''
      )
      SELECT 1 FROM chain WHERE id = ${input.messageID}
    ))`
    const row = db
      .select()
      .from(MessageTable)
      .where(and(eq(MessageTable.id, input.messageID), attached, visible))
      .get()
    return row && info(row)
  })
}

/** Storage-level role check only; callers writing a visible turn must still recheck its branch. */
export function hasStoredUserMessage(input: { sessionID: SessionID; messageID: MessageID }): boolean {
  return Database.use((db) =>
    Boolean(
      db
        .select({ id: MessageTable.id })
        .from(MessageTable)
        .where(
          and(
            eq(MessageTable.id, input.messageID),
            eq(MessageTable.session_id, input.sessionID),
            sql`json_extract(${MessageTable.data}, '$.role') = 'user'`,
          ),
        )
        .get(),
    ),
  )
}

export function readPromptSource(sessionID: SessionID, messageID: MessageID): WithParts | undefined {
  const where = and(eq(MessageTable.session_id, sessionID), eq(MessageTable.id, messageID))
  const rows = Database.use((db) => messageRows(db, where, 1, "prompt"))
  return hydrate(rows, undefined, "prompt")[0]
}

type StoredMessageRead = { sessionID: SessionID; messageID: MessageID; attachments?: "reference" }

export function readStored(input: StoredMessageRead): WithParts | undefined {
  const row = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(and(eq(MessageTable.id, input.messageID), eq(MessageTable.session_id, input.sessionID)))
      .get(),
  )
  return row ? { info: info(row), parts: parts(input.messageID, input.attachments) } : undefined
}

export const get = Effect.fn("MessageV2.get")(function* (input: StoredMessageRead) {
  const message = readStored(input)
  if (!message) return yield* new NotFoundError({ message: `Message not found: ${input.messageID}` })
  return message
})

// 261113 Red 判据见 ./summary-complete.ts —— 独立成模块供 TUI 复用（不拖模型/数据库依赖）。
// 这里 re-export，保持 MessageV2.isCompleteSummary 的调用方不变。
export { isCompleteSummary }

// 261113 Red 摘要正文：trim 后非空才算有内容（空串/纯空白都不行）。
export function summaryText(message: { parts: readonly Part[] }) {
  const text = message.parts
    .filter((part): part is TextPart => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
  return text || undefined
}

// 261113 Red 可用的压缩摘要 = summary 标志 + 可信完成值 + 无 error + 正文非空。
// 压缩提交入口（Native/Legacy）与历史投影共用这一判据：三处各判一遍，空摘要或截断
// 摘要迟早会从某个缺口漏成新边界，被隐藏的原文就再也回不到模型输入里。
export function isUsableCompactionSummary(message: WithParts): boolean {
  if (message.info.role !== "assistant" || !message.info.summary) return false
  return isCompleteSummary(message.info) && summaryText(message) !== undefined
}

export function filterCompacted(msgs: Iterable<WithParts>) {
  // 260824 Red: 循环从新往回扫依赖 chrono 逆序输入，但 compaction.ts 的 estimate 回填
  // 传入的是正序/展示序（[parent, summary, tail, 后续]），折叠因此从不生效 → 分割线
  // before/after 恒为全量估算。按 compareTime 归一化为逆序后任意输入顺序都稳定。
  const ordered = [...msgs].sort((a, b) => compareTime(b.info, a.info))
  let byID: Map<MessageID, WithParts> | undefined
  return filterCompactedOrdered(ordered, true, (id) => {
    byID ??= new Map(ordered.map((message) => [message.info.id, message]))
    return byID.get(id)
  })
}

/**
 * 与 {@link filterCompacted} 同一套逻辑，但**要求入参已按 compareTime 逆序（新→旧）**，
 * 因此可以边消费边停。
 *
 * 260903 cc 拆出来是为了让 `stream()` 那条路真的懒下来。原先入口一律
 * `[...msgs].sort(...)`，把分页生成器整个物化，后面那个「扫到压缩边界就 break」一页
 * DB 读都没省 —— 而 `stream()` 本来就是逆序产出（`page()` 内部 desc 取、逐页回溯），
 * 排序对它是恒等变换，纯浪费。
 *
 * 实测（2,612 条消息的会话）：全量走 53 页 / 33.7MB / 213ms，按边界懒停 14 页 / 7.4MB / 44ms。
 *
 * ⚠️ 逆序是**前置条件不是建议**：顺序错了会让下面的 break 提前命中，静默少喂消息给模型。
 * 数组入参一律走 {@link filterCompacted}，那里会先归一化。
 *
 * tree（默认 true）控制消息树可见路径过滤；false 供覆盖段被下推掏空的 native
 * 路径使用（链有缺口，走链会截断），见函数内 finding 2 注释。
 */
export function filterCompactedOrdered(
  ordered: Iterable<WithParts>,
  tree = true,
  readLinked?: (id: MessageID) => WithParts | undefined,
) {
  const result = [] as WithParts[]
  const completed = new Set<string>()
  let retain: MessageID | undefined
  for (const msg of ordered) {
    result.push(msg)
    if (retain) {
      if (msg.info.id === retain) break
      continue
    }
    if (msg.info.role === "assistant") {
      if (isUsableCompactionSummary(msg)) completed.add(msg.info.parentID)
      continue
    }
    if (!completed.has(msg.info.id)) continue
    const part = msg.parts.find((item) => item.type === "compaction")
    // Native compaction owns its ranges. Only a completed legacy marker can stop the scan.
    if (!part || part.native) continue
    retain = part.tail_start_id
    if (!retain || msg.info.id === retain) break
  }
  result.reverse()
  // 261114 Red 树过滤（review finding 2）：必须在**重排前**的时序收集集上走链。
  //   重排把保留尾挪到摘要之后，而时序链上保留尾在摘要**之前**——在重排后的
  //   数组上走链只能从压缩触发出发正向走，够不到保留尾（边界后没有 parentID
  //   缺省的 user，root 探测落到 messages[0] = 触发消息），压缩明明保留的近期
  //   上下文被整段丢弃。收集集是「tail_start 起的链连续后缀」，从首元素走链
  //   恰好覆盖全集合。前提：集合无覆盖缺口——native 的下推过滤会掏空链中段
  //   （anchor 断头，走链截断在首个缺口），由调用方传 tree=false 退出；跨覆盖
  //   段续走等分支写入方（2d）落地时做。
  // A queued turn can have an old creation time but be linked after the compaction boundary.
  // Resolve only selected edges missing from the loaded tail; do not reopen the compacted prefix.
  const chain = tree ? visiblePath(result, undefined, readLinked) : result
  // Reorder only the last retained tail on the selected branch. An incomplete
  // summary cannot move or hide the original messages.
  for (let index = chain.length - 1; index >= 0; index--) {
    const marker = chain[index]
    if (marker.info.role !== "user") continue
    const part = marker.parts.find(
      (item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined,
    )
    if (!part) continue
    const tail = chain.findIndex((msg) => msg.info.id === part.tail_start_id)
    if (tail < 0 || tail >= index) break
    const summary = chain.findIndex(
      (msg, i) =>
        i > index && msg.info.role === "assistant" && msg.info.parentID === marker.info.id && isUsableCompactionSummary(msg),
    )
    if (summary < 0) break
    return [...chain.slice(index, summary + 1), ...chain.slice(tail, index), ...chain.slice(summary + 1)]
  }
  return chain
}

export const filterCompactedEffect = Effect.fnUntraced(function* (
  sessionID: SessionID,
  reader?: HistoryParts,
  projection?: "prompt",
) {
  // Keep metadata pagination, branch edges and compaction decisions identical.
  // Only hydration of unchanged part rows is incremental.
  return withHistoryReader(sessionID, reader, (history) =>
    filterCompactedOrdered(compactableHistory(sessionID, history, projection), true, (messageID) =>
      readStored({ sessionID, messageID }),
    ),
  )
})

// 260814 Red 消息先后一律用 compareTime（time.created + ID tie-break），ID 只做 identity。
// 背景：MessageID = 时间戳×4096 压进 6 字节（48 位），回绕周期 2^36 ms ≈ 795 天；
// 2026-08-14 19:19:55.136 已第 26 次回绕，此后新 ID 字典序小于回绕前旧 ID，
// 用 ID 字符串比较表达"先后"全部失真（曾致 runLoop 退出条件恒 false、219 步空转死循环）。
// 同毫秒 tie-break 用 ID 字典序——同 ms 内 counter 递增、字典序正确
// （仅 1ms 回绕窗口内可能并列错序，概率趋零）。
export function compareTime(
  a: { id: string; time: { created: number } },
  b: { id: string; time: { created: number } },
): number {
  return a.time.created !== b.time.created ? a.time.created - b.time.created : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

// filterCompacted reorders messages for model consumption
// ([compaction-user, summary, ...retained tail..., continue-user]), so array
// position is not chronological. Derive each binding by max creation time
// (compareTime) so a pre-compaction overflowing tail assistant doesn't get
// mistaken for the most recent turn. tasks are compaction/subtask parts
// attached to user messages newer than the latest finished assistant —
// i.e. unprocessed work.
export function latest(msgs: WithParts[]) {
  let user: User | undefined
  let assistant: Assistant | undefined
  let finished: Assistant | undefined
  let assistantIndex = -1
  let finishedParts: Part[] | undefined
  // 已落终态的失败摘要没有 finish，也不能重新触发旧压缩任务。
  const failedCompactions = new Set<MessageID>()
  for (let i = 0; i < msgs.length; i++) {
    const { info, parts } = msgs[i]
    if (info.role === "user") {
      if ((!user || compareTime(info, user) > 0) && isUserTurn(info, parts)) user = info
      continue
    }
    if (!assistant || compareTime(info, assistant) > 0) {
      assistant = info
      assistantIndex = i
    }
    if (info.finish && (!finished || compareTime(info, finished) > 0)) {
      finished = info
      finishedParts = parts
    }
    if (info.summary && info.error && info.time.completed !== undefined) failedCompactions.add(info.parentID)
  }
  const tasks: (CompactionPart | SubtaskPart)[] = []
  for (const { info, parts } of msgs) {
    if (finished && compareTime(info, finished) <= 0) continue
    for (const part of parts) {
      if (part.type === "subtask" || (part.type === "compaction" && !failedCompactions.has(info.id))) tasks.push(part)
    }
  }
  return { user, assistant, assistantIndex, finished, finishedParts, tasks }
}

export function isPendingDelivery(delivery: User["delivery"]) {
  return delivery === "queued" || delivery === "pending_steer"
}

export function isVisibleInTurn(
  message: WithParts,
  input: { busyEnter: "queue" | "steer"; ownedQueuedMessageID?: MessageID; turnStart?: User },
) {
  // Parent task-steering receipts stay in history without starting a user turn.
  if (!isUserTurn(message.info, message.parts)) return true
  if (isPendingDelivery(message.info.delivery))
    return message.info.delivery === "queued" && message.info.id === input.ownedQueuedMessageID
  return (
    message.info.delivery === "steer" ||
    message.info.delivery === "delivered" ||
    input.busyEnter !== "queue" ||
    input.turnStart === undefined ||
    compareTime(message.info, input.turnStart) <= 0
  )
}

export function shouldRemindUserInput(message: WithParts, turnStart: User, reminded: ReadonlySet<MessageID>) {
  return (
    isUserTurn(message.info, message.parts) &&
    !isPendingDelivery(message.info.delivery) &&
    compareTime(message.info, turnStart) > 0 &&
    !reminded.has(message.info.id)
  )
}

/** Extract a Node/Bun style error code (e.g. ECONNRESET) from the error or its cause chain. 260802 Red */
function errorCode(e: unknown): string | undefined {
  const err = e as { code?: unknown; cause?: unknown } | undefined
  const code = err?.code
  if (typeof code === "string") return code
  const cause = err?.cause
  if (cause && typeof cause === "object" && "code" in cause) {
    const causeCode = (cause as { code?: unknown }).code
    if (typeof causeCode === "string") return causeCode
  }
  return undefined
}

export function fromError(
  e: unknown,
  ctx: { providerID: ProviderID; aborted?: boolean },
): NonNullable<Assistant["error"]> {
  switch (true) {
    case e instanceof DOMException && e.name === "AbortError":
      return new AbortedError(
        { message: e.message },
        {
          cause: e,
        },
      ).toObject()
    case OutputLengthError.isInstance(e):
      return e
    case LoadAPIKeyError.isInstance(e):
      return new AuthError(
        {
          providerID: ctx.providerID,
          message: e.message,
        },
        { cause: e },
      ).toObject()
    case errorCode(e) === "ECONNRESET":
      return new APIError(
        {
          message: "连接被服务端重置（多为网络或代理中断），可直接重发这条消息。",
          isRetryable: true,
          metadata: {
            code: errorCode(e) ?? "",
            syscall: (e as SystemError).syscall ?? "",
            message: (e as SystemError).message ?? "",
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof Error && (e as FetchDecompressionError).code === "ZlibError":
      if (ctx.aborted) {
        return new AbortedError({ message: e.message }, { cause: e }).toObject()
      }
      return new APIError(
        {
          message: "响应解压失败：传输数据已损坏，可直接重发这条消息。",
          isRetryable: true,
          metadata: {
            code: (e as FetchDecompressionError).code,
            message: e.message,
          },
        },
        { cause: e },
      ).toObject()
    case APICallError.isInstance(e):
      const parsed = ProviderError.parseAPICallError({
        providerID: ctx.providerID,
        error: e,
      })
      if (parsed.type === "context_overflow") {
        return new ContextOverflowError(
          {
            message: parsed.message,
            responseBody: parsed.responseBody,
          },
          { cause: e },
        ).toObject()
      }

      return new APIError(
        {
          message: parsed.message,
          statusCode: parsed.statusCode,
          isRetryable: parsed.isRetryable,
          responseHeaders: parsed.responseHeaders,
          responseBody: parsed.responseBody,
          metadata: parsed.metadata,
        },
        { cause: e },
      ).toObject()
    // 261123 Red AI SDK 包装流内业务错误时保留 code；通用 Error 分支会丢失重试分类。
    case StreamProviderError.isInstance(e) && ProviderError.isTransientGlmCode(e.code, ctx.providerID):
      return new APIError(
        { message: e.message, statusCode: e.statusCode, isRetryable: true, metadata: { code: String(e.code) } },
        { cause: e },
      ).toObject()
    case e instanceof Error:
      return new NamedError.Unknown({ message: errorMessage(e) }, { cause: e }).toObject()
    default:
      try {
        const parsed = ProviderError.parseStreamError(e)
        if (parsed) {
          if (parsed.type === "context_overflow") {
            return new ContextOverflowError(
              {
                message: parsed.message,
                responseBody: parsed.responseBody,
              },
              { cause: e },
            ).toObject()
          }
          return new APIError(
            {
              message: parsed.message,
              isRetryable: parsed.isRetryable,
              responseBody: parsed.responseBody,
            },
            {
              cause: e,
            },
          ).toObject()
        }
        // 260529 Red 反序列化失败时兜底为 Unknown 错误，保留原始 cause
      } catch {}
      return new NamedError.Unknown({ message: JSON.stringify(e) }, { cause: e }).toObject()
  }
}

export * as MessageV2 from "./message-v2"
