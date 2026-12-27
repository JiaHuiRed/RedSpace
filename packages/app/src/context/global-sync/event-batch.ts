import type { Event } from "@redcode-ai/sdk/v2/client"

// SSE 合并窗口：delta 与快照的先后按**到达序**比较——旧实现把「同批出现过
// 快照的 Part」的所有 delta 整批跳过，连最后一次快照之后到达的增量也一起吃掉
// （updated(A), updated(AB), delta(C) 会丢成 AB）。
type QueuedEvent = { directory: string; payload: Event; at: number; epoch: number; replaced?: boolean }

const deltaKey = (directory: string, messageID: string, partID: string, epoch: number) =>
  `${epoch}:${directory}:${messageID}:${partID}`

export function createEventBatch() {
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
  }

  const pull = () => {
    if (active.length === 0) return
    const events = active
    // Compact in place so a replacement is emitted at its real arrival position.
    let next = 0
    for (const event of events) {
      if (event.replaced) continue
      if (snapshotAt.size && event.payload.type === "message.part.delta") {
        const props = event.payload.properties
        const at = snapshotAt.get(deltaKey(event.directory, props.messageID, props.partID, event.epoch))
        if (at !== undefined && event.at < at) continue
      }
      events[next++] = event
    }
    events.length = next
    active = spare
    spare = events
    active.length = 0
    coalesced.clear()
    snapshotAt.clear()
    epoch = 0
    return events
  }

  const done = () => {
    spare.length = 0
  }

  return { push, pull, done }
}
