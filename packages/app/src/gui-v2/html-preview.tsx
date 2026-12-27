// GUI V2 右栏 HTML 预览：本地单文件与项目相对路径共用同一套读取与沙盒边界。
// 正文只留在内存；关闭、切换目标或卸载都会撤销在途读取，迟到结果按序号丢弃。
import { isWindowsRoot } from "../context/file/path"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import {
  HTML_PREVIEW_LOCAL_LIMIT,
  HTML_PREVIEW_SANDBOX,
  htmlPreviewDocument,
  htmlPreviewTargetKey,
  htmlPreviewTargetName,
  isHtmlPreviewFile,
  normalizeHtmlPreviewPath,
  type HtmlPreviewTarget,
} from "./html-preview-path"
import { htmlPreviewT, type HtmlPreviewKey } from "./html-preview.strings"
import "./html-preview.css"

export type { HtmlPreviewTarget } from "./html-preview-path"
export {
  HTML_PREVIEW_SANDBOX,
  htmlPreviewDocument,
  isHtmlPreviewFile,
  normalizeHtmlPreviewPath,
  projectHtmlPreviewTarget,
  toolHtmlPreviewTarget,
} from "./html-preview-path"

export type HtmlPreviewPaneProps = {
  client: OpencodeClient
  directory: string
  workspace?: string
  target?: HtmlPreviewTarget
  pathForSelectedFile?: (file: File) => string
  onTargetChange?: (target: HtmlPreviewTarget | undefined) => void
  onClose?: () => void
}

type PreviewError = "invalidPath" | "noProject" | "type" | "size" | "read" | "binary" | "encoded"

type PreviewState =
  | { status: "idle" }
  | { status: "loading"; target: HtmlPreviewTarget; key: string; name: string }
  | {
      status: "ready"
      target: HtmlPreviewTarget
      key: string
      name: string
      document: string
      truncated: boolean
      empty: boolean
    }
  | { status: "error"; target?: HtmlPreviewTarget; name?: string; code: PreviewError }

type ReadResult =
  | { ok: true; document: string; truncated: boolean; empty: boolean }
  | { ok: false; code: PreviewError }

type Recent = { key: string; name: string; target: HtmlPreviewTarget; directory?: string }

// 最近引用只留在本窗口内存里：组件卸载后仍在，刷新/落盘都不会带走。
// 项目项按 client（server 连接）+ 精确 directory 分桶；本地文件只按 client 分桶。
const recentStores = new WeakMap<OpencodeClient, Recent[]>()

function readRecent(client: OpencodeClient, directory: string) {
  return (recentStores.get(client) ?? []).filter((item) => !item.directory || item.directory === directory).slice(0, 4)
}

function rememberRecent(client: OpencodeClient, directory: string, target: HtmlPreviewTarget) {
  const entry = { key: htmlPreviewTargetKey(target), name: htmlPreviewTargetName(target), target, directory: target.source === "project" ? directory : undefined }
  const others = (recentStores.get(client) ?? []).filter((item) => item.key !== entry.key || item.directory !== entry.directory)
  recentStores.set(client, [entry, ...others].slice(0, 12))
}

const ERROR_KEY: Record<PreviewError, HtmlPreviewKey> = {
  invalidPath: "pane.error.invalidPath",
  noProject: "pane.error.noProject",
  type: "pane.error.type",
  size: "pane.error.size",
  read: "pane.error.read",
  binary: "pane.error.binary",
  encoded: "pane.error.encoded",
}

export function HtmlPreviewPane(props: HtmlPreviewPaneProps) {
  const [state, setState] = createSignal<PreviewState>({ status: "idle" })
  const [recentTick, setRecentTick] = createSignal(0)
  const recent = createMemo(() => {
    recentTick()
    return readRecent(props.client, JSON.stringify([props.workspace, props.directory]))
  })
  let controller = new AbortController()
  let generation = 0
  let disposed = false
  let fileInput: HTMLInputElement | undefined

  const owns = (signal: AbortSignal, seq: number) =>
    !disposed && controller.signal === signal && seq === generation && !signal.aborted

  const activeTarget = () => {
    const current = state()
    return current.status === "idle" ? undefined : current.target
  }

  function remember(target: HtmlPreviewTarget) {
    rememberRecent(props.client, JSON.stringify([props.workspace, props.directory]), target)
    setRecentTick((value) => value + 1)
  }

  async function readTarget(target: HtmlPreviewTarget, signal: AbortSignal): Promise<ReadResult> {
    if (target.source === "project") {
      if (!props.directory.trim()) return { ok: false, code: "noProject" }
      const path = normalizeHtmlPreviewPath(props.directory, target.path)
      if (!path) return { ok: false, code: "invalidPath" }
      const result = await props.client.file.read(
        { directory: props.directory, workspace: props.workspace, path },
        { signal, throwOnError: true },
      )
      const content = result.data
      if (!content) return { ok: false, code: "read" }
      if (content.type === "binary") return { ok: false, code: "binary" }
      if (content.encoding === "base64") return { ok: false, code: "encoded" }
      const body = content.content ?? ""
      return {
        ok: true,
        document: htmlPreviewDocument(body),
        truncated: !!content.truncated,
        empty: body.length === 0,
      }
    }
    if (!isHtmlPreviewFile(target.file.name)) return { ok: false, code: "type" }
    if (target.file.size > HTML_PREVIEW_LOCAL_LIMIT) return { ok: false, code: "size" }
    const body = await target.file.text()
    return { ok: true, document: htmlPreviewDocument(body), truncated: false, empty: body.length === 0 }
  }

  // force 只给显式重载/重新选择用；相同目标默认直接复用，不产生第二次读取。
  function load(target: HtmlPreviewTarget, force = false) {
    const displayName = htmlPreviewTargetName(target)
    let resolved = target
    let failure: PreviewError | undefined
    if (target.source === "project") {
      if (!props.directory.trim()) failure = "noProject"
      else {
        const path = normalizeHtmlPreviewPath(props.directory, target.path)
        if (!path) failure = "invalidPath"
        else resolved = { source: "project", path }
      }
    } else if (!isHtmlPreviewFile(target.file.name)) {
      failure = "type"
    } else if (target.file.size > HTML_PREVIEW_LOCAL_LIMIT) {
      failure = "size"
    }

    const key = failure ? undefined : htmlPreviewTargetKey(resolved)
    const current = state()
    if (
      !force &&
      key &&
      (current.status === "loading" || current.status === "ready") &&
      current.key === key
    ) {
      return
    }

    controller.abort()
    controller = new AbortController()
    const signal = controller.signal
    const seq = ++generation

    if (failure) {
      setState({ status: "error", target, name: displayName, code: failure })
      return
    }

    setState({ status: "loading", target: resolved, key: key!, name: displayName })
    void readTarget(resolved, signal).then(
      (result) => {
        if (!owns(signal, seq)) return
        if (!result.ok) {
          setState({ status: "error", target: resolved, name: displayName, code: result.code })
          return
        }
        setState({ status: "ready", target: resolved, key: key!, name: displayName, ...result })
        remember(resolved)
        props.onTargetChange?.(resolved)
      },
      () => {
        if (!owns(signal, seq)) return
        setState({ status: "error", target: resolved, name: displayName, code: "read" })
      },
    )
  }

  function close() {
    controller.abort()
    controller = new AbortController()
    generation++
    setState({ status: "idle" })
    props.onTargetChange?.(undefined)
    props.onClose?.()
  }

  function reload() {
    const current = state()
    if (current.status === "ready") load(current.target, true)
    else if (current.status === "error" && current.code === "read" && current.target) load(current.target, true)
  }

  function chooseLocal() {
    fileInput?.click()
  }

  function onLocalChange(event: Event & { currentTarget: HTMLInputElement }) {
    const input = event.currentTarget
    const file = input.files?.[0]
    input.value = ""
    if (!file || disposed) return
    load({ source: "local", file }, true)
  }

  createEffect(
    on(
      () => props.target,
      (target) => {
        if (target) load(target)
      },
    ),
  )

  createEffect(
    on(
      () => JSON.stringify([props.workspace, props.directory]),
      () => {
        // 项目一换，旧项目的相对路径全部作废；本地文件不受目录影响。
        // 最近项本身按 client + 精确 directory 分桶保留，回到同目录仍可重开。
        if (activeTarget()?.source === "project") {
          controller.abort()
          controller = new AbortController()
          generation++
          setState({ status: "idle" })
        }
        if (props.target) load(props.target)
      },
      { defer: true },
    ),
  )

  onCleanup(() => {
    disposed = true
    controller.abort()
  })

  const readyState = () => {
    const current = state()
    return current.status === "ready" ? current : undefined
  }

  const failedState = () => {
    const current = state()
    return current.status === "error" ? current : undefined
  }

  const notice = () => {
    const current = readyState()
    if (!current) return
    if (current.truncated) return htmlPreviewT("pane.notice.truncated")
    if (current.empty) return htmlPreviewT("pane.notice.empty")
    return
  }

  const address = createMemo(() => {
    const target = activeTarget()
    if (!target) return ""
    if (target.source === "local")
      return props.pathForSelectedFile?.(target.file) || target.file.webkitRelativePath || target.file.name
    const relative = normalizeHtmlPreviewPath(props.directory, target.path)
    if (!relative) return target.path
    if (isWindowsRoot(props.directory) && props.directory.includes("\\")) {
      return props.directory.replace(/[\\/]+$/, "") + "\\" + relative.replaceAll("/", "\\")
    }
    return props.directory.replace(/\/+$/, "") + "/" + relative
  })
  const tabTitle = () => {
    const target = activeTarget()
    return target ? htmlPreviewTargetName(target) : htmlPreviewT("pane.newTab")
  }

  return (
    <section data-component="html-preview-pane" aria-label={htmlPreviewT("pane.title")}>
      <header class="gui-v2-htmlpreview-head">
        <div class="gui-v2-htmlpreview-tab">
          <Icon name="window-cursor" size="small" />
          <h2 data-v2-tooltip={tabTitle()}>{tabTitle()}</h2>
          <button type="button" class="gui-v2-htmlpreview-close" data-action="html-preview-close" onClick={close}
            aria-label={htmlPreviewT("pane.close")} data-v2-tooltip={htmlPreviewT("pane.close")}>
            <Icon name="close-small" size="small" />
          </button>
        </div>
      </header>
      <div class="gui-v2-htmlpreview-bar">
        <button type="button" class="gui-v2-htmlpreview-reload" data-action="html-preview-reload"
          aria-label={htmlPreviewT("pane.reload")} data-v2-tooltip={htmlPreviewT("pane.reload")}
          disabled={state().status !== "ready"} onClick={reload}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <path d="M20 5v5h-5M20 10a8 8 0 1 0-.7 6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <label class="gui-v2-htmlpreview-address">
          <Icon name="link" size="small" />
          <input type="text" readOnly aria-label={htmlPreviewT("pane.address")}
            placeholder={htmlPreviewT("pane.address")} value={address()} data-v2-tooltip={address()} />
        </label>
        <button type="button" class="gui-v2-htmlpreview-open" data-action="html-preview-open-local" onClick={chooseLocal}>
          <Icon name="folder" size="small" />
          <span>{htmlPreviewT("pane.openLocal")}</span>
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".html,.htm,text/html"
          hidden
          data-slot="html-preview-file-input"
          aria-label={htmlPreviewT("pane.openLocal")}
          onChange={onLocalChange}
        />
      </div>
      <Show when={recent().length > 0}>
        <nav class="gui-v2-htmlpreview-recent" data-slot="html-preview-recent" aria-label={htmlPreviewT("pane.recent")}>
          <span class="gui-v2-htmlpreview-recent-title">{htmlPreviewT("pane.recent")}</span>
          <ul class="gui-v2-htmlpreview-recent-list">
            <For each={recent()}>
              {(item) => (
                <li>
                  <button
                    type="button"
                    class="gui-v2-htmlpreview-recent-item"
                    data-action="html-preview-recent"
                    data-key={item.key}
                    data-source={item.target.source}
                    data-path={item.target.source === "project" ? item.target.path : undefined}
                    data-name={item.name}
                    data-v2-tooltip={item.name}
                    onClick={() => load(item.target)}
                  >
                    {item.name}
                  </button>
                </li>
              )}
            </For>
          </ul>
        </nav>
      </Show>
      <div class="gui-v2-htmlpreview-body">
        <Show when={state().status === "idle"}>
          <div class="gui-v2-htmlpreview-empty" data-slot="html-preview-empty">
            <Icon name="window-cursor" />
            <p>{htmlPreviewT(props.directory.trim() ? "pane.empty.project" : "pane.empty.localOnly")}</p>
          </div>
        </Show>
        <Show when={state().status === "loading"}>
          <p class="gui-v2-htmlpreview-state" data-slot="html-preview-loading" role="status">
            {htmlPreviewT("pane.loading")}
          </p>
        </Show>
        <Show when={failedState()} keyed>
          {(current) => (
            <div
              class="gui-v2-htmlpreview-state gui-v2-htmlpreview-error"
              data-slot="html-preview-error"
              data-code={current.code}
              data-path={current.target?.source === "project" ? current.target.path : undefined}
              role="alert"
            >
              <p>{current.name ? `${current.name}: ${htmlPreviewT(ERROR_KEY[current.code])}` : htmlPreviewT(ERROR_KEY[current.code])}</p>
              <div class="gui-v2-htmlpreview-error-actions">
                <Show when={current.code === "read" && current.target}>
                  <button type="button" class="gui-v2-button" data-action="html-preview-retry" onClick={reload}>
                    {htmlPreviewT("pane.retry")}
                  </button>
                </Show>
              </div>
            </div>
          )}
        </Show>
        <Show when={readyState()} keyed>
          {(current) => (
            <>
              <Show when={notice()}>
                {(message) => (
                  <p class="gui-v2-htmlpreview-notice" data-slot="html-preview-notice" role="status">
                    {message()}
                  </p>
                )}
              </Show>
              <iframe
                class="gui-v2-htmlpreview-frame"
                data-slot="html-preview-frame"
                title={current.name}
                sandbox={HTML_PREVIEW_SANDBOX}
                referrerpolicy="no-referrer"
                srcdoc={current.document}
              />
            </>
          )}
        </Show>
      </div>
      <p class="gui-v2-htmlpreview-isolation" data-slot="html-preview-isolation">
        {htmlPreviewT("pane.isolation")}
      </p>
    </section>
  )
}
