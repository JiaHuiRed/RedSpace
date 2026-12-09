import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createEffect, createSignal, on, onCleanup } from "solid-js"
import type { CodeLine } from "./review-lines"
import { guiV2Locale } from "./strings"
import type { SourceLocation } from "./workspace-inspector"

export type NavigationOperation = "definition" | "references"
export type NavigationTarget = SourceLocation & { lineText: string; symbol: string }
export type NavigationAccess = { client: OpencodeClient; directory: string }
type Status = "ready" | "loading" | "ok" | "unavailable" | "stale" | "unsupported"
type NavigationState = { target: NavigationTarget; status: Status; locations?: readonly SourceLocation[]; limited?: boolean }

const labels = {
  zh: {
    definition: "跳到定义", references: "查找引用", close: "关闭代码导航", back: "返回跳转前",
    hint: "Ctrl / ⌘ + 点击跳定义；右键可查引用",
    reviewHint: "从差异打开当前源码，再跳定义或查引用",
    openSource: "打开当前源码",
    changedLine: "该差异行已变动，未定位到旧行号。",
    backReview: "返回原差异", loading: "语言服务正在查找…",
    empty: "当前工作区内没有找到结果", unsupported: "此文件没有可用的语言服务",
    stale: "这行和当前文件不一致。请刷新差异，或在当前文件中查找。",
    unavailable: "暂时无法查询。请确认文件仍在工作区，服务端支持代码导航。",
    limited: "只显示前 100 条结果",
  },
  en: {
    definition: "Go to definition", references: "Find references", close: "Close code navigation", back: "Go back",
    hint: "Ctrl / ⌘ + click for definition; right-click for references",
    reviewHint: "Open the current source from a diff before looking up a symbol",
    openSource: "Open current source",
    changedLine: "This diff line has changed. The old line number was not used.",
    backReview: "Back to original diff", loading: "Looking up symbol…",
    empty: "No results in this workspace", unsupported: "No language server available for this file",
    stale: "This line differs from the working copy. Refresh the diff or look it up in the current file.",
    unavailable: "Could not look up this symbol. Check the file and server support.",
    limited: "Showing up to 100 results",
  },
  ja: {
    definition: "定義へ移動", references: "参照を検索", close: "コードナビゲーションを閉じる", back: "移動前に戻る",
    hint: "Ctrl / ⌘ + クリックで定義へ。右クリックで参照を検索",
    reviewHint: "差分から現在のソースを開いてシンボルを検索",
    openSource: "現在のソースを開く",
    changedLine: "差分の行が変更されたため、古い行番号には移動しません。",
    backReview: "元の差分に戻る", loading: "シンボルを検索中…",
    empty: "このワークスペース内に結果はありません", unsupported: "利用可能な言語サーバーがありません",
    stale: "作業ツリーと行が一致しません。差分を更新するか、現在のファイルから検索してください。",
    unavailable: "検索できませんでした。ファイルとサーバーの対応状況を確認してください。",
    limited: "最大 100 件を表示",
  },
}[guiV2Locale]

export function navT(key: keyof typeof labels) { return labels[key] }

export function targetAt(path: string, row: CodeLine, diff: boolean, renderedOffset: number): NavigationTarget | undefined {
  if (!row.additions) return
  const offset = renderedOffset - Number(diff)
  const lineText = (diff ? row.text.slice(1) : row.text).replace(/\r$/, "")
  if (offset < 0 || offset >= lineText.length || lineText.length > 8192) return
  for (const match of lineText.matchAll(/[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/gu)) {
    const start = match.index!
    const end = start + match[0].length
    if (offset < start) return
    if (offset < end) return { path, line: row.additions, column: start + 1, symbol: match[0], lineText }
  }
}

// Text nodes may be split by syntax highlighting. Measure from the start of the
// rendered code, not the clicked span. DOM ranges and LSP both use UTF-16 offsets.
export function codeOffset(event: MouseEvent, code: HTMLElement) {
  const range = document.caretRangeFromPoint?.(event.clientX, event.clientY)
  if (!range || !code.contains(range.startContainer)) return
  const prefix = document.createRange()
  prefix.selectNodeContents(code)
  prefix.setEnd(range.startContainer, range.startOffset)
  return prefix.toString().length
}

export function createSourceNavigation(options: {
  access: () => NavigationAccess | undefined
  path: () => string
  content: () => string
  open: (directory: string, next: SourceLocation, origin: SourceLocation) => void
}) {
  const [state, setState] = createSignal<NavigationState>()
  let request: AbortController | undefined
  function clear() {
    request?.abort()
    request = undefined
    setState(undefined)
  }
  onCleanup(() => request?.abort())
  createEffect(on([options.path, options.content, () => options.access()?.directory, () => options.access()?.client], clear, { defer: true }))
  function select(target: NavigationTarget) {
    clear()
    setState({ target, status: "ready" })
  }
  function open(location: SourceLocation) {
    const current = state()
    const access = options.access()
    if (!current || !access) return
    options.open(access.directory, location, current.target)
    clear()
  }
  async function run(operation: NavigationOperation) {
    const current = state()
    const access = options.access()
    if (!current || !access) return
    request?.abort()
    const pending = new AbortController()
    request = pending
    setState({ target: current.target, status: "loading" })
    const { path, line, column, lineText } = current.target
    try {
      const { data } = await access.client.lsp.navigate(
        { directory: access.directory, operation, path, line, column, lineText },
        { signal: pending.signal, throwOnError: true },
      )
      if (pending.signal.aborted) return
      if (!data) throw new Error("Missing navigation result")
      setState({ target: current.target, ...data })
      if (operation === "definition" && data.status === "ok" && data.locations.length === 1)
        open(data.locations[0]!)
    } catch {
      if (!pending.signal.aborted) setState({ target: current.target, status: "unavailable" })
    }
  }
  return { state, select, run, open, clear }
}
