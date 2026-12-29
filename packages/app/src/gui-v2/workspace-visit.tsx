import { Icon } from "@redcode-ai/ui/icon"
import { For, Show, createMemo, useContext } from "solid-js"
import { guiV2Locale } from "./strings"
import { WorkspaceInspector } from "./workspace-inspector"

const zh = guiV2Locale === "zh"
const labels = {
  idle: zh ? "空闲" : "Idle",
  busy: zh ? "工作中" : "Working",
  retry: zh ? "重试中" : "Retrying",
}

const receipts: Record<string, string> = zh
  ? { error: "命令失败", stopped: "已停止", background: "后台已启动", unknown: "退出结果未知", completed: "命令成功" }
  : { error: "Command failed", stopped: "Stopped", background: "Launched", unknown: "Unknown exit", completed: "Command succeeded" }

function latestCommand(recent: unknown) {
  if (!Array.isArray(recent)) return
  const entries = recent.filter((row) => Array.isArray(row?.tools)).sort((a, b) => b.time - a.time)
  for (const entry of entries) {
    const tool = entry.tools.findLast((item: { name?: string }) => item?.name === "bash")
    if (tool) return Object.hasOwn(receipts, tool.status) ? receipts[tool.status] : undefined
  }
}

// workspace_visit returns a single session or a page of sessions. Tool output
// can also be a truncated preview, in which case the original fold stays available.
function visits(output: string) {
  try {
    const data = JSON.parse(output)
    const rows: unknown[] = Array.isArray(data?.sessions) ? data.sessions : [data]
    return rows.flatMap((row) => {
      if (!row || typeof row !== "object" || !("sessionID" in row) || typeof row.sessionID !== "string" ||
        !("directory" in row) || typeof row.directory !== "string" || !("title" in row) || typeof row.title !== "string") return []
      const status = "activity" in row ? row.activity : undefined
      const activity = status === "busy" || status === "idle" || status === "retry" ? status : undefined
      return [{ id: row.sessionID, directory: row.directory, title: row.title, activity, receipt: latestCommand("recent" in row && row.recent) } as const]
    })
  } catch {
    return []
  }
}

export function WorkspaceVisitLinks(props: { output: string; visited?: number }) {
  const inspector = useContext(WorkspaceInspector)
  const rows = createMemo(() => visits(props.output))
  const links = createMemo(() => rows().flatMap((row) => {
    const project = inspector?.sessionLink?.(row.directory, row.id)
    return project ? [{ row, project }] : []
  }))
  return (
    <Show when={links().length}>
      <div class="workspace-visits">
        <For each={links()}>
          {({ row, project }) => (
            <a href={project.href} data-action="open-visited-session" data-v2-tooltip={row.directory}>
              <Icon name="folder" />
              <b>{project.title}</b>
              <Show when={row.activity}>
                {(state) => <small data-activity={state()}>{zh ? "查看时 · " : "At visit · "}{labels[state()]}</small>}
              </Show>
              <Show when={row.receipt}>
                <small>{row.receipt}{props.visited && " · " + new Date(props.visited).toLocaleString()}</small>
              </Show>
              <span>{row.title}</span>
              <strong>{zh ? "进入会话" : "Open session"} ↗</strong>
            </a>
          )}
        </For>
      </div>
    </Show>
  )
}
