import { createHash } from "node:crypto"
import { NativeCompaction } from "@/config/native-compaction"
import { MessageV2 } from "./message-v2"
import { withHistoryReader, type HistoryParts } from "./history-parts"
import * as ContextCompaction from "./context-compaction"
import * as NativeContext from "./native-context"
import { settlePromptCaches } from "./prompt-caches"
import type { SessionID } from "./schema"

// 261010 Red 压缩版本由持久化活跃块决定；恢复/重启不依赖插件旁路状态。
// 组装时版本和投影必须来自同一份快照。响应后复核只查最新 id，避免再次解码摘要。
export function revision(sessionID: SessionID, blocks?: readonly ContextCompaction.Block[]) {
  const ids = blocks ? blocks.map((block) => block.id) : ContextCompaction.listIDs(sessionID)
  return createHash("sha256").update(JSON.stringify(ids)).digest("hex")
}

export function settle(sessionID: SessionID, previous: string, next: string) {
  if (previous !== next) settlePromptCaches(sessionID, "native-compaction")
}

// 261105 Red 可选传入同一 step 的活跃块快照：history 与 project 此前各读一次，
// 加上 revision 的 id 投影，同批块每步读库三遍。调用方不传时保持原行为。
// 261114 Red 树会话的可见路径过滤在 filterCompactedOrdered 内部、重排前的时序
//   收集集上做（review finding 2）；无活跃块 = 无覆盖缺口，走链安全。有活跃块时
//   覆盖段被下推过滤掏空链中段（anchor 断头），传 tree=false 退出——走链会截断
//   在首个缺口，跨覆盖段续走需要按块数据改道，那是分支写入方（edit-resend）落
//   地时的事，此刻不静默给出残缺路径。
export function history(
  sessionID: SessionID,
  spec: NativeCompaction.Spec,
  blocks?: ContextCompaction.Block[],
  reader?: HistoryParts,
) {
  const active = blocks ?? ContextCompaction.list(sessionID)
  const hidden = new Set(active.flatMap((block) => block.sourceMessageIDs))
  for (const block of active) hidden.delete(block.anchorID)
  return withHistoryReader(sessionID, reader, (history) => {
    let count = 0
    function* visible() {
      for (const message of MessageV2.streamUncovered(sessionID, hidden, history)) {
        if (++count > spec.maxMessages) throw new Error("Native history exceeds the configured message budget")
        yield message
      }
    }
    return MessageV2.filterCompactedOrdered(visible(), active.length === 0, (messageID) => {
      const node = MessageV2.readStored({ sessionID, messageID })
      if (node && ++count > spec.maxMessages) throw new Error("Native history exceeds the configured message budget")
      return node
    })
  })
}

export function project(
  sessionID: SessionID,
  messages: MessageV2.WithParts[],
  spec: NativeCompaction.Spec,
  blocks?: ContextCompaction.Block[],
) {
  return projection(messages, spec, blocks ?? ContextCompaction.list(sessionID)).view
}

// Selection and the wire use previews. A later commit still verifies the
// complete read, including the middle the model did not receive.
export function projection(messages: MessageV2.WithParts[], spec: NativeCompaction.Spec, blocks: ContextCompaction.Block[]) {
  const cleaned = NativeContext.cleanReferenceEchoes(NativeContext.removeArtifacts(messages))
  const sources = NativeContext.annotate(ContextCompaction.project(cleaned, blocks), spec.maxMessages)
  return { sources, view: NativeContext.sourcePreviews(sources, blocks.at(-1)?.readTailID, spec.protectedTools) }
}
