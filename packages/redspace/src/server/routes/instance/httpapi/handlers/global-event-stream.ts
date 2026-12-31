import { messageForDisplay } from "@redcode-ai/core/util/message-display"
import { Cause, Effect, Queue, Schema, Stream } from "effect"
import type * as Sse from "effect/encoding/Sse"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { Bus } from "@/bus"
import type { ConfigServer } from "@/config/server"
import { MessageV2 } from "@/session/message-v2"
import * as Log from "@redcode-ai/core/util/log"
import { eventData } from "./sse-encode"
import { referenceToolAttachments } from "./tool-attachment"

const log = Log.create({ service: "server" })
const partUpdated = MessageV2.Event.PartUpdated
const projectedEvents = new WeakMap<GlobalEvent, GlobalEvent>()

function displayMessage(event: GlobalEvent) {
  const payload = event.payload
  if (payload?.type !== MessageV2.Event.Updated.type || !payload.properties?.info) return event
  const info = messageForDisplay(payload.properties.info)
  if (info === payload.properties.info) return event
  return { ...event, payload: { ...payload, properties: { ...payload.properties, info } } }
}

function withAttachmentReferences(event: GlobalEvent) {
  const payload = event.payload
  if (payload?.type === partUpdated.type) {
    const properties = payload.properties
    if (!properties?.part) return event
    const part = referenceToolAttachments(properties.part)
    if (part === properties.part) return event
    return { ...event, payload: { ...payload, properties: { ...properties, part } } }
  }
  // The same update is also broadcast in the workspace replication envelope.
  const sync = payload?.type === "sync" && payload.syncEvent
  if (sync?.type !== `${partUpdated.type}.${partUpdated.version}` || !sync.data?.part) return event
  const part = referenceToolAttachments(sync.data.part)
  if (part === sync.data.part) return event
  return { ...event, payload: { ...payload, syncEvent: { ...sync, data: { ...sync.data, part } } } }
}

function eventWithAttachmentReferences(event: GlobalEvent) {
  const existing = projectedEvents.get(event)
  if (existing) return existing
  const projected = withAttachmentReferences(event)
  projectedEvents.set(event, projected)
  return projected
}

export class GlobalEventStreamError extends Schema.TaggedError<GlobalEventStreamError>()("GlobalEventStreamError", {
  reason: Schema.Literals(["events", "bytes", "encoding"]),
  maxEvents: Schema.Number,
  maxBytes: Schema.Number,
}) {}

// 261009 Red 每连接按条数和序列化字节双限额；不静默丢事件、不阻塞 GlobalBus 发布者。
// 决策：docs/notes/implemented/bug-fix/2026-10-09-global-sse-buffer.md
export function globalEventStream(
  limits: ReturnType<typeof ConfigServer.resolveEventBuffer>,
  { attachmentReferences, omitSync, display }: { display?: boolean; attachmentReferences?: boolean; omitSync?: boolean } = {},
) {
  return Stream.suspend(() => {
    let pendingEvents = 0
    let pendingBytes = 0
    let closed = false
    return Stream.callback<{ event: Sse.Event; bytes: number }, GlobalEventStreamError>(
      (queue) => {
        const fail = (reason: "events" | "bytes" | "encoding") => {
          closed = true
          GlobalBus.off("event", handler)
          log.warn("global event stream failed", { reason, ...limits, pendingEvents, pendingBytes })
          Queue.failCauseUnsafe(queue, Cause.fail(new GlobalEventStreamError({ reason, ...limits })))
        }
        const handler = (event: GlobalEvent) => {
          if (closed || (omitSync && event.payload?.type === "sync")) return
          if (pendingEvents >= limits.maxEvents) return fail("events")
          let encoded: Sse.Event
          try {
            const projected = attachmentReferences ? eventWithAttachmentReferences(event) : event
            encoded = eventData(display ? displayMessage(projected) : projected)
          } catch {
            // 261009 Red 序列化失败只终止本订阅，不能沿同步 emit 污染生产者或其他 listener。
            return fail("encoding")
          }
          const bytes = Buffer.byteLength(encoded.data, "utf8")
          if (bytes > limits.maxBytes - pendingBytes) return fail("bytes")
          pendingEvents += 1
          pendingBytes += bytes
          if (!Queue.offerUnsafe(queue, { event: encoded, bytes })) fail("events")
        }
        return Effect.acquireRelease(
          Effect.sync(() => {
            GlobalBus.on("event", handler)
            // Ready means the listener is already installed, not merely that HTTP headers were sent.
            handler({ payload: { id: Bus.createID(), type: "server.connected", properties: {} } })
          }),
          () =>
            Effect.sync(() => {
              closed = true
              GlobalBus.off("event", handler)
            }),
        )
      },
      { bufferSize: limits.maxEvents, strategy: "dropping" },
    ).pipe(
      Stream.map((item) => {
        pendingEvents -= 1
        pendingBytes -= item.bytes
        return item.event
      }),
    )
  })
}
