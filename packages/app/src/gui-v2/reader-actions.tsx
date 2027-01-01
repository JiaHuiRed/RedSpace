import type { TurnCheck } from "./turn-verification"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { SessionSearchHit } from "@/pages/session/search-scope"
import { createContext, createSignal, For, onCleanup, Show, useContext } from "solid-js"
import { pathKey } from "@/utils/path-key"
import { t } from "./strings"

type ReaderTarget = {
  client: OpencodeClient
  projectID?: string
  sessionID?: string
  directory: string
  workspace?: string
  quote: (text: string) => boolean
  find: (query?: string) => void
  reference: (path: string) => boolean
  templates: () => { name: string; description?: string; insert: () => void }[]
  recent: () => TurnCheck[]
  evidence: (messageID: string, partID: string) => void
}

export const HISTORY_MIME = "application/x-redspace-history"
export type HistoryScope = { client: OpencodeClient; directory: string; workspace?: string; projectID: string }
type HistoryLocation = HistoryScope & { href: string; hit: SessionSearchHit; query: string }

// Bind external actions only to the visible main editor, never a previewed child session.
export function createReaderActions() {
  const [current, setCurrent] = createSignal<ReaderTarget>()
  const [titles, setTitles] = createSignal<(query: string) => void>()
  const [passage, setPassage] = createSignal<HistoryLocation>()
  // Transfer an opaque token, not a URL, message text or a request to read another session.
  let drag: { token: string; target: ReaderTarget; text: string } | undefined
  function editor(scope: HistoryScope) {
    const target = current()
    if (target && target.client === scope.client && target.projectID === scope.projectID &&
      target.workspace === scope.workspace && pathKey(target.directory) === pathKey(scope.directory)) return target
  }
  return {
    current,
    titles,
    passage,
    openPassage(value: HistoryLocation) {
      location.hash = value.href
      setPassage(value)
    },
    clearPassage() {
      setPassage(undefined)
    },
    editor,
    dragQuote(event: DragEvent, scope: HistoryScope, text: string) {
      const target = editor(scope)
      const transfer = event.dataTransfer
      if (!target || !transfer) return event.preventDefault()
      event.stopPropagation()
      drag = { token: crypto.randomUUID(), target, text }
      transfer.clearData()
      transfer.effectAllowed = "copy"
      transfer.setData(HISTORY_MIME, drag.token)
    },
    endQuote() {
      drag = undefined
    },
    dropQuote(transfer: DataTransfer, quote: ReaderTarget["quote"]) {
      const item = drag
      drag = undefined
      if (item && item.target === current() && item.target.quote === quote && item.token === transfer.getData(HISTORY_MIME))
        return quote(item.text)
    },
    registerTitles(show: (query: string) => void) {
      setTitles(() => show)
      onCleanup(() => setTitles((active) => active === show ? undefined : active))
    },
    register(target: ReaderTarget) {
      setCurrent(target)
      onCleanup(() => {
        if (drag?.target === target) drag = undefined
        setCurrent((value) => value === target ? undefined : value)
      })
    },
  }
}

export const ReaderActions = createContext<ReturnType<typeof createReaderActions>>()
export const useReaderActions = () => useContext(ReaderActions)

export function ReferenceFile(props: { directory: string; path: string }) {
  const actions = useReaderActions()
  const [message, setMessage] = createSignal("")
  const target = () => {
    const reader = actions?.current()
    if (reader && pathKey(reader.directory) === pathKey(props.directory)) return reader
  }
  const relative = () => {
    const path = props.path.replaceAll("\\", "/")
    const root = props.directory.replaceAll("\\", "/").replace(/\/+$/, "")
    if (!/^(?:[A-Za-z]:)?\//.test(path)) return path
    if (path[root.length] === "/" && pathKey(path.slice(0, root.length)) === pathKey(root)) return path.slice(root.length + 1)
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(relative()!)
      setMessage(t("compose.copied"))
    } catch {
      setMessage(t("compose.failed"))
    }
  }
  return (
    <Show when={relative()}>
      <span class="reader-file-actions" onMouseLeave={() => setMessage("")}>
        <Show when={target()}>
          <button type="button" data-action="reference-file" aria-label={t("compose.reference")} data-v2-tooltip={t("compose.reference")}
            onClick={() => target()?.reference(relative()!)}>@</button>
        </Show>
        <button type="button" data-action="copy-file-path" aria-label={t("compose.copyPath")}
          data-v2-tooltip={message() || t("compose.copyPath")} onClick={() => void copy()}>
          {message() === t("compose.copied") ? "✓" : "⧉"}
        </button>
      </span>
    </Show>
  )
}

// Build summaries only while this directory is visible and the user requests them.
export function RecentChecks(props: { directory: string }) {
  const actions = useReaderActions()
  const [expanded, setExpanded] = createSignal(false)
  const reader = () => {
    const current = actions?.current()
    if (current?.sessionID && pathKey(current.directory) === pathKey(props.directory)) return current
  }
  return (
    <Show when={reader()}>
      {(active) => (
        <details class="reader-recent-checks" onToggle={(event) => setExpanded(event.currentTarget.open)}>
          <summary>{t("compose.checks")}</summary>
          <Show when={expanded()}>
            <For each={active().recent()} fallback={<p>{t("compose.noChecks")}</p>}>
              {(check) => (
                <button type="button" data-v2-tooltip={check.command} onClick={() => active().evidence(check.messageID, check.id)}>
                  {check.runner} · {t(check.status === "passed" ? "compose.passed" : check.status === "failed" ? "compose.checkFailed" : "compose.unknown")}
                </button>
              )}
            </For>
          </Show>
        </details>
      )}
    </Show>
  )
}
