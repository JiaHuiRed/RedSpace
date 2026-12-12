import type { AssistantMessage, Message, Part, UserMessage } from "@redcode-ai/sdk/v2"

/** 一轮对话：父 user 消息与本轮全部 assistant step，按 parentID 归组。 */
export type Turn = {
  user?: UserMessage
  assistants: AssistantMessage[]
}

/**
 * 261212 Red 长会话：一次遍历把消息按 parentID 建成轮次索引。会话页的插队送达判定
 * 和已完成回复的耗时/工具数都从这里取，避免每条可见回复各扫一遍全量消息。
 */
export function indexTurns(messages: readonly Message[]): Map<string, Turn> {
  const turns = new Map<string, Turn>()
  for (const message of messages) {
    if (message.role === "user") {
      const turn = turns.get(message.id) ?? { assistants: [] }
      turn.user = message
      turns.set(message.id, turn)
      continue
    }
    const turn = turns.get(message.parentID) ?? { assistants: [] }
    turn.assistants.push(message)
    turns.set(message.parentID, turn)
  }
  return turns
}

/**
 * 已完成回复的耗时与工具数，口径与 261027 Red 相同：耗时覆盖整个 user turn；工具数
 * 只计完成时间之前、同一 parentID 的 assistant step，同一 step 内重复 callID 只计
 * 一次，子代理内部调用属于子会话。
 */
export function turnStats(
  turn: Turn | undefined,
  part: (messageID: string) => readonly Part[] | undefined,
  message: AssistantMessage,
) {
  const final = message.finish && !["tool-calls", "unknown"].includes(message.finish)
  if (!final || !message.time.completed || !turn?.user?.time) return { duration: 0, toolCalls: 0 }
  const completed = message.time.completed
  const duration = completed - turn.user.time.created
  if (!duration) return { duration: 0, toolCalls: 0 }
  let toolCalls = 0
  for (const step of turn.assistants) {
    if (step.time.created > completed) continue
    const calls = new Set<string>()
    for (const p of part(step.id) ?? []) if (p.type === "tool") calls.add(p.callID)
    toolCalls += calls.size
  }
  return { duration, toolCalls }
}
