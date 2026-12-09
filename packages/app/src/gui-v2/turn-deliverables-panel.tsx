import { children, type JSX } from "solid-js"
import { createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { HtmlPreviewTarget } from "./html-preview-path"
import { deliverablePreviewTarget } from "./deliverable-preview-target"
import { isWindowsRoot } from "@/context/file/path"
import { turnDeliverablesT } from "./turn-deliverables.strings"
import type { TurnDeliverable } from "./turn-deliverables"
import "./turn-deliverables.css"

const INITIAL_LIMIT = 4
const PAGE_STEP = 8

function filename(path: string) {
  const segments = path.split(/[\\/]/)
  return segments[segments.length - 1] || path
}

function directoryOf(path: string) {
  const index = path.lastIndexOf("/")
  return index > 0 ? path.slice(0, index) : ""
}

export function deliverableAbsolutePath(directory: string, path: string) {
  const windows = isWindowsRoot(directory)
  const root = (windows ? directory.replaceAll("/", "\\") : directory).replace(/[\\/]+$/, "")
  const separator = windows ? "\\" : "/"
  return `${root}${separator}${path.split("/").join(separator)}`
}

type OpenResult = "opened" | "copied" | "failed"

// 与 workspace-settings-files.tsx 相同的系统打开入口：桌面交给 openPath，网页端回退为复制路径。
// 失败不再静默吞掉，由卡片反馈给用户。
async function openWithSystem(path: string): Promise<OpenResult> {
  const api = (window as { api?: { openPath?: (path: string) => Promise<void> } }).api
  if (api?.openPath) {
    try {
      await api.openPath(path)
      return "opened"
    } catch {
      return "failed"
    }
  }
  try {
    if (!navigator.clipboard) return "failed"
    await navigator.clipboard.writeText(path)
    return "copied"
  } catch {
    return "failed"
  }
}

function hasSystemOpener() {
  return typeof window !== "undefined" && !!(window as { api?: { openPath?: unknown } }).api?.openPath
}

function openLabel() {
  return hasSystemOpener() ? turnDeliverablesT("open") : turnDeliverablesT("copyPath")
}

function CompactDeliverable(props: { file: TurnDeliverable; action: string; onOpen: () => void; onSource: () => void }) {
  const directory = () => directoryOf(props.file.path)
  return (
    <article class="gui-v2-turn-deliverable-compact" data-kind={props.file.kind}>
      <button
        type="button"
        class="gui-v2-turn-deliverable-compact-open"
        data-action="open-deliverable"
        aria-label={`${props.action} ${props.file.path}`}
        data-v2-tooltip={props.file.path}
        onClick={props.onOpen}
      >
        <span class="gui-v2-turn-deliverable-compact-name">{filename(props.file.path)}</span>
        <span class="gui-v2-turn-deliverable-compact-action">{props.action}</span>
      </button>
      <div class="gui-v2-turn-deliverable-compact-meta">
        <Show when={directory()}>
          {(dir) => (
            <>
              <span class="gui-v2-turn-deliverable-compact-dir" dir="auto">
                {dir()}
              </span>
              <span aria-hidden="true">·</span>
            </>
          )}
        </Show>
        <span>{turnDeliverablesT(`change.${props.file.change}`)}</span>
        <button
          type="button"
          class="gui-v2-turn-deliverable-compact-source"
          data-action="deliverable-source"
          aria-label={`${turnDeliverablesT("source")} ${props.file.path}`}
          data-v2-tooltip={props.file.path}
          onClick={props.onSource}
        >
          {turnDeliverablesT("source")}
        </button>
      </div>
    </article>
  )
}

/**
 * 每轮一张成果卡：0 项不渲染，1 项是紧凑横卡，多项网格初始 4 项、每次多 8 项。
 * HTML、文本与图片走右栏预览，其他格式保留系统打开；「来源」只发定位意图。
 */
export function TurnDeliverablesPanel(props: {
  files: readonly TurnDeliverable[]
  verification?: JSX.Element
  directory: string
  onOpenHtml?: (target: HtmlPreviewTarget) => void
  onViewFile?: (path: string) => void
  onSource: (file: TurnDeliverable) => void
}) {
  const [state, setState] = createStore({
    limit: INITIAL_LIMIT,
    feedback: undefined as { kind: "copied" | "failed"; path: string } | undefined,
  })
  const verification = children(() => props.verification)
  const visible = createMemo(() => props.files.slice(0, state.limit))
  const remaining = () => Math.max(0, props.files.length - state.limit)
  const single = () => props.files.length === 1
  const file = () => props.files[0]!

  function preview(target: TurnDeliverable) {
    const value = deliverablePreviewTarget(props.directory, target.path)
    if (value?.kind === "html" && props.onOpenHtml) return value
    if (value?.kind === "file" && props.onViewFile) return value
  }

  function action(target: TurnDeliverable) {
    return preview(target) ? turnDeliverablesT("view") : openLabel()
  }

  async function open(target: TurnDeliverable) {
    const value = preview(target)
    setState("feedback", undefined)
    if (value?.kind === "html") return props.onOpenHtml?.(value.target)
    if (value?.kind === "file") return props.onViewFile?.(value.path)
    const result = await openWithSystem(deliverableAbsolutePath(props.directory, target.path))
    setState("feedback", result === "opened" ? undefined : { kind: result, path: target.path })
  }

  return (
    <Show when={props.files.length > 0 || verification()}>
      <section
        class="gui-v2-turn-deliverables"
        data-component="turn-deliverables"
        data-single={single() ? "" : undefined}
        aria-label={turnDeliverablesT("title")}
      >
        <Show when={props.files.length > 0}>
          <Show
            when={!single()}
            fallback={
              <CompactDeliverable file={file()} action={action(file())} onOpen={() => void open(file())} onSource={() => props.onSource(file())} />
            }
          >
            <header class="gui-v2-turn-deliverables-header">
              <h3>
                {turnDeliverablesT("title")}
                <span class="gui-v2-turn-deliverables-count" data-slot="deliverable-count">
                  {props.files.length}
                </span>
              </h3>
              <p>{turnDeliverablesT("subtitle")}</p>
            </header>
            <div class="gui-v2-turn-deliverables-grid" data-slot="deliverable-grid">
              <For each={visible()}>
                {(entry) => (
                  <article class="gui-v2-turn-deliverable" data-kind={entry.kind}>
                    <button
                      type="button"
                      class="gui-v2-turn-deliverable-open"
                      data-action="open-deliverable"
                      aria-label={`${action(entry)} ${entry.path}`}
                      data-v2-tooltip={entry.path}
                      onClick={() => void open(entry)}
                    >
                      <span class="gui-v2-turn-deliverable-kind">{turnDeliverablesT(`kind.${entry.kind}`)}</span>
                      <strong>{filename(entry.path)}</strong>
                      <span class="gui-v2-turn-deliverable-path" dir="auto">
                        {entry.path}
                      </span>
                      <span class="gui-v2-turn-deliverable-action">{action(entry)}</span>
                    </button>
                    <footer class="gui-v2-turn-deliverable-footer">
                      <span>{turnDeliverablesT(`change.${entry.change}`)}</span>
                      <button
                        type="button"
                        data-action="deliverable-source"
                        aria-label={`${turnDeliverablesT("source")} ${entry.path}`}
                        onClick={() => props.onSource(entry)}
                      >
                        {turnDeliverablesT("source")}
                      </button>
                    </footer>
                  </article>
                )}
              </For>
            </div>
            <div class="gui-v2-turn-deliverables-footer">
              <span>{turnDeliverablesT("currentVersion")}</span>
              <div class="gui-v2-turn-deliverables-pagination">
                <Show when={state.limit > INITIAL_LIMIT}>
                  <button type="button" data-action="deliverable-less" onClick={() => setState("limit", INITIAL_LIMIT)}>
                    {turnDeliverablesT("less")}
                  </button>
                </Show>
                <Show when={remaining() > 0}>
                  <button
                    type="button"
                    data-action="deliverable-more"
                    onClick={() => setState("limit", state.limit + PAGE_STEP)}
                  >
                    {turnDeliverablesT("more", { count: Math.min(PAGE_STEP, remaining()) })}
                  </button>
                </Show>
              </div>
            </div>
          </Show>
        </Show>
        {verification()}
        <Show when={state.feedback}>
          {(feedback) => (
            <p
              class="gui-v2-turn-deliverables-feedback"
              role={feedback().kind === "failed" ? "alert" : "status"}
              data-kind={feedback().kind}
            >
              {feedback().kind === "failed" ? turnDeliverablesT("failed") : turnDeliverablesT("copied")}
              <span class="gui-v2-turn-deliverables-path" dir="auto">
                {feedback().path}
              </span>
            </p>
          )}
        </Show>
      </section>
    </Show>
  )
}
