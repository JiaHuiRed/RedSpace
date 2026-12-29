import type { Part } from "@redcode-ai/sdk/v2/client"
import { createMemo, For } from "solid-js"
import type { ReaderTurn } from "./reader-insights"
import { guiV2Locale } from "./strings"

const zh = guiV2Locale === "zh"

export const openReminders = () =>
  window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "reminders" } }))

// Historical receipts never poll the current schedule. Open settings to see or change it.
function receipts(turn: ReaderTurn, parts: (id: string) => readonly Part[]) {
  const result = new Map<string, string>()
  for (const tool of turn.tools) {
    if (tool.tool !== "reminder" || tool.status !== "completed") continue
    const part = parts(tool.messageID).find((part) => part.id === tool.id)
    if (part?.type !== "tool" || part.state.status !== "completed") continue
    try {
      const row = JSON.parse(part.state.output)
      if (typeof row.id !== "string") continue
      if (row.deleted) {
        result.set(row.id, zh ? "提醒已取消" : "Reminder cancelled")
        continue
      }
      if (typeof row.text !== "string") continue
      const zone = row.schedule?.zone || Intl.DateTimeFormat().resolvedOptions().timeZone
      const when = row.paused ? (zh ? "已暂停" : "Paused") : Number.isFinite(row.next_at)
        ? new Date(row.next_at).toLocaleString(zh ? "zh-CN" : "en", {
            dateStyle: "medium", timeStyle: "short", timeZone: zone,
          }) + " · " + zone
        : (zh ? "无后续时间" : "No upcoming time")
      result.set(row.id, [row.text, when].join(" · "))
    } catch {
      // A truncated or old tool result still has its original detail view.
    }
  }
  return [...result.values()]
}

export function ReminderReceipts(props: { turn: ReaderTurn; parts: (id: string) => readonly Part[] }) {
  const rows = createMemo(() => receipts(props.turn, props.parts))
  return (
    <For each={rows()}>{(row) => (
      <div class="session-recovery">
        <div>
          <strong>{zh ? "提醒回执" : "Reminder receipt"}</strong>
          <span>{row}</span>
          <button type="button" class="gui-v2-button" data-action="manage-reminders" onClick={openReminders}>
            {zh ? "管理提醒" : "Manage reminders"}
          </button>
        </div>
      </div>
    )}</For>
  )
}
