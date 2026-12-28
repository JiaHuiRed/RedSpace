import { ComputerPrivacy } from "./computer-privacy"
import type { ToolCallSummary } from "./message-v2"
import type { PartID } from "./schema"

// See docs/notes/implemented/feature/2026-08-14-repeat-tool-reminder-soft-layer.md
export const THRESHOLDS: readonly number[] = [3, 5, 8]
export const EXCLUDED_TOOLS: ReadonlySet<string> = new Set(["todowrite", "todoread"])

// Result-aware advice is independent of the consecutive 3/5/8 thresholds.
// Never echo arguments, errors or tool-provided strings in this notice.
export const SAME_RESULT =
  "[System notice] This call returned the same result as an earlier call with identical arguments. Use that result or change your approach unless something has changed."

/** 详细文案里参数预览的字符上限（头部截断，防 write/edit 大载荷灌进下一请求）。 */
const PREVIEW_CHARS = 500

type Call = Pick<ToolCallSummary, "id" | "messageID" | "tool" | "failure"> & {
  status: ToolCallSummary["state"]["status"]
  args: string
}

// Parallel calls cannot react to each other. Keep the latest per step and
// normalize each input once for both the reminder and the permission check.
export function history(parts: readonly ToolCallSummary[]) {
  const seen = new Set<string>()
  const calls: Call[] = []
  for (let i = parts.length - 1; i >= 0; i--) {
    const { id, messageID, tool, state, failure } = parts[i]
    const args = inputKey(state.input)
    const key = `${messageID}\0${tool}\0${args}`
    if (seen.has(key)) continue
    seen.add(key)
    calls.push({ id, messageID, tool, status: state.status, args, failure })
  }
  return calls.reverse()
}

export function chainLength(parts: readonly Call[], tool: string, args: string) {
  let count = 0
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]
    if (EXCLUDED_TOOLS.has(part.tool) || part.status === "pending" || part.status === "running") continue
    if (part.tool !== tool || part.args !== args) break
    count++
  }
  return count
}

export function loopTools(
  parts: readonly Call[],
  tool: string,
  args: string,
  outputs: (ids: PartID[]) => ReadonlyMap<PartID, string>,
) {
  const same = (part: Call) => part.tool === tool && part.args === args
  const completed = parts.slice(-3)
  if (completed.length === 3 && completed.every((part) => part.status === "completed" && same(part))) {
    const keys = outputs(completed.map((part) => part.id))
    const first = keys.get(completed[0].id)
    if (first !== undefined && completed.every((part) => keys.get(part.id) === first)) return [tool]
  }

  // Two identical failures already count toward the step-based failure budget.
  const previous = parts.slice(-2)
  if (previous.length < 2) return
  if (previous.some((part) => part.status === "error") && previous.every((part) => part.status !== "pending" && same(part))) {
    const failure = previous[0].failure
    if (!failure || !previous.every((part) => part.status === "error" && part.failure === failure)) return [tool]
  }

  // ABABAB and ABCABC require six separate steps, including the current call.
  const prior = parts.slice(-5)
  if (!prior.some((part) => part.status === "error") || new Set(prior.map((part) => part.messageID)).size !== 5) return
  if (prior.some((part) => part.status === "pending" || ComputerPrivacy.isTyping(part.tool))) return
  const cycle = [...prior, { tool, args }]
  const keys = cycle.map((part) => `${part.tool}\0${part.args}`)
  if (new Set(keys).size === 1) return
  if ([2, 3].some((period) => keys.every((key, i) => key === keys[i % period])))
    return [...new Set(cycle.map((part) => part.tool))]
}

// Sort object keys recursively, preserving array order.
export function inputKey(input: unknown): string {
  return JSON.stringify(input, (_key: string, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  )
}

/**
 * 含本次共 count 次连续同参时的提醒文案；未命中阈值返回 null。
 * 文案体例对齐 text-loop-detection 的 RECOVERY_PROMPTS（[System notice] 前缀、英文）。
 */
export function reminderFor(tool: string, inputJSON: string, count: number): string | null {
  if (!THRESHOLDS.includes(count)) return null
  // 260930 Red 工具名也来自外部定义，和参数预览一起限长，整条注记保持在 4KiB 内。
  const toolPreview = tool.length > PREVIEW_CHARS ? `${tool.slice(0, PREVIEW_CHARS)}…` : tool
  if (count === THRESHOLDS[0]) {
    return `[System notice] Called "${toolPreview}" ${count} times with identical arguments. Check what changed in the latest result.`
  }
  const preview =
    inputJSON.length > PREVIEW_CHARS
      ? `${inputJSON.slice(0, PREVIEW_CHARS)}… (+${inputJSON.length - PREVIEW_CHARS} more chars)`
      : inputJSON
  return (
    `[System notice] Repeated tool call detected:\n` +
    `- tool: ${toolPreview}\n` +
    `- consecutive_calls: ${count}\n` +
    `- arguments: ${preview}\n` +
    `Compare the results. If unchanged, reuse the result or adjust the request.`
  )
}
