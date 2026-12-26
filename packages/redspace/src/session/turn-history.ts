import { Effect } from "effect"
import type { NativeCompaction } from "@/config/native-compaction"
import * as ContextCompaction from "./context-compaction"
import { MessageV2 } from "./message-v2"
import * as NativeRuntime from "./native-context-runtime"
import { PromptCaches, settlePromptCaches } from "./prompt-caches"
import type { MessageID, SessionID } from "./schema"

// 同一次会话循环复用消息片段缓存，每一步重新选择历史和压缩块。
export const open = Effect.fnUntraced(function* (sessionID: SessionID, busyEnter: "queue" | "steer") {
  const reader = yield* Effect.acquireRelease(
    Effect.sync(() => MessageV2.createHistoryReader(sessionID)),
    (reader) => Effect.sync(() => reader.dispose()),
  )

  return Effect.fnUntraced(function* (
    spec: NativeCompaction.Spec,
    input: {
      claimedUserID?: MessageID
      ownedQueuedMessageID?: MessageID
    },
  ) {
    const blocks = spec.enabled ? ContextCompaction.list(sessionID) : undefined
    const revision = blocks && NativeRuntime.revision(sessionID, blocks)
    const pin = PromptCaches.msgPin.get(sessionID)
    if (blocks && pin && pin.nativeRevision !== revision) settlePromptCaches(sessionID, "native-compaction")

    // 两条读取路径都在重排之前选分支。原生投影会隐藏失败的摘要，必须先记录失败状态。
    const history = blocks
      ? NativeRuntime.history(sessionID, spec, blocks, reader)
      : yield* MessageV2.filterCompactedEffect(sessionID, reader, "prompt")
    const summary = blocks && history.findLast((m) => m.info.role === "assistant" && m.info.summary === true)?.info
    const nativeFailed = summary?.role === "assistant" && summary.error !== undefined

    // 待编辑的消息不能选中 agent、消耗召回或写入缓存。已领取的消息可能早于压缩边界。
    const visibility = { busyEnter, ownedQueuedMessageID: input.ownedQueuedMessageID }
    let claimed: MessageV2.WithParts | undefined
    const messages = history.filter((message) => {
      if (message.info.id === input.claimedUserID) claimed = message
      return MessageV2.isVisibleInTurn(message, visibility)
    })
    if (input.claimedUserID && !claimed) {
      claimed = yield* MessageV2.get({ sessionID, messageID: input.claimedUserID }).pipe(Effect.orDie)
      if (MessageV2.isVisibleInTurn(claimed, visibility)) messages.push(claimed)
    }

    // 领取顺序优先于压缩触发消息的时间。随后到达的 steer 仍能接管本轮。
    const latest = MessageV2.latest(messages)
    const user =
      claimed?.info.role === "user" &&
      MessageV2.isVisibleInTurn(claimed, visibility) &&
      !(latest.user?.delivery === "steer" && MessageV2.compareTime(latest.user, claimed.info) > 0)
        ? claimed.info
        : latest.user
    return { messages, user, latest, blocks, revision, nativeFailed }
  })
})

export * as TurnHistory from "./turn-history"
