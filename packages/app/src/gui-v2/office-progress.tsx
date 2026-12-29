import type { Part } from "@redcode-ai/sdk/v2/client"
import { createMemo, For, Show } from "solid-js"
import type { ReaderTurn } from "./reader-insights"
import { guiV2Locale } from "./strings"
import "./session-recovery.css"

const zh = guiV2Locale === "zh"

function receipts(turn: ReaderTurn | undefined, parts: (id: string) => readonly Part[]) {
  if (!turn) return []
  const last = turn.assistants.at(-1)
  if (!last || (!last.error && turn.finish !== "error" && turn.finish !== "length" && turn.complete)) return []
  const items = new Map<string, { path: string; confirmed: boolean; message: string; version?: string }>()
  for (const message of turn.assistants) {
    if (message.parentID !== turn.user.id) continue
    for (const part of parts(message.id)) {
      if (part.type !== "tool" || (part.tool !== "office" && part.tool !== "bash")) continue
      const state = part.state
      const args = state.input
      const targets = part.tool === "office" ? [args.output] : Array.isArray(args.deliver)
        ? args.deliver.map((item) => item?.file) : []
      const delivery = state.status === "completed" && (part.tool === "office" || state.metadata.exit === 0)
        ? state.metadata.deliveries : undefined
      const outputs = Array.isArray(delivery) ? delivery : []
      for (const path of targets) {
        if (typeof path !== "string" || !path) continue
        const normalized = path.replaceAll("\\", "/")
        const found = outputs.find((item) => item?.request === path || item?.path === path ||
          (typeof item?.path === "string" && item.path.replaceAll("\\", "/") === normalized))
        const key = [part.tool === "bash" ? args.workdir : "", normalized].join("\n")
        items.set(key, { path: found?.path ?? path, confirmed: !!found, message: message.id, version: found?.version })
      }
    }
  }
  return [...items.values()]
}

// Only a user action can copy a receipt. A missing receipt never schedules another export.
export function OfficeProgress(props: {
  turn?: ReaderTurn
  parts: (id: string) => readonly Part[]
  jump: (id: string) => void
  quote: (text: string) => boolean
}) {
  const files = createMemo(() => receipts(props.turn, props.parts))
  const status = (confirmed: boolean) => confirmed ? (zh ? "已有回执" : "Recorded") : (zh ? "需核实" : "Unconfirmed")
  return (
    <Show when={files().length}>
      <details class="session-recovery">
        <summary>{zh ? "上次办公任务" : "Interrupted work"} · {files().length} {zh ? "个文件" : "files"}</summary>
        <ul>
          <For each={files()}>{(file) => (
            <li><button type="button" onClick={() => props.jump(file.message)}>{status(file.confirmed)} · {file.path}</button></li>
          )}</For>
        </ul>
        <div>
          <span>{zh ? "仅显示当时的记录，未重新执行。" : "Historical receipts only. No actions repeated."}</span>
          <button type="button" class="gui-v2-button" onClick={() => props.quote(files().map((file) =>
            [status(file.confirmed), file.path, file.version].filter(Boolean).join(" · ")).join("\n"))}>
            {zh ? "引用进度" : "Quote progress"}
          </button>
        </div>
      </details>
    </Show>
  )
}
