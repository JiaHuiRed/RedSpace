import { Portal } from "solid-js/web"
import { Icon } from "@redcode-ai/ui/icon"
import { imeComposing, isImeKey } from "@redcode-ai/ui/hooks"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { For, Show, createEffect, createSignal, createUniqueId, on, onCleanup } from "solid-js"
import type { SearchState, SessionSearchHit } from "@/pages/session/search-scope"
import { pathKey } from "@/utils/path-key"
import { createTranslator, guiV2Locale, t } from "./strings"
import { errorDetail } from "./session-error"
import { bindDraftEscape } from "./workspace-shortcuts"
import "./session-search.css"

// 这些文案只服务 V2 搜索面，沿用 reader-insights.strings 的独立入口，不扩通用字典。
const en = {
  label: "Search this session",
  placeholder: "Search this session's history…",
  action: "Search",
  searching: "Searching…",
  clear: "Clear",
  scanned: "{count} parts scanned",
  resultsFor: "Results for “{query}”",
  empty: "No matches on this page.",
  emptyMore: "No matches in the scanned range — use “Search more” to keep scanning older history.",
  more: "Search more",
  pages: "Search result pages",
  page: "Page {page}",
  prev: "Previous page",
  locating: "Locating…",
  locateFailed: "Couldn't show this passage in the current conversation.",
  error: "Search failed.",
}

const zh: Record<SearchKey, string> = {
  label: "搜索此会话",
  placeholder: "在本会话历史中查找…",
  action: "查找",
  searching: "查找中…",
  clear: "清除",
  scanned: "本页扫描了 {count} 个片段",
  resultsFor: "“{query}”的结果",
  empty: "本页没有匹配内容。",
  emptyMore: "已扫描范围内没有命中——点「继续搜索」可继续扫更早的历史。",
  more: "继续搜索",
  pages: "搜索结果分页",
  page: "第 {page} 页",
  prev: "上一页",
  locating: "定位中…",
  locateFailed: "无法在当前会话中定位这段原文。",
  error: "搜索失败。",
}

type SearchKey = keyof typeof en

const searchText = createTranslator({ en, zh })

/** 命中定位回调；true 表示已把命中送进正文，false/抛错表示无法定位。 */
export type SessionSearchLocate = (hit: SessionSearchHit, query: string, signal: AbortSignal) => Promise<boolean>

export type SessionSearchProps = {
  client: OpencodeClient
  directory: string
  sessionID: string
  onLocate: SessionSearchLocate
  /** 用户显式清除或提交新的（非续页）查询时清掉正文旧高亮；自动折起不调用。 */
  onClear?: () => void
  /** Chat 阅读器用折叠面板；默认常驻（Code 轮次页）。 */
  collapsible?: boolean
  toggleHost?: HTMLElement
  request?: { query?: string; fill?: boolean }
  onPage?: (page: SearchState | undefined) => void
  onCollapse?: () => void
  onTitles?: (query: string) => void
}

type CachedSearch = {
  input: string
  state: SearchState | undefined
  start: string | undefined
  history: Array<string | undefined>
  scrollTop: number
}
const caches = new WeakMap<OpencodeClient, Map<string, CachedSearch>>()

function cacheKey(directory: string, sessionID: string) {
  return `${pathKey(directory)}\u0000${sessionID}`
}

function readCache(client: OpencodeClient, key: string) {
  return caches.get(client)?.get(key)
}

function writeCache(client: OpencodeClient, key: string, entry: CachedSearch) {
  let map = caches.get(client)
  map?.delete(key)
  if (!entry.input && !entry.state) return
  if (!map) {
    map = new Map()
    caches.set(client, map)
  }
  map.set(key, entry)
  // Like the reader's position cache, keep only the most recent sessions in memory.
  if (map.size > 24) map.delete(map.keys().next().value!)
}

function narrowViewport() {
  if (typeof window === "undefined") return false
  if (typeof window.matchMedia !== "function") return false
  return !window.matchMedia("(min-width: 1280px)").matches
}

function isAbortError(error: unknown) {
  return (
    !!error &&
    typeof error === "object" &&
    ((error as { name?: unknown }).name === "AbortError" || (error as { code?: unknown }).code === 20)
  )
}

function hitKey(hit: SessionSearchHit) {
  return `${hit.messageID}\u0000${hit.partID}\u0000${String(hit.offset)}`
}

function hitTime(hit: SessionSearchHit) {
  const created = Number(hit.createdAt)
  if (!Number.isFinite(created) || created <= 0) return
  return new Date(created).toLocaleString(guiV2Locale)
}

// 先在原文里按执行查询的字面子串定位，再折叠空白用于展示；顺序反过来会把跨换行的
// 文本误判成命中（或把真命中判丢）。
function fold(text: string) {
  return text.replace(/\s+/g, " ")
}

function snippet(hit: SessionSearchHit, query: string) {
  const raw = hit.text
  const index = raw.indexOf(query)
  if (index === -1) return { before: fold(raw).trim(), match: undefined, after: undefined }
  return {
    before: fold(raw.slice(0, index)).trimStart(),
    match: fold(raw.slice(index, index + query.length)),
    after: fold(raw.slice(index + query.length)).trimEnd(),
  }
}

export function SessionSearch(props: SessionSearchProps) {
  const collapsible = () => !!props.collapsible
  let activeClient = props.client
  let activeScope = cacheKey(props.directory, props.sessionID)
  const cached = readCache(activeClient, activeScope)
  const [open, setOpen] = createSignal(!props.collapsible)
  const [input, setInput] = createSignal(cached?.input ?? "")
  const [state, setState] = createSignal<SearchState | undefined>(cached?.state)
  const [history, setHistory] = createSignal<Array<string | undefined>>(cached?.history ?? [])
  const [running, setRunning] = createSignal<string>()
  const [locating, setLocating] = createSignal<string>()
  const [locateError, setLocateError] = createSignal<string>()
  const panelID = `session-search-${createUniqueId()}`
  let resultsEl: HTMLDivElement | undefined
  let resultScrollTop = cached?.scrollTop ?? 0
  // 当前服务端页由哪个起始游标打开；配合 history 支持上一页/下一页。
  let pageStart = cached?.start
  // AbortController 本身就是请求/定位的归属令牌：换新即作废旧结果，无需再叠版本号。
  let queryAbort: AbortController | undefined
  let locateAbort: AbortController | undefined

  createEffect(() => {
    const page = state()
    props.onPage?.(page?.q === input().trim() ? page : undefined)
  })

  function save() {
    writeCache(activeClient, activeScope, {
      input: input(),
      state: state(),
      start: pageStart,
      history: history(),
      scrollTop: resultScrollTop,
    })
  }
  function scrollTo(top: number) {
    resultScrollTop = top
    if (resultsEl) resultsEl.scrollTop = top
  }

  function stopLocate() {
    locateAbort?.abort()
    locateAbort = undefined
    setLocating(undefined)
  }

  function clear() {
    props.onClear?.()
    queryAbort?.abort()
    queryAbort = undefined
    stopLocate()
    setInput("")
    setState(undefined)
    setHistory([])
    pageStart = undefined
    setRunning(undefined)
    setLocateError(undefined)
    scrollTo(0)
  }

  // Save on leaving the scope rather than copying the page on each input/scroll event.
  createEffect(
    on(
      [() => props.client, () => cacheKey(props.directory, props.sessionID)],
      ([client, scope]) => {
        save()
        queryAbort?.abort()
        queryAbort = undefined
        stopLocate()
        activeClient = client
        activeScope = scope
        const entry = readCache(client, scope)
        setInput(entry?.input ?? "")
        setState(entry?.state)
        setHistory(entry?.history ?? [])
        pageStart = entry?.start
        setRunning(undefined)
        setLocateError(undefined)
        scrollTo(entry?.scrollTop ?? 0)
      },
      { defer: true },
    ),
  )

  onCleanup(() => {
    save()
    queryAbort?.abort()
    locateAbort?.abort()
  })

  // Keep one server page. Back reuses its original cursor; typing in the field doesn't change the submitted query.
  async function runSearch(page?: { start?: string; history: CachedSearch["history"] }) {
    if (collapsible() && !open()) return
    const q = page ? state()?.q : input().trim()
    if (!q || (page && running()) || running() === q) return
    queryAbort?.abort()
    if (!page && state()?.q === q && !state()?.error && state()?.hits.length) {
      resultsEl?.querySelector<HTMLElement>("[data-slot=session-search-hit]")?.focus()
      return
    }
    stopLocate()
    setLocateError(undefined)
    if (!page) {
      props.onClear?.()
      setState(undefined)
      pageStart = undefined
      setHistory([])
      scrollTo(0)
    }
    const controller = new AbortController()
    queryAbort = controller
    setRunning(q)
    try {
      const { data } = await props.client.session.query(
        { sessionID: props.sessionID, directory: props.directory, q, cursor: page?.start, limit: "20" },
        { throwOnError: true, signal: controller.signal },
      )
      if (controller.signal.aborted) return
      pageStart = page?.start
      setHistory(page?.history ?? [])
      scrollTo(0)
      setState({
        q,
        hits: data.results,
        scannedParts: Number(data.scannedParts),
        nextCursor: data.nextCursor,
      })
    } catch (error) {
      if (queryAbort !== controller || controller.signal.aborted || isAbortError(error)) return
      // 翻页失败保留当前页与游标，用户可直接重试。
      setState((prev) => ({
        ...(prev ?? { q, hits: [], scannedParts: 0 }),
        error: errorDetail(error) ?? searchText("error"),
      }))
    } finally {
      if (queryAbort === controller) {
        queryAbort = undefined
        setRunning(undefined)
      }
    }
  }

  function searchMore() {
    const cursor = state()?.nextCursor
    if (!cursor) return
    return runSearch({ start: cursor, history: [...history(), pageStart] })
  }

  function previousPage() {
    const entries = history()
    if (!entries.length) return
    return runSearch({ start: entries.at(-1), history: entries.slice(0, -1) })
  }

  async function locate(hit: SessionSearchHit) {
    const query = state()?.q
    if (!query || running()) return
    const controller = new AbortController()
    locateAbort?.abort()
    locateAbort = controller
    setLocating(hitKey(hit))
    setLocateError(undefined)
    try {
      const located = await props.onLocate(hit, query, controller.signal)
      if (locateAbort !== controller) return
      if (!located) {
        setLocateError(searchText("locateFailed"))
        return
      }
      // 窄窗里定位成功后折起面板，正文可见；自动折起不动正文高亮。
      if (collapsible() && narrowViewport()) {
        setOpen(false)
        props.onCollapse?.()
      }
    } catch (error) {
      // reader 的“回最新/滚动/转其他轮”会主动中止并抛 AbortError，这不是定位失败。
      if (locateAbort !== controller || controller.signal.aborted || isAbortError(error)) return
      const detail = errorDetail(error)
      setLocateError(detail ? `${searchText("locateFailed")} ${detail}` : searchText("locateFailed"))
    } finally {
      if (locateAbort === controller) {
        locateAbort = undefined
        setLocating(undefined)
      }
    }
  }

  let field: HTMLInputElement | undefined
  createEffect(on(() => props.request, (request) => {
    if (!request) return
    setOpen(true)
    if (request.query?.trim()) {
      queryAbort?.abort()
      setRunning(undefined)
      setInput(request.query.slice(0, 256))
      if (!request.fill) void runSearch()
    }
    queueMicrotask(() => field?.focus({ preventScroll: true }))
  }))

  createEffect(() => {
    if (collapsible() && open()) bindDraftEscape(() => field, toggle)
  })

  function toggle() {
    const next = !open()
    setOpen(next)
    if (next && props.toggleHost) queueMicrotask(() => field?.focus({ preventScroll: true }))
    if (!next) {
      stopLocate()
      props.onCollapse?.()
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeKey(event)) return
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const items = Array.from(resultsEl?.querySelectorAll<HTMLElement>("[data-slot=session-search-hit]:not(:disabled)") ?? [])
      if (!items.length || state()?.q !== input().trim()) return
      const index = items.indexOf(document.activeElement as HTMLElement)
      if (index < 0 && document.activeElement !== field) return
      const down = event.key === "ArrowDown"
      event.preventDefault()
      items[index < 0 ? (down ? 0 : items.length - 1) : (index + (down ? 1 : -1) + items.length) % items.length]?.focus()
      return
    }
    if (event.key !== "Escape") return
    if (collapsible() && open()) {
      event.preventDefault()
      const reader = field?.closest('[data-component="session-reader"]')
      const editor = reader?.querySelector<HTMLTextAreaElement>('textarea[data-slot="draft"]')
      toggle()
      editor?.focus({ preventScroll: true })
    }
  }

  return (
    <div
      class="session-search"
      data-component="session-search"
      data-slot="session-search"
      data-collapsible={collapsible() ? "true" : undefined}
      data-collapsed={collapsible() ? (open() ? "false" : "true") : undefined}
      aria-label={searchText("label")}
      onKeyDown={onKeyDown}
    >
      <Show when={collapsible()}>
        <Show when={props.toggleHost} fallback={
          <button
            type="button"
            class="session-search-toggle"
            data-slot="session-search-toggle"
            data-action="toggle-session-search"
            aria-expanded={open()}
            aria-controls={panelID}
            onClick={toggle}
          >
            <span class="session-search-toggle-label">{searchText("label")}</span>
            <span class="session-search-toggle-mark" aria-hidden="true">
              {open() ? "▾" : "▸"}
            </span>
          </button>
        }>
          {(host) => (
            <Portal mount={host()}>
              <button type="button" class="daily-icon" data-action="toggle-session-search"
                aria-label={searchText("label")} data-v2-tooltip={searchText("label")}
                aria-expanded={open()} aria-controls={panelID} onClick={toggle}>
                <Icon name="magnifying-glass" size="small" />
              </button>
            </Portal>
          )}
        </Show>
      </Show>
      <Show when={open()}>
        <div class="session-search-body" id={panelID} data-slot="session-search-body">
          <form
            class="session-search-form"
            role="search"
            data-slot="session-search-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (!imeComposing(event.currentTarget)) void runSearch()
            }}
          >
            <input
              ref={field}
              class="session-search-input"
              data-slot="session-search-input"
              type="text"
              maxLength={256}
              value={input()}
              placeholder={searchText("placeholder")}
              aria-label={searchText("placeholder")}
              autocomplete="off"
              spellcheck={false}
              enterkeyhint="search"
              onInput={(event) => setInput(event.currentTarget.value)}
            />
            <Show when={props.onTitles}>
              <button type="button" class="gui-v2-button" data-action="search-titles" onClick={() => {
                const show = props.onTitles
                const query = input()
                toggle()
                show?.(query)
              }}>{t("compose.titles")}</button>
            </Show>
            <button
              type="submit"
              class="gui-v2-button session-search-submit"
              data-slot="search-run"
              data-action="search-session"
              disabled={!input().trim() || running() === input().trim()}
            >
              {running() ? searchText("searching") : searchText("action")}
            </button>
          </form>
          <Show when={state() || running()}>
            <div class="session-search-status">
              <Show when={state()}>
                {(data) => (
                  <span data-slot="session-search-scanned">
                    {searchText("scanned", { count: data().scannedParts })}
                  </span>
                )}
              </Show>
              <span class="session-search-status-end">
                <span data-slot="search-page">{searchText("page", { page: history().length + 1 })}</span>
                <button
                  type="button"
                  class="session-search-clear"
                  data-slot="session-search-clear"
                  data-action="clear-session-search"
                  onClick={clear}
                >
                  {searchText("clear")}
                </button>
              </span>
            </div>
          </Show>
          <Show when={state()}>
            {(data) => (
              <>
                <Show when={input().trim() !== data().q}>
                  <small class="session-search-query" data-v2-tooltip={data().q}>
                    {searchText("resultsFor", { query: data().q })}
                  </small>
                </Show>
                {/* 查询失败与无法定位共用同一个告警出口；定位失败优先，因为它是用户刚点的操作。 */}
                <Show when={locateError() ?? data().error}>
                  {(message) => (
                    <p class="session-search-error" data-slot="search-error" role="alert">
                      {message()}
                    </p>
                  )}
                </Show>
                <div
                  class="session-search-results"
                  data-slot="session-search-results"
                  ref={(element) => {
                    resultsEl = element
                    element.scrollTop = resultScrollTop
                  }}
                  onScroll={(event) => {
                    resultScrollTop = event.currentTarget.scrollTop
                  }}
                >
                  <Show
                    when={data().hits.length > 0}
                    fallback={
                      <Show when={!running() && !data().error}>
                        <p class="session-search-empty" data-slot="session-search-empty">
                          {searchText(data().nextCursor ? "emptyMore" : "empty")}
                        </p>
                      </Show>
                    }
                  >
                    <For each={data().hits}>
                      {(hit) => {
                        const parts = () => snippet(hit, data().q)
                        const active = () => locating() === hitKey(hit)
                        return (
                          <button
                            type="button"
                            class="session-search-hit"
                            data-slot="session-search-hit"
                            data-action="locate-search-hit"
                            data-message-id={hit.messageID}
                            data-part-id={hit.partID}
                            data-locating={active() ? "true" : undefined}
                            disabled={!!running()}
                            aria-busy={active() ? "true" : undefined}
                            onClick={() => void locate(hit)}
                          >
                            <span class="session-search-hit-meta">
                              <span>{t(hit.role === "user" ? "reader.user" : "reader.assistant")}</span>
                              <Show when={hitTime(hit)}>{(time) => <span>{time()}</span>}</Show>
                              <Show when={active()}>
                                <span data-slot="session-search-locating">{searchText("locating")}</span>
                              </Show>
                            </span>
                            <span class="session-search-hit-text">
                              {parts().before}
                              <Show when={parts().match}>
                                {(match) => <mark class="session-search-mark">{match()}</mark>}
                              </Show>
                              {parts().after}
                            </span>
                          </button>
                        )
                      }}
                    </For>
                  </Show>
                </div>
                <Show when={history().length > 0 || data().nextCursor}>
                  <nav class="session-search-pages" data-slot="search-pages" aria-label={searchText("pages")}>
                    <button
                      type="button"
                      class="gui-v2-button session-search-page"
                      data-action="search-page-prev"
                      aria-label={searchText("prev")}
                      disabled={history().length === 0 || !!running()}
                      onClick={() => void previousPage()}
                    >
                      ‹
                    </button>
                    <Show when={data().nextCursor}>
                      <button
                        type="button"
                        class="gui-v2-button session-search-page"
                        data-slot="search-more"
                        data-action="search-more"
                        disabled={!!running()}
                        onClick={() => void searchMore()}
                      >
                        {searchText("more")}
                      </button>
                    </Show>
                  </nav>
                </Show>
              </>
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}
