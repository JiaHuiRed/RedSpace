import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { IntegerField } from "./integer-field"
import { guiV2Locale } from "./strings"
import { WorkspaceInspector } from "./workspace-inspector"
import { VisualDeliveries } from "./visual-deliveries"
import { children, createSignal, useContext, type JSX } from "solid-js"
import { createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { HtmlPreviewTarget } from "./html-preview-path"
import { deliverablePreviewTarget } from "./deliverable-preview-target"
import { isWindowsRoot } from "@/context/file/path"
import { turnDeliverablesT } from "./turn-deliverables.strings"
import { officeDocument, type TurnFile } from "./turn-deliverables"
import "./turn-deliverables.css"

const zh = guiV2Locale === "zh"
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
async function openWithSystem(path: string, local = true): Promise<OpenResult> {
  const api = (window as { api?: { openPath?: (path: string) => Promise<void> } }).api
  if (local && api?.openPath) {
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

function TurnPatch(props: { file: TurnFile }) {
  let dialog!: HTMLDialogElement
  const [open, setOpen] = createSignal(false)
  const title = zh ? "看这轮差异" : "View turn changes"
  return <Show when={props.file.patches}>
    {(patches) => <>
      <button type="button" class="gui-v2-turn-deliverable-compact-source" data-action="turn-patch"
        aria-haspopup="dialog" onClick={() => { setOpen(true); dialog.showModal() }}>{title}</button>
      <dialog ref={dialog} class="gui-v2-turn-patch" aria-label={title + " · " + props.file.path}
        onClose={() => setOpen(false)}>
        <header>
          <strong>{props.file.path}</strong>
          <button type="button" class="gui-v2-button" onClick={() => dialog.close()}>{zh ? "关闭" : "Close"}</button>
        </header>
        <small>{zh ? "本轮工具记录的补丁，按执行顺序显示" : "Patches recorded in this turn, in execution order"}</small>
        <Show when={open()}><For each={patches()}>{(patch) => <pre dir="ltr">{patch}</pre>}</For></Show>
      </dialog>
    </>}
  </Show>
}

function CompactDeliverable(props: { file: TurnFile; action: string; onOpen: () => void; onSource: () => void }) {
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
        <TurnPatch file={props.file} />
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
  files: readonly TurnFile[]
  client?: OpencodeClient
  local?: boolean
  onQuote?: (text: string) => boolean
  previews?: JSX.Element
  verification?: JSX.Element
  directory: string
  onOpenHtml?: (target: HtmlPreviewTarget) => void
  onViewFile?: (path: string) => void
  onSource: (file: TurnFile) => void
}) {
  const [state, setState] = createStore({
    limit: INITIAL_LIMIT,
    feedback: undefined as { kind: "copied" | "failed"; path: string } | undefined,
  })
  const previews = children(() => props.previews)
  const verification = children(() => props.verification)
  const inspector = useContext(WorkspaceInspector)
  const featured = createMemo(() => props.files.filter((file) => file.delivery || file.change === "linked" || officeDocument.test(file.path))
    .sort((a, b) => Number(!!a.delivery?.attachment) - Number(!!b.delivery?.attachment)))
  const records = createMemo(() => props.files.filter((file) => !featured().includes(file)))
  const external = (entry: TurnFile) => entry.change === "linked" ? entry.external : entry.delivery?.external
  const absolute = (entry: TurnFile) =>
    external(entry) ? entry.path : deliverableAbsolutePath(props.directory, entry.path)

  function card(entry: TurnFile) {
    const receipt = entry.delivery
    const pages = receipt?.pages ?? []
    const sampled = pages.some((item, position) => item.number !== position + 1)
    const deck = receipt?.presentation
    const [index, setIndex] = createSignal(Math.max(0, pages.findIndex((item) => item.number === receipt?.page)))
    const minutes = deck?.chinese && deck.noteChars >= 200 ? Math.round(deck.noteChars / 250) : 0
    const selected = () => pages[index()]
    const page = () => selected()?.number ?? receipt?.page
    const label = () => page() ? (zh ? `第 ${page()} 页` : `Page ${page()}`) : receipt?.sheet ?? ""
    const copy = receipt?.version && receipt.version === receipt.sourceVersion
    const change = () => copy ? (zh ? "原样副本" : "Exact copy")
      : [receipt?.page || receipt?.sheet ? label() : undefined, receipt?.changed?.join(", ")].filter(Boolean).join(" · ")
    const file = absolute(entry)
    async function locate() {
      try {
        await inspector?.revealPath?.(file)
      } catch {
        setState("feedback", { path: file, kind: "failed" })
      }
    }
    return (
      <article class="gui-v2-turn-deliverable gui-v2-office-output" data-kind={entry.kind}
        tabIndex={pages.length > 1 ? 0 : undefined}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            pages.length < 2 || (event.target as Element).closest("input, textarea, select, [contenteditable], dialog")) return
          const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0
          if (!step) return
          event.preventDefault()
          event.stopPropagation()
          setIndex((n) => Math.min(pages.length - 1, Math.max(0, n + step)))
        }}>
        <button type="button" class="gui-v2-turn-deliverable-open" data-action="open-deliverable"
          aria-label={`${action(entry)} ${file}`} data-v2-tooltip={file} onClick={() => void open(entry)}>
          <span class="gui-v2-turn-deliverable-kind">
            {entry.delivery?.attachment ? (zh ? "附件 · " : "Attachment · ") : ""}
            {entry.path.split(".").at(-1)?.toUpperCase()}
            {entry.change === "linked" && " · " + turnDeliverablesT("change.linked")}
            {entry.delivery && " · " + Math.ceil(entry.delivery.bytes / 1024).toLocaleString() + " KB"}
          </span>
          <strong>{filename(entry.path)}</strong>
          <Show when={deck}>
            {(info) => <span class="gui-v2-turn-deliverable-path" data-v2-tooltip={minutes
              ? (zh ? "按每分钟 250 字估算" : "Estimated at 250 characters per minute") : undefined}>
              {info().slides}{zh ? " 页" : " slides"}
              {info().noteChars > 0 && (zh ? " · 备注 " + info().noteChars.toLocaleString() + " 字" :
                " · " + info().noteChars.toLocaleString() + " note characters")}
              {minutes > 0 && (zh ? " · 约 " + minutes + " 分钟" : " · ~" + minutes + " min")}
            </span>}
          </Show>
          <span class="gui-v2-turn-deliverable-path" dir="auto">{directoryOf(file.replaceAll("\\", "/"))}</span>
          <span class="gui-v2-turn-deliverable-action">{action(entry)}</span>
        </button>
        <Show when={receipt?.version}>
          <details class="gui-v2-output-version">
            <summary>{zh ? "交付版本" : "Delivered version"} {receipt!.version!.slice(0, 10)}{change() && " · " + change()}</summary>
            <div>{new Date(receipt!.modified).toLocaleString()}</div>
            <Show when={receipt?.source}>
              <div>{zh ? "来自 " : "From "}{receipt!.source} · {receipt!.sourceVersion?.slice(0, 10)}</div>
            </Show>
            <div>{zh ? "打开时显示磁盘上的当前文件。" : "Opening shows the current file on disk."}</div>
          </details>
        </Show>
        <Show when={props.client && props.onViewFile && selected()} keyed>
          {(page) => <VisualDeliveries client={props.client!} directory={props.directory} turn={entry.partID}
            images={[{ path: page.path, label: label() }]} open={props.onViewFile!} />}
        </Show>
        <Show when={featured().length === 1}>{previews()}</Show>
        <Show when={pages.length > 1}>
          <div class="gui-v2-turn-deliverable-footer gui-v2-preview-nav">
            <button type="button" aria-label={zh ? "上一页" : "Previous"} disabled={index() === 0}
              onClick={() => setIndex(index() - 1)}>
              <Icon name="chevron-left" size="small" /><span>{zh ? "上一页" : "Previous"}</span>
            </button>
            <div class="gui-v2-preview-position">
              <span aria-live="polite" data-slot="office-preview-position">
                {zh ? "预览 " : "Preview "}{index() + 1} / {pages.length} · {label()}
              </span>
              <Show when={pages.length > 4} fallback={<strong>{index() + 1}</strong>}>
                <IntegerField label={zh ? "跳到预览序号" : "Go to preview number"}
                  min={1} max={pages.length} value={index() + 1} onValue={(n) => setIndex(n - 1)} />
              </Show>
              <span>/ {pages.length}</span>
              <Show when={sampled}><span class="gui-v2-preview-source">{label()}</span></Show>
            </div>
            <button type="button" aria-label={zh ? "下一页" : "Next"} disabled={index() >= pages.length - 1}
              onClick={() => setIndex(index() + 1)}>
              <span>{zh ? "下一页" : "Next"}</span><Icon name="chevron-right" size="small" />
            </button>
          </div>
        </Show>
        <footer class="gui-v2-turn-deliverable-footer">
          <Show when={props.local && inspector?.revealPath}>
            <button type="button" onClick={() => void locate()}>{zh ? "所在位置" : "Show in folder"}</button>
          </Show>
          <Show when={props.onQuote}>
            <button type="button" onClick={() => props.onQuote?.([file, label(), receipt?.version && "SHA-256 " + receipt.version].filter(Boolean).join(" · "))}>
              {page() ? (zh ? "引用此页" : "Quote page") : (zh ? "引用文件" : "Quote file")}
            </button>
          </Show>
          <TurnPatch file={entry} />
          <button type="button" data-action="deliverable-source" onClick={() => props.onSource(entry)}>{turnDeliverablesT("source")}</button>
        </footer>
      </article>
    )
  }

  const visible = createMemo(() => props.files.slice(0, state.limit))
  const remaining = () => Math.max(0, props.files.length - state.limit)
  const single = () => props.files.length === 1
  const file = () => props.files[0]!

  function preview(target: TurnFile) {
    const value = deliverablePreviewTarget(props.directory, target.path)
    if (value?.kind === "html" && props.onOpenHtml) return value
    if (value?.kind === "file" && props.onViewFile) return value
  }

  function action(target: TurnFile) {
    if (preview(target)) return turnDeliverablesT("view")
    return props.local === false ? turnDeliverablesT("copyPath") : openLabel()
  }

  async function open(target: TurnFile) {
    const value = preview(target)
    setState("feedback", undefined)
    if (value?.kind === "html") return props.onOpenHtml?.(value.target)
    if (value?.kind === "file") return props.onViewFile?.(value.path)
    const result = await openWithSystem(absolute(target), props.local ?? !external(target))
    setState("feedback", result === "opened" ? undefined : { kind: result, path: target.path })
  }

  return (
    <Show when={props.files.length > 0 || verification()} fallback={previews()}>
      <section
        class="gui-v2-turn-deliverables"
        data-component="turn-deliverables"
        data-single={single() ? "" : undefined}
        aria-label={turnDeliverablesT("title")}
      >
        <Show when={featured().length !== 1}>{previews()}</Show>
        <Show when={featured().length}>
          <For each={featured()}>{card}</For>
          <Show when={records().length}>
            <details>
              <summary>{zh ? "制作记录" : "Production files"} · {records().length}</summary>
              <For each={records()}>
                {(entry) => <CompactDeliverable file={entry} action={action(entry)} onOpen={() => void open(entry)} onSource={() => props.onSource(entry)} />}
              </For>
            </details>
          </Show>
        </Show>
        <Show when={!featured().length && props.files.length > 0}>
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
                      <TurnPatch file={entry} />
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
