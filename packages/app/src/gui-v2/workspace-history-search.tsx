import type { SessionSearchHistoryResponse } from "@redcode-ai/sdk/v2/client"
import { For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useReaderActions, type HistoryScope } from "./reader-actions"
import { responseStatus } from "./session-error"
import { createTranslator, guiV2Locale, t } from "./strings"
import { sessionDisplayTitle, workspaceHref } from "./workspace-sessions"

const en = {
  scope: "Workspace",
  current: "This session",
  placeholder: "Search messages in this folder…",
  search: "Search",
  hint: "Search conversations in this folder, including archives. Matches are case-sensitive.",
  long: "Use up to 256 characters.",
  scanning: "Searching messages…",
  pending: "Older messages remain",
  empty: "No matching messages in this folder.",
  emptyPage: "No matches on this page.",
  older: "Search older",
  previous: "Previous",
  page: "Page {n}",
  failed: "Couldn't search this workspace.",
  quote: "Quote",
  drag: "Drag to your draft or press Alt+Enter to quote this session",
  cite: "Quote this excerpt in your draft",
  blocked: "This draft can't accept a quote right now.",
  session: "Past session: {title}",
  excerpt: "From “{title}” · {role}",
}
const zh: Record<keyof typeof en, string> = {
  scope: "工作区正文",
  current: "当前正文",
  placeholder: "查找当前目录下的会话正文…",
  search: "查找",
  hint: "查找当前目录下的会话，包含归档，区分大小写。",
  long: "请输入不超过 256 个字符。",
  scanning: "正在查找正文…",
  pending: "还有更早的消息",
  empty: "当前目录下没有匹配的正文。",
  emptyPage: "本页没有命中。",
  older: "继续搜索",
  previous: "上一页",
  page: "第 {n} 页",
  failed: "工作区正文搜索失败。",
  quote: "引用",
  drag: "拖到草稿或按 Alt+Enter 引用会话",
  cite: "将这段原话引用到草稿",
  blocked: "当前草稿暂时无法插入引用。",
  session: "历史会话：{title}",
  excerpt: "来自「{title}」· {role}",
}
export const historyText = createTranslator({ en, zh })

export function WorkspaceHistorySearch(props: {
  scope: HistoryScope
  query: string
  close: () => void
  onUnauthorized?: () => void
}) {
  const actions = useReaderActions()
  const [state, set] = createStore({
    page: undefined as SessionSearchHistoryResponse | undefined,
    previous: [] as (string | undefined)[],
    start: undefined as string | undefined,
    loading: false,
    failed: false,
    blocked: false,
  })
  const abort = new AbortController()
  const q = props.query
  const scope = props.scope
  let list!: HTMLDivElement
  async function load(start?: string, previous: (string | undefined)[] = []) {
    if (state.loading || !q || q.length > 256) return
    const panel = list.parentElement
    const restore = panel?.contains(document.activeElement)
    // Replace the page, don't merge: the last response omits nextCursor.
    set({ page: undefined, loading: true, failed: false, blocked: false, start, previous })
    try {
      const { data } = await scope.client.session.searchHistory(
        { directory: scope.directory, workspace: scope.workspace, q, cursor: start, limit: "20" },
        { signal: abort.signal, throwOnError: true },
      )
      if (abort.signal.aborted) return
      if (!Array.isArray(data?.results)) return set("failed", true)
      set("page", data)
      list.scrollTop = 0
    } catch (error) {
      if (abort.signal.aborted) return
      if (responseStatus(error) === 401) props.onUnauthorized?.()
      set("failed", true)
    } finally {
      if (!abort.signal.aborted) {
        set("loading", false)
        // Page buttons disappear while loading. Keep keyboard navigation in this panel.
        if (restore && document.activeElement === document.body) {
          panel?.querySelector<HTMLElement>("a,button")?.focus({ preventScroll: true })
        }
      }
    }
  }
  onMount(() => void load())
  onCleanup(() => abort.abort())

  return (
    <div class="workbench-island-results" data-slot="history-results" aria-busy={state.loading}>
      <div class="workbench-island-list" ref={list}>
        <Show when={!q || q.length > 256}>
          <p class="workbench-island-message" role="status">{historyText(q ? "long" : "hint")}</p>
        </Show>
        <Show when={state.loading}><p class="workbench-island-message" role="status">{historyText("scanning")}</p></Show>
        <Show when={state.failed}>
          <p class="workbench-island-message" role="alert">
            {historyText("failed")}
            <button type="button" data-action="history-retry" onClick={() => void load(state.start, state.previous)}>{t("retry")}</button>
          </p>
        </Show>
        <Show when={!state.loading && !state.failed && state.page}>
          {(page) => (
            <For each={page().results} fallback={
              <p class="workbench-island-message" role="status">
                {historyText(state.previous.length || page().nextCursor ? "emptyPage" : "empty")}
              </p>
            }>
              {(hit) => {
                const href = workspaceHref("code", scope.projectID, hit.sessionID)
                const title = sessionDisplayTitle(hit.title)
                const role = t(hit.role === "user" ? "reader.user" : "reader.assistant")
                const excerpt = (hit.offset ? "…" : "") + hit.text + (hit.nextOffset !== undefined ? "…" : "")
                const index = hit.text.indexOf(q) + (hit.offset ? 1 : 0)
                const quote = historyText("excerpt", { title, role }) + "\n" + excerpt
                return (
                  <div class="workbench-island-row history-hit" data-session-id={hit.sessionID}>
                    <a href={href} data-action="open-history-hit" draggable={!!actions?.editor(scope)}
                      onDragStart={(event) => actions?.dragQuote(event, scope, quote)}
                      onDragEnd={() => actions?.endQuote()}
                      onClick={(event) => {
                        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
                        event.preventDefault()
                        props.close()
                        actions?.openPassage({ ...scope, href, hit, query: q })
                      }}>
                      <span class="workbench-island-entry">
                        <strong>{title}</strong>
                        <small>{role} · {new Date(Number(hit.createdAt)).toLocaleString(guiV2Locale)}</small>
                        <span class="history-excerpt">
                          {excerpt.slice(0, index)}<mark>{q}</mark>{excerpt.slice(index + q.length)}
                        </span>
                      </span>
                    </a>
                    <Show when={actions?.editor(scope)}>
                      <button type="button" class="workbench-island-action" data-action="quote-history-hit"
                        aria-label={historyText("cite")} data-v2-tooltip={historyText("cite")}
                        onClick={() => {
                          if (actions?.editor(scope)?.quote(quote)) props.close()
                          else set("blocked", true)
                        }}>{historyText("quote")}</button>
                    </Show>
                  </div>
                )
              }}
            </For>
          )}
        </Show>
      </div>
      <Show when={state.blocked}><p class="workbench-island-message" role="alert">{historyText("blocked")}</p></Show>
      <Show when={!state.loading && (state.page?.nextCursor || state.previous.length)}>
        <div class="workbench-island-pages">
          <Show when={state.previous.length}>
            <button type="button" data-action="history-prev"
              onClick={() => void load(state.previous.at(-1), state.previous.slice(0, -1))}>{historyText("previous")}</button>
          </Show>
          <Show when={!state.failed}>
            <span role="status">{state.page?.nextCursor ? historyText("pending") : historyText("page", { n: state.previous.length + 1 })}</span>
            <Show when={state.page?.nextCursor}>
              <button type="button" data-action="history-next"
                onClick={() => void load(state.page?.nextCursor, [...state.previous, state.start])}>{historyText("older")}</button>
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  )
}
