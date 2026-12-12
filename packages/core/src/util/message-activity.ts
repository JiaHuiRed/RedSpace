type ActivityMessage =
  | { role: "user"; time: { created: number } }
  | { role: "assistant"; summary?: boolean; time: { created: number; firstChunk?: number; completed?: number } }

// Session metadata also changes on permission edits and compaction. Only count conversation turns.
export function messageActivityTime(
  message: ActivityMessage,
  parts: readonly { type: string; synthetic?: boolean; ignored?: boolean }[],
) {
  if (message.role === "assistant") {
    if (message.summary) return 0
    return message.time.completed ?? message.time.firstChunk ?? message.time.created
  }
  const visible = parts.some((part) =>
    part.type !== "compaction" && (part.type !== "text" || (!part.synthetic && !part.ignored)),
  )
  return visible ? message.time.created : 0
}
