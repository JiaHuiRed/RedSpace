import type { Event } from "@redcode-ai/sdk/v2/client"

// 261011 Red B1-b: SSE 合并窗口的纯函数模型（审计 GUI-02）。从 global-sdk.tsx
// 抽出便于事件回放测试；delta 与快照的先后按**到达序**比较——旧实现把「同批出现过
// 快照的 Part」的所有 delta 整批跳过，连最后一次快照之后到达的增量也一起吃掉
// （updated(A), updated(AB), delta(C) 会丢成 AB）。
export type QueuedEvent = { directory: string; payload: Event; at: number; epoch?: number; replaced?: boolean }

const deltaKey = (directory: string, messageID: string, partID: string, epoch = 0) =>
  `${epoch}:${directory}:${messageID}:${partID}`

// The focused reader may wait for a frame. Do not let a later snapshot erase
// events that approval or completion observers must see before that point.
function endsFrame(event: Event) {
  switch (event.type) {
    case "message.removed":
    case "message.part.removed":
    case "session.deleted":
    case "session.idle":
    case "session.error":
    case "permission.asked":
    case "permission.replied":
    case "question.asked":
    case "question.replied":
    case "question.rejected":
      return true
    case "session.status":
      return event.properties.status.type !== "busy"
    case "message.updated": {
      const message = event.properties.info
      return message.role === "assistant" && message.time.completed !== undefined
    }
    case "message.part.updated": {
      const part = event.properties.part
      if (part.type === "tool") return part.state.status === "completed" || part.state.status === "error"
      return (part.type === "text" || part.type === "reasoning") && part.time?.end !== undefined
    }
    default:
      return false
  }
}

export function createEventBatch(mergeContiguous = false) {
  let active: QueuedEvent[] = []
  let spare: QueuedEvent[] = []
  let arrival = 0
  let epoch = 0
  const coalesced = new Map<string, number>()
  // 每个 Part 最近一次完整快照的到达序；只有到达时刻早于它的 delta 才视为被快照覆盖。
  const snapshotAt = new Map<string, number>()

  const key = (directory: string, payload: Event) => {
    if (payload.type === "session.status" || payload.type === "session.error") {
      const k = `${epoch}:session.status:${directory}:${payload.properties.sessionID}`
      // Only merge busy phases within a run. Moving its start past an error erases that
      // error; dropping idle/retry also hides a new run on servers without `since`.
      if (payload.type === "session.status" && payload.properties.status.type === "busy") return k
      coalesced.delete(k)
      return
    }
    if (payload.type === "lsp.updated") return `${epoch}:lsp.updated:${directory}`
    if (payload.type === "message.part.updated") {
      const part = payload.properties.part
      return `message.part.updated:${deltaKey(directory, part.messageID, part.id, epoch)}`
    }
  }

  const push = (directory: string, payload: Event) => {
    // A deletion/reset ends the lifecycle. A later snapshot cannot cover earlier deltas
    // across that boundary, even if the server reuses the same part ID.
    switch (payload.type) {
      case "message.removed":
      case "message.part.removed":
      case "session.deleted":
      case "global.disposed":
      case "server.instance.disposed":
      case "server.connected":
        epoch++
    }
    // Only the focused GUI reader opts in. A shared observer may need each
    // event id. Merge adjacent offsets only, never crossing any other event.
    if (mergeContiguous && payload.type === "message.part.delta") {
      const previous = active.at(-1)
      const next = payload.properties
      if (previous?.directory === directory && previous.payload.type === payload.type && next.version) {
        const last = previous.payload.properties
        if (last.version === next.version && last.sessionID === next.sessionID && last.messageID === next.messageID &&
            last.partID === next.partID && last.field === next.field && last.offset !== undefined &&
            last.offset + last.delta.length === next.offset && last.delta.length + next.delta.length <= 32768) {
          previous.payload = { ...previous.payload, properties: { ...last, delta: last.delta + next.delta } }
          return false
        }
      }
    }
    const k = key(directory, payload)
    const at = arrival++
    if (k) {
      const i = coalesced.get(k)
      if (i !== undefined) active[i].replaced = true
      coalesced.set(k, active.length)
    }
    if (payload.type === "message.part.updated") {
      const part = payload.properties.part
      snapshotAt.set(deltaKey(directory, part.messageID, part.id, epoch), at)
    }
    active.push({ directory, payload, at, epoch })
    if (!mergeContiguous || !endsFrame(payload)) return false
    epoch++
    return true
  }

  const pull = () => {
    if (active.length === 0) return
    const events = active
    // Compact in place so a replacement is emitted at its real arrival position.
    let next = 0
    for (const event of events) if (!event.replaced) events[next++] = event
    events.length = next
    const snapshots = snapshotAt.size > 0 ? new Map(snapshotAt) : undefined
    active = spare
    spare = events
    active.length = 0
    coalesced.clear()
    snapshotAt.clear()
    epoch = 0
    return { events, snapshots }
  }

  const done = () => {
    spare.length = 0
  }

  const clear = () => {
    active.length = 0
    spare.length = 0
    coalesced.clear()
    snapshotAt.clear()
    epoch = 0
  }

  // Disposal may run inside an observer of the batch being drained.
  const pending = (matches: (item: QueuedEvent) => boolean) => active.some(matches) || spare.some(matches)
  return { push, pull, done, clear, pending }
}

export const isSupersededDelta = (event: QueuedEvent, snapshots: Map<string, number> | undefined) => {
  if (!snapshots || event.payload.type !== "message.part.delta") return false
  const props = event.payload.properties
  const at = snapshots.get(deltaKey(event.directory, props.messageID, props.partID, event.epoch))
  return at !== undefined && event.at < at
}

export type BatchStats = { received: number; emitted: number; superseded: number; kinds: Record<string, number> }

// 261011 Red B0.1: 转发 + 真值统计（审计 ZW-01）。必须在 done() 之前调用——done 复用并
// 清空 pulled.events 指向的同一数组对象（spare 双缓冲），事后读 length 恒为 0（21d0f715 的教训）。
export const processBatch = (
  pulled: { events: QueuedEvent[]; snapshots: Map<string, number> | undefined },
  emit: (event: QueuedEvent) => void,
  collectStats = true,
): BatchStats | undefined => {
  const stats: BatchStats | undefined = collectStats
    ? { received: pulled.events.length, emitted: 0, superseded: 0, kinds: {} }
    : undefined
  for (const event of pulled.events) {
    if (stats) stats.kinds[event.payload.type] = (stats.kinds[event.payload.type] ?? 0) + 1
    if (isSupersededDelta(event, pulled.snapshots)) {
      if (stats) stats.superseded++
      continue
    }
    emit(event)
    if (stats) stats.emitted++
  }
  return stats
}
