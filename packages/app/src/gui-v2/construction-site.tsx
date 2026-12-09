import type { Event, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { batch, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { deliverablePreviewTarget, previewImage } from "./deliverable-preview-target"
import { ReviewCode } from "./review-code"
import type { SessionEventSource } from "./session-feed"
import { guiV2Locale } from "./strings"
import { workspaceRelativePath } from "./turn-deliverables"
import { WorkspaceFilePreview } from "./workspace-file-view"
import "./construction-site.css"

const copy = {
  zh: {
    title: "施工现场", following: "跟随中", paused: "已暂停", pause: "暂停跟随", resume: "恢复跟随",
    waiting: "等下一次写入", hint: "当前会话完成编辑后，改动会出现在这里。关闭右栏即停止跟随。",
    files: "本次改动的文件", source: "当前源码", diff: "本次差异", noDiff: "这次写入没有可预览的差异。",
  },
  en: {
    title: "Construction site", following: "Following", paused: "Paused", pause: "Pause following", resume: "Resume following",
    waiting: "Waiting for the next write", hint: "Completed edits in this session appear here. Closing this pane stops following.",
    files: "Files in this edit", source: "Current source", diff: "This change", noDiff: "No previewable diff for this write.",
  },
  ja: {
    title: "作業現場", following: "追従中", paused: "一時停止中", pause: "追従を一時停止", resume: "追従を再開",
    waiting: "次の書き込みを待機中", hint: "このセッションの編集結果を表示します。パネルを閉じると追従を終了します。",
    files: "今回変更したファイル", source: "現在のソース", diff: "今回の差分", noDiff: "表示可能な差分はありません。",
  },
}[guiV2Locale]
export const constructionLabel = copy.title

type Target = { directory: string; sessionID: string }
type Change = { path: string; patch?: string; deleted: boolean; line?: number; lineText?: string }

function firstAddition(patch: string) {
  let line = 0
  for (const text of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    if (header) line = Number(header[1])
    else if (line && text.startsWith("+")) return { line, lineText: text.slice(1).replace(/\r$/, "") }
    else if (line && text.startsWith(" ")) line++
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined
}

export function constructionEdit(event: Event, target: Target) {
  if (event.type !== "message.part.updated") return
  const { part } = event.properties
  if (part.sessionID !== target.sessionID || part.type !== "tool" || part.state.status !== "completed") return
  if (!["edit", "write", "apply_patch"].includes(part.tool)) return
  const { metadata } = part.state
  // Use the resolved result, not the requested path or a running tool's tentative patch.
  const edit = record(metadata.filediff)
  const raw = part.tool === "apply_patch"
    ? Array.isArray(metadata.files) ? metadata.files.slice(0, 12).map(record) : []
    : [{ filePath: edit?.file ?? metadata.filepath, patch: edit?.patch ?? metadata.diff }]
  const changes: Change[] = []
  for (const file of raw) {
    const path = workspaceRelativePath(file?.movePath ?? file?.filePath, target.directory)
    if (!path || path.includes("\\") || /[:\x00-\x1f]/.test(path) || previewImage.test(path)) continue
    if (!deliverablePreviewTarget(target.directory, path)) continue
    const patch = typeof file?.patch === "string" && file.patch.length <= 32_768 && /^@@ -\d+/m.test(file.patch)
      ? file.patch
      : undefined
    const deleted = file?.type === "delete"
    changes.push({ path, patch, deleted, ...(patch ? firstAddition(patch) : undefined) })
  }
  if (changes.length) return { id: part.id, tool: part.tool, changes }
}

export function ConstructionSite(props: {
  source: SessionEventSource
  client: OpencodeClient
  target: Target
  close: () => void
  closeLabel: string
}) {
  const [edit, setEdit] = createSignal<ReturnType<typeof constructionEdit>>()
  const [paused, setPaused] = createSignal(false)
  const [selected, setSelected] = createSignal(0)
  const [sourceView, setSourceView] = createSignal(false)
  let pending: ReturnType<typeof constructionEdit>
  let timer: ReturnType<typeof setTimeout> | undefined
  const seen = new Set<string>()
  const change = createMemo(() => edit()?.changes[selected()])
  function queue() {
    if (paused() || timer !== undefined || !pending) return
    timer = setTimeout(() => {
      timer = undefined
      if (!pending || paused()) return
      const next = pending
      pending = undefined
      batch(() => {
        setSelected(0)
        setSourceView(false)
        setEdit(next)
      })
    }, 220)
  }
  function pause() {
    setPaused(true)
    clearTimeout(timer)
    timer = undefined
  }
  function toggle() {
    if (!paused()) return pause()
    setPaused(false)
    queue()
  }
  // Uses the workbench's shared SSE; the listener only exists while this panel is mounted.
  onCleanup(props.source.listen(props.target.directory, (event) => {
    const next = constructionEdit(event, props.target)
    if (!next || seen.has(next.id)) return
    seen.add(next.id)
    if (seen.size > 64) seen.delete(seen.values().next().value!)
    pending = next
    queue()
  }, () => {}))
  onCleanup(() => clearTimeout(timer))

  return (
    <>
      <header class="gui-v2-side-title gui-v2-webqa-header gui-v2-construction-header">
        <h2>{copy.title}</h2>
        <span data-live={!paused() || undefined}>{paused() ? copy.paused : copy.following}</span>
        <button type="button" class="gui-v2-button" data-action="toggle-construction-follow" onClick={toggle}>
          {paused() ? copy.resume : copy.pause}
        </button>
        <button type="button" class="gui-v2-button" data-action="close-side-pane" aria-label={props.closeLabel} onClick={props.close}>×</button>
      </header>
      <Show when={change()} keyed fallback={<div class="gui-v2-construction-empty"><b>{copy.waiting}</b><p>{copy.hint}</p></div>}>
        {(file) => (
          <>
            <div class="gui-v2-construction-files" role="group" aria-label={copy.files}>
              <For each={edit()?.changes}>
                {(entry, index) => (
                  <button type="button" class="gui-v2-button" aria-pressed={index() === selected()} onClick={() => {
                    pause()
                    setSourceView(false)
                    setSelected(index())
                  }}><code>{entry.path}</code></button>
                )}
              </For>
            </div>
            <div class="gui-v2-construction-view">
              <code>{edit()?.tool}</code>
              <Show when={file.patch}>
                <button type="button" class="gui-v2-button" aria-pressed={!sourceView()} onClick={() => setSourceView(false)}>{copy.diff}</button>
              </Show>
              <Show when={!file.deleted}>
                <button type="button" class="gui-v2-button" aria-pressed={sourceView()} onClick={() => {
                  pause()
                  setSourceView(true)
                }}>{copy.source}</button>
              </Show>
              <Show when={file.line}><span>L{file.line}</span></Show>
            </div>
            <div class="gui-v2-construction-content" onWheel={pause} onPointerDown={pause}>
              <Show when={!file.deleted && sourceView()} fallback={
                <Show when={file.patch} fallback={<p class="gui-v2-project-state">{copy.noDiff}</p>}>
                  {(patch) => (
                    <div class="gui-v2-project-file gui-v2-side-file">
                      <ReviewCode position={{ top: 0, page: 0 }} path={file.path} content={patch()} source="session" />
                    </div>
                  )}
                </Show>
              }>
                <WorkspaceFilePreview client={props.client} directory={props.target.directory} path={file.path}
                  line={file.line} expectedLine={file.lineText} forceSource />
              </Show>
            </div>
          </>
        )}
      </Show>
    </>
  )
}
