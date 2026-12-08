// V2 服务端目录选择器：宿主挂载即打开，只通过已认证的 V2 SDK 浏览服务端目录。
// 浏览器本机不提供目录选择，所选目录必须是服务端能解析的绝对路径；`/` 等文件系统
// 根只用于向上浏览，不能当成项目目录提交。
//
// 服务端 file.list 以实例目录为根（相对 path 不能越界），所以列目录时把目标目录本身
// 作为实例目录、path 用 "."，不在客户端拼出越界路径去绕服务端。
// 注意 file.list 会把不存在目录的读取错误吞成 []（readDirectoryEntries 的
// orElseSucceed）：粘贴的路径必须先列父目录，确认目标以目录项出现，才允许继续选择。
import type { FileNode, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import { guiV2Locale } from "./strings"
import "./server-directory-picker.css"

const copy = {
  en: {
    title: "Open a folder on the server",
    label: "Server folder path",
    placeholder: "/home/user or C:\\Users\\me",
    view: "View",
    up: "Up",
    home: "Server home",
    select: "Open this folder",
    cancel: "Cancel",
    loading: "Loading…",
    empty: "No subfolders here.",
    subfolders: "Subfolders",
    failed: "Couldn't load this folder. Check the path and try again.",
    retry: "Retry",
    invalid: "Enter an absolute path, such as /home/user/project or C:\\projects\\app.",
    root: "The filesystem root is for browsing. Open a folder inside it.",
  },
  zh: {
    title: "打开服务端文件夹",
    label: "服务端文件夹路径",
    placeholder: "/home/user 或 C:\\Users\\me",
    view: "查看",
    up: "上一级",
    home: "服务器主目录",
    select: "打开此文件夹",
    cancel: "取消",
    loading: "加载中…",
    empty: "这里没有子文件夹。",
    subfolders: "子文件夹",
    failed: "无法加载这个文件夹，请检查路径后重试。",
    retry: "重试",
    invalid: "请输入绝对路径，例如 /home/user/project 或 C:\\projects\\app。",
    root: "文件系统根目录只用于浏览，请打开其中的文件夹。",
  },
  ja: {
    title: "サーバー上のフォルダーを開く",
    label: "サーバーのフォルダーパス",
    placeholder: "/home/user または C:\\Users\\me",
    view: "表示",
    up: "1つ上へ",
    home: "サーバーのホーム",
    select: "このフォルダーを開く",
    cancel: "キャンセル",
    loading: "読み込み中…",
    empty: "サブフォルダーはありません。",
    subfolders: "サブフォルダー",
    failed: "このフォルダーを読み込めませんでした。パスを確認してから再試行してください。",
    retry: "再試行",
    invalid: "絶対パスを入力してください（例: /home/user/project または C:\\projects\\app）。",
    root: "ファイルシステムのルートは閲覧専用です。その中のフォルダーを開いてください。",
  },
}[guiV2Locale]

const isDriveRoot = (value: string) => /^[A-Za-z]:[\\/]$/.test(value)
const isUncShareRoot = (value: string) => /^\\\\[^\\/]+[\\/][^\\/]+$/.test(value)
const isDrivePrefix = (value: string) => /^[A-Za-z]:$/.test(value)

function trimTrailingSeparators(value: string) {
  let end = value.length
  while (end > 1) {
    const head = value.slice(0, end)
    if (isDriveRoot(head)) break
    if (value[end - 1] !== "/" && value[end - 1] !== "\\") break
    end--
  }
  return value.slice(0, end)
}

function lastSegment(value: string) {
  const trimmed = trimTrailingSeparators(value)
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  return trimmed.slice(index + 1)
}

function windowsStyle(value: string) {
  return /^[A-Za-z]:/.test(value) || value.startsWith("\\\\")
}

function sameName(name: string, target: string, windows: boolean) {
  return windows ? name.toLowerCase() === target.toLowerCase() : name === target
}

/** 服务端可解析的绝对路径：POSIX `/`、Windows 盘符 `C:\` / `C:/`、UNC `\\server\share`。 */
export function isAbsoluteServerPath(value: string) {
  const input = value.trim()
  if (!input) return false
  if (input.startsWith("/") || input.startsWith("\\\\")) return true
  return /^[A-Za-z]:[\\/]/.test(input)
}

/** 文件系统根（POSIX `/`、盘符根、UNC 共享根）只用于浏览，不作为项目目录。 */
export function isServerRoot(value: string) {
  const directory = trimTrailingSeparators(value.trim())
  return directory === "/" || isDriveRoot(directory) || isUncShareRoot(directory)
}

function separatorFor(directory: string) {
  if (/^[A-Za-z]:/.test(directory) || directory.startsWith("\\\\")) {
    return directory.includes("\\") ? "\\" : "/"
  }
  return "/"
}

/** 把子目录名接到当前目录；分隔符跟当前目录的写法走（POSIX /、Windows \ 或 /、UNC \）。 */
export function childDirectory(directory: string, name: string) {
  const base = trimTrailingSeparators(directory.trim())
  if (base === "/" || isDriveRoot(base)) return base + name
  return base + separatorFor(base) + name
}

/** 上一级目录；到达文件系统根或无法解析时返回 undefined。 */
export function parentDirectory(directory: string) {
  const value = trimTrailingSeparators(directory.trim())
  if (!value || value === "/" || isDriveRoot(value) || isUncShareRoot(value)) return undefined
  const index = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"))
  if (index < 0) return undefined
  if (index === 0) return "/"
  const parent = value.slice(0, index)
  // `C:\Users` 的上一级是盘符根 `C:\`，不能落成 drive-relative 的 `C:`。
  if (isDrivePrefix(parent)) return parent + value[index]
  return parent
}

function statusOf(error: unknown) {
  // SDK 把 HTTP 状态放在 cause 里，空响应体也一样（见包内 responseStatus 约定）。
  const cause = error instanceof Error ? error.cause : undefined
  return typeof cause === "object" && cause !== null && "status" in cause ? cause.status : undefined
}

type BrowseState =
  | { kind: "loading"; directory?: string }
  | { kind: "ready"; directory: string; entries: FileNode[] }
  | { kind: "error"; directory?: string }

export function ServerDirectoryPicker(props: {
  client: OpencodeClient
  onSelect: (directory: string) => void
  onCancel: () => void
  onUnauthorized: () => void
}) {
  const titleID = createUniqueId()
  const pathID = createUniqueId()
  const [state, setState] = createSignal<BrowseState>({ kind: "loading" })
  const [draft, setDraft] = createSignal("")
  const [home, setHome] = createSignal<string>()
  const [invalid, setInvalid] = createSignal(false)

  let dialog!: HTMLDialogElement
  // 请求归属只看当前 AbortSignal：新导航中止上一请求，迟到的响应因信号已断而丢弃。
  let controller: AbortController | undefined

  const directory = () => state().directory
  const readyDirectory = () => {
    const current = state()
    return current.kind === "ready" ? current.directory : undefined
  }
  const entries = () => {
    const current = state()
    return current.kind === "ready" ? current.entries : []
  }
  const upTarget = () => {
    const current = readyDirectory()
    return current ? parentDirectory(current) : undefined
  }
  const rooted = () => {
    const current = readyDirectory()
    return !!current && isServerRoot(current)
  }

  function begin() {
    controller?.abort()
    controller = new AbortController()
    return controller.signal
  }

  const owns = (signal: AbortSignal) => controller?.signal === signal && !signal.aborted

  function fail(signal: AbortSignal, target: string | undefined, error?: unknown) {
    if (!owns(signal)) return
    if (statusOf(error) === 401) return props.onUnauthorized()
    setState({ kind: "error", directory: target })
  }

  function list(signal: AbortSignal, target: string) {
    void props.client.file.list({ directory: target, path: "." }, { signal, throwOnError: true }).then(
      (result) => {
        if (!owns(signal)) return
        setState({
          kind: "ready",
          directory: target,
          entries: (result.data ?? []).filter((node) => node.type === "directory"),
        })
        setDraft(target)
      },
      (error) => fail(signal, target, error),
    )
  }

  // 列表里的子目录、上一级和服务端主目录都来自服务端，直接列目录（一次请求）。
  function open(target: string) {
    const signal = begin()
    setState({ kind: "loading", directory: target })
    setDraft(target)
    list(signal, target)
  }

  // 粘贴的路径先让服务端解析，再列父目录确认目标是目录项；根只浏览，不做父级校验。
  function openTyped(raw: string) {
    const signal = begin()
    setState({ kind: "loading", directory: raw })
    setDraft(raw)
    void props.client.path.get({ directory: raw }, { signal, throwOnError: true }).then(
      (result) => {
        if (!owns(signal)) return
        const resolved = result.data?.directory || raw
        if (result.data?.home) setHome((current) => current ?? result.data?.home)
        const parent = parentDirectory(resolved)
        if (!parent) return list(signal, resolved)
        void props.client.file.list({ directory: parent, path: "." }, { signal, throwOnError: true }).then(
          (parentEntries) => {
            if (!owns(signal)) return
            const name = lastSegment(resolved)
            const found = (parentEntries.data ?? []).some(
              (node) => node.type === "directory" && sameName(node.name, name, windowsStyle(resolved)),
            )
            if (!found) return fail(signal, resolved)
            list(signal, resolved)
          },
          (error) => fail(signal, resolved, error),
        )
      },
      (error) => fail(signal, raw, error),
    )
  }

  function start() {
    const signal = begin()
    setState({ kind: "loading" })
    void props.client.path.get(undefined, { signal, throwOnError: true }).then(
      (result) => {
        if (!owns(signal)) return
        const homePath = result.data?.home
        if (!homePath) return fail(signal, undefined)
        setHome(homePath)
        setDraft(homePath)
        list(signal, homePath)
      },
      (error) => fail(signal, undefined, error),
    )
  }

  function retry() {
    const current = state()
    if (current.kind !== "error") return
    if (!current.directory) return start()
    // 走与粘贴相同的校验：缺失目录的 file.list 会返回 []，不能直接放行。
    openTyped(current.directory)
  }

  function submit() {
    const target = draft().trim()
    if (!isAbsoluteServerPath(target)) return setInvalid(true)
    setInvalid(false)
    openTyped(target)
  }

  function enter(node: FileNode) {
    const current = readyDirectory()
    if (!current) return
    // file.list 的 absolute 是服务端原生路径；缺省时按当前目录的写法拼接。
    open(node.absolute || childDirectory(current, node.name))
  }

  function choose() {
    const current = readyDirectory()
    if (!current || isServerRoot(current)) return
    props.onSelect(current)
  }

  function cancel() {
    if (dialog.open) dialog.close()
    props.onCancel()
  }

  onMount(() => {
    dialog.showModal()
    start()
  })

  onCleanup(() => controller?.abort())

  return (
    <dialog
      ref={dialog}
      class="gui-v2-directory-dialog"
      data-component="server-directory-picker"
      data-status={state().kind}
      aria-labelledby={titleID}
      onCancel={(event) => {
        event.preventDefault()
        cancel()
      }}
    >
      <h2 id={titleID} class="gui-v2-directory-title">
        {copy.title}
      </h2>
      <form
        class="gui-v2-directory-form"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <label class="gui-v2-directory-label" for={pathID}>
          {copy.label}
        </label>
        <div class="gui-v2-directory-input-row">
          <input
            id={pathID}
            class="gui-v2-directory-input"
            data-action="directory-path"
            type="text"
            autocomplete="off"
            spellcheck={false}
            placeholder={copy.placeholder}
            value={draft()}
            onInput={(event) => {
              setDraft(event.currentTarget.value)
              setInvalid(false)
            }}
          />
          <button type="submit" class="gui-v2-button" data-action="directory-view">
            {copy.view}
          </button>
        </div>
        <Show when={invalid()}>
          <p class="gui-v2-directory-alert" role="alert">
            {copy.invalid}
          </p>
        </Show>
      </form>
      <div class="gui-v2-directory-bar">
        <button
          type="button"
          class="gui-v2-button"
          data-action="directory-up"
          disabled={!upTarget()}
          onClick={() => {
            const target = upTarget()
            if (target) open(target)
          }}
        >
          <Icon name="arrow-up" size="small" />
          {copy.up}
        </button>
        <Show when={home() && home() !== draft()}>
          <button
            type="button"
            class="gui-v2-button"
            data-action="directory-home"
            onClick={() => {
              const target = home()
              if (target) open(target)
            }}
          >
            <Icon name="folder" size="small" />
            {copy.home}
          </button>
        </Show>
        <p class="gui-v2-directory-location" data-slot="directory-current" data-v2-tooltip={directory()}>
          <Show when={directory()} fallback={copy.loading}>
            {directory()}
          </Show>
        </p>
      </div>
      <div
        class="gui-v2-directory-list"
        role="group"
        aria-label={copy.subfolders}
        aria-busy={state().kind === "loading"}
      >
        <Show when={state().kind === "loading"}>
          <p class="gui-v2-directory-note">{copy.loading}</p>
        </Show>
        <Show when={state().kind === "error"}>
          <div class="gui-v2-directory-error" role="alert">
            <p>{copy.failed}</p>
            <button type="button" class="gui-v2-button" data-action="directory-retry" onClick={retry}>
              {copy.retry}
            </button>
          </div>
        </Show>
        <Show when={state().kind === "ready" && entries().length === 0}>
          <p class="gui-v2-directory-note">{copy.empty}</p>
        </Show>
        <ul class="gui-v2-directory-rows">
          <For each={entries()}>
            {(node) => (
              <li>
                <button
                  type="button"
                  class="gui-v2-directory-row"
                  data-directory={node.absolute || node.path}
                  onClick={() => enter(node)}
                >
                  <Icon name="folder" size="small" />
                  <span class="gui-v2-directory-row-name">{node.name}</span>
                  <span class="gui-v2-directory-row-chevron">
                    <Icon name="chevron-right" size="small" />
                  </span>
                </button>
              </li>
            )}
          </For>
        </ul>
      </div>
      <footer class="gui-v2-directory-footer">
        <p class="gui-v2-directory-hint" data-slot="directory-root-hint" aria-live="polite">
          <Show when={rooted()}>{copy.root}</Show>
        </p>
        <div class="gui-v2-directory-actions">
          <button type="button" class="gui-v2-button" data-action="cancel-directory" onClick={cancel}>
            {copy.cancel}
          </button>
          <button
            type="button"
            class="gui-v2-button"
            data-action="select-directory"
            disabled={!readyDirectory() || rooted()}
            onClick={choose}
          >
            {copy.select}
          </button>
        </div>
      </footer>
    </dialog>
  )
}
