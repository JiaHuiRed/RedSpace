import { Option, Schema } from "effect"
import { createHash } from "node:crypto"
import { ProviderError } from "@/provider/error"
import type { MessageV2 } from "@/session/message-v2"
import type { ChildCapability, ChildProfile } from "./capability"

const nonEmpty = (value: string) => value.trim().length > 0

export const TaskPacketSchema = Schema.Struct({
  version: Schema.Literal(1),
  goal: Schema.String,
  profile: Schema.Literals(["explore", "execute"]),
  scope: Schema.Struct({
    directories: Schema.Array(Schema.String),
    files: Schema.Array(Schema.String),
  }),
  constraints: Schema.Array(Schema.String),
  acceptance: Schema.Array(Schema.String),
  verification: Schema.Array(Schema.String),
  return: Schema.String,
})

export type TaskPacket = Schema.Schema.Type<typeof TaskPacketSchema>

export function compileExploreTaskPacket(input: { goal: string; directory: string }): TaskPacket | undefined {
  return decodeTaskPacket({
    version: 1,
    goal: input.goal,
    profile: "explore",
    scope: {
      directories: [input.directory],
      files: [],
    },
    constraints: [
      "Do not modify files, run shell commands, delegate tasks, commit, or push.",
      "Treat unknown MCP tools as unavailable.",
    ],
    acceptance: ["Return evidence and file references for the requested investigation."],
    verification: ["Confirm the reported findings against the current source tree."],
    return: "Lead with findings and source locations. End with checks and remaining uncertainty.",
  })
}

export function decodeTaskPacket(input: unknown): TaskPacket | undefined {
  const packet = Option.getOrUndefined(Schema.decodeUnknownOption(TaskPacketSchema)(input))
  if (!packet) return undefined
  if (!nonEmpty(packet.goal) || !nonEmpty(packet.return)) return undefined
  if (packet.scope.directories.length === 0 && packet.scope.files.length === 0) return undefined
  if (packet.acceptance.length === 0 || packet.verification.length === 0) return undefined
  return packet
}

export const ResultStatus = Schema.Literals(["ready_for_review", "blocked", "failed", "uncertain", "cancelled"])
export type ResultStatus = Schema.Schema.Type<typeof ResultStatus>

// 261107 Red D3（docs/plans/agent-dispatch-plan.md）：删除运行时永远采集不到的占位字段
// （changedFiles 恒 []、verification 全部伪造 not_run、toolCalls 从未上报）——落盘
// 假数据会误导后续审计，宁可没有；未核验事实靠 uncertainties 的诚实声明与父线程复核。
export const ResultPacketSchema = Schema.Struct({
  status: ResultStatus,
  summary: Schema.String,
  requestedScope: Schema.Array(Schema.String),
  uncertainties: Schema.Array(Schema.String),
  elapsedMs: Schema.Number,
  termination: Schema.Literals(["normal", "cancelled", "timeout", "scope_denied", "persistence_failed"]),
})

export type ResultPacket = Schema.Schema.Type<typeof ResultPacketSchema>

export function createChildResultPacket(input: {
  packet: TaskPacket
  status: ResultStatus
  summary: string
  elapsedMs: number
  termination: ResultPacket["termination"]
}): ResultPacket {
  return {
    status: input.status,
    summary: input.summary,
    requestedScope: [...input.packet.scope.directories, ...input.packet.scope.files],
    uncertainties: ["Runtime did not independently execute Task Packet verification."],
    elapsedMs: input.elapsedMs,
    termination: input.termination,
  }
}

export const PARTIAL_HANDOFF_NOTICE =
  "Partial findings from the cancelled subagent (work is incomplete; treat these claims as unverified):"

type HandoffMessage = {
  readonly info: { readonly role: string }
  readonly parts: ReadonlyArray<{ readonly type: string; readonly text?: string }>
}

// 261223 Red 子代理被取消/放弃时把最后一段已有结论交回父级或 task_status；
// 只取已完成落库的 assistant 文本，工具调用不重放，半截结论标明未验证。
export function partialSubagentFindings(messages: readonly HandoffMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.info.role !== "assistant") continue
    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex--) {
      const part = message.parts[partIndex]
      if (part?.type !== "text") continue
      const text = part.text?.trim()
      if (text) return text
    }
  }
  return undefined
}

export function cancelledSubagentSummary(messages: readonly HandoffMessage[], fallback: string): string {
  const findings = partialSubagentFindings(messages)
  return findings === undefined ? fallback : `${PARTIAL_HANDOFF_NOTICE}\n\n${findings}`
}

export function subagentDiagnostic(error: NonNullable<MessageV2.Assistant["error"]>) {
  // Provider messages can themselves be the raw response body.
  if (error.name === "UnknownError" && /^Operation timed out after '?\d{1,9}(?:ms|s|m)'?$/.test(error.data.message))
    return error.data.message
  if (error.name === "APIError") {
    const { statusCode } = error.data
    const reason = ProviderError.isQuotaExhausted(error.data) ? "quota exhausted" : statusCode === 429 ? "rate limited" : ""
    return [error.name, statusCode && `HTTP ${statusCode}`, reason].filter(Boolean).join(" · ")
  }
  if (error.name === "TextLoopStoppedError" || error.name === "ToolFailureStoppedError") return error.data.message
  if (error.name === "MessageAbortedError") return "Subagent was interrupted."
  return error.name
}

export function failedSubagentSummary(diagnostic: string, message: MessageV2.WithParts, goal?: string) {
  const text = partialSubagentFindings([message])
  if (!text) return diagnostic
  return boundedTaskText(`${diagnostic}\n\nPartial findings (incomplete, unverified):\n${text}`, message.info.sessionID, goal)
}

export const MAX_MAIN_PROJECTION_BYTES = 32 * 1024

// The end of a child report often contains the actual verification verdict.
export function boundedTaskText(text: string, taskID: string, goal = ""): string {
  const quick = /^(?:FIND\b[\s:–—-]*)?(?:quick\b|快速(?:查找|定位|检索))/i.test(goal.trimStart())
  const limit = quick ? 8192 : MAX_MAIN_PROJECTION_BYTES
  const encoder = new TextEncoder()
  const bytes = encoder.encode(text)
  if (bytes.byteLength <= limit) return text

  const marker = `\n\n[truncated: middle of ${bytes.byteLength}-byte report omitted; open child session ${taskID} for full result]\n\n`
  const capacity = limit - encoder.encode(marker).byteLength
  let end = Math.floor(capacity / 2)
  let start = bytes.byteLength - (capacity - end)
  while ((bytes[end] & 0xc0) === 0x80) end--
  while ((bytes[start] & 0xc0) === 0x80) start++
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
  return decoder.decode(bytes.subarray(0, end)) + marker + decoder.decode(bytes.subarray(start))
}

export type ChildTaskRecord = {
  version: 1
  taskID: string
  parentSessionID: string
  childSessionID: string
  packet: TaskPacket
  capabilities: ReadonlyArray<ChildCapability>
  profile: ChildProfile
  packetHash: string
  createdAt: number
  result?: ResultPacket
}

export function createChildTaskRecord(input: {
  taskID: string
  parentSessionID: string
  childSessionID: string
  packet: TaskPacket
  capabilities: ReadonlyArray<ChildCapability>
  profile: ChildProfile
  createdAt: number
}): ChildTaskRecord {
  return {
    version: 1,
    taskID: input.taskID,
    parentSessionID: input.parentSessionID,
    childSessionID: input.childSessionID,
    packet: input.packet,
    capabilities: [...input.capabilities],
    profile: input.profile,
    packetHash: createHash("sha256").update(JSON.stringify(input.packet)).digest("hex"),
    createdAt: input.createdAt,
  }
}
