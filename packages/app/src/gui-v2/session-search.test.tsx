import { expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { SessionSearchHit } from "@/pages/session/search-scope"
import { ReaderCapsules } from "./reader-insights-view"
import { SessionSearch, type SessionSearchLocate } from "./session-search"

const directory = "D:/gui-v2-search-test"
const sessionID = "ses_search_test"

type Page = { results: SessionSearchHit[]; scannedParts: number; nextCursor?: string }
type QueryCall = {
  params: { sessionID: string; directory?: string; q: string; cursor?: string }
  options?: { signal?: AbortSignal }
  resolve: (value: { data: Page }) => void
  reject: (error: unknown) => void
}
const calls: QueryCall[] = []

function hit(id: string, text: string, extra: Partial<SessionSearchHit> = {}): SessionSearchHit {
  return {
    sessionID, messageID: `msg_${id}`, partID: `part_${id}`, role: "user",
    createdAt: 1_700_000_000_000, offset: 0, text,
    ...extra,
  }
}

function client(overrides: Record<string, unknown> = {}): OpencodeClient {
  return {
    session: {
      query: (params: QueryCall["params"], options?: QueryCall["options"]) =>
        new Promise<{ data: Page }>((resolve, reject) => {
          calls.push({ params, options, resolve, reject })
        }),
      children: async () => ({ data: [] }),
      todo: async () => ({ data: [] }),
      goal: async () => ({ data: undefined }),
      summarize: async () => ({ data: true }),
    },
    config: { providers: async () => ({ data: { providers: [] } }), get: async () => ({ data: {} }) },
    provider: { quota: async () => ({ data: [] }) },
    mcp: { status: async () => ({ data: {} }) },
    lsp: { status: async () => ({ data: [] }) },
    ...overrides,
  } as unknown as OpencodeClient
}

function mount(ui: () => unknown) {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(ui as never, root)
  return {
    root,
    dispose: () => {
      dispose()
      root.remove()
    },
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function type(root: HTMLElement, text: string) {
  const input = root.querySelector<HTMLInputElement>('[data-slot="session-search-input"]')!
  input.value = text
  input.dispatchEvent(new Event("input", { bubbles: true }))
  return input
}

function submit(root: HTMLElement) {
  root
    .querySelector('[data-slot="session-search-form"]')!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
}

function toggle(root: HTMLElement) {
  ;(root.querySelector('[data-action="toggle-session-search"]') as HTMLButtonElement).click()
}

const more = (root: HTMLElement) => root.querySelector('[data-action="search-more"]') as HTMLButtonElement | null
const previous = (root: HTMLElement) =>
  root.querySelector('[data-action="search-page-prev"]') as HTMLButtonElement | null
const hitButtons = (root: HTMLElement) =>
  root.querySelectorAll<HTMLButtonElement>('[data-action="locate-search-hit"]')
const emptyState = (root: HTMLElement) => root.querySelector('[data-slot="session-search-empty"]')
const pageLabel = (root: HTMLElement) => root.querySelector('[data-slot="search-page"]')?.textContent ?? ""
const collapsed = (root: HTMLElement) =>
  root.querySelector('[data-component="session-search"]')?.getAttribute("data-collapsed")

function openCapsules(root: HTMLElement) {
  if (root.querySelector('[data-component="reader-capsules"][data-open="false"]')) {
    ;(root.querySelector('[data-action="open-capsules"]') as HTMLButtonElement).click()
  }
}

test("typing does not scan; submitting sends one literal query, clears old highlights and renders its hit", async () => {
  calls.length = 0
  let cleared = 0
  const view = mount(() => (
    <SessionSearch
      client={client()}
      directory={directory}
      sessionID={sessionID}
      onLocate={async () => true}
      onClear={() => cleared++}
    />
  ))
  try {
    type(view.root, "need")
    const input = type(view.root, "needle")
    await flush()
    // Enter/按钮之前不发请求，也不逐键扫描，更不动正文高亮。
    expect(calls.length).toBe(0)
    expect(cleared).toBe(0)

    submit(view.root)
    expect(calls.length).toBe(1)
    expect(calls[0]!.params).toMatchObject({ sessionID, directory, q: "needle" })
    expect(calls[0]!.params.cursor).toBeUndefined()
    expect(cleared).toBe(1)

    calls[0]!.resolve({
      data: { results: [hit("one", "a needle in the haystack", { role: "assistant" })], scannedParts: 4 },
    })
    await waitFor(() => hitButtons(view.root).length === 1, "search hit")
    const row = hitButtons(view.root)[0]!
    expect(row.getAttribute("data-message-id")).toBe("msg_one")
    expect(row.getAttribute("data-part-id")).toBe("part_one")
    expect(row.querySelector("mark")?.textContent).toBe("needle")
    expect(view.root.querySelector('[data-slot="session-search-scanned"]')?.textContent).toContain("4")
    expect(input.value).toBe("needle")
  } finally {
    view.dispose()
  }
})

test("a collapsible search stays quiet while folded and queries only after opening and submitting", async () => {
  calls.length = 0
  const view = mount(() => (
    <SessionSearch
      client={client()}
      directory={directory}
      sessionID={sessionID}
      onLocate={async () => true}
      collapsible
    />
  ))
  try {
    expect(view.root.querySelector('[data-slot="session-search-form"]')).toBeNull()
    expect(collapsed(view.root)).toBe("true")
    await flush()
    expect(calls.length).toBe(0)

    toggle(view.root)
    await flush()
    expect(view.root.querySelector('[data-slot="session-search-form"]')).not.toBeNull()
    expect(collapsed(view.root)).toBe("false")
    expect(calls.length).toBe(0)

    type(view.root, "after open")
    submit(view.root)
    expect(calls.length).toBe(1)
    expect(calls[0]!.params.q).toBe("after open")
  } finally {
    view.dispose()
  }
})

test("the empty state suggests Search more only when a cursor exists", async () => {
  calls.length = 0
  const view = mount(() => (
    <SessionSearch client={client()} directory={directory} sessionID={sessionID} onLocate={async () => true} />
  ))
  try {
    type(view.root, "nothing")
    submit(view.root)
    calls[0]!.resolve({ data: { results: [], scannedParts: 3 } })
    await waitFor(() => emptyState(view.root) !== null, "empty state")
    expect(emptyState(view.root)!.textContent).not.toContain("Search more")
    expect(more(view.root)).toBeNull()

    type(view.root, "nothing older")
    submit(view.root)
    calls[1]!.resolve({ data: { results: [], scannedParts: 3, nextCursor: "page-2" } })
    await waitFor(() => emptyState(view.root)?.textContent?.includes("Search more") ?? false, "cursor hint")
    expect(more(view.root)).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("one server page is kept at a time, and earlier pages are revisited through their start cursors", async () => {
  calls.length = 0
  let cleared = 0
  const view = mount(() => (
    <SessionSearch
      client={client()}
      directory={directory}
      sessionID={sessionID}
      onLocate={async () => true}
      onClear={() => cleared++}
    />
  ))
  try {
    const firstPage = Array.from({ length: 20 }, (_, index) => hit(`first-${index}`, `needle ${index}`))
    type(view.root, "needle")
    submit(view.root)
    calls[0]!.resolve({ data: { results: firstPage, scannedParts: 20, nextCursor: "page-2" } })
    await waitFor(() => hitButtons(view.root).length === 20, "first page")
    expect(pageLabel(view.root)).toContain("Page 1")
    expect(previous(view.root)!.disabled).toBe(true)
    expect(cleared).toBe(1)

    more(view.root)!.click()
    expect(calls[1]!.params).toMatchObject({ q: "needle", cursor: "page-2" })
    calls[1]!.resolve({
      data: { results: [hit("second-0", "older needle"), hit("second-1", "older needle 2")], scannedParts: 2 },
    })
    // 只保留当前服务器页，不把上一页命中累积进 DOM。
    await waitFor(() => hitButtons(view.root).length === 2, "second page")
    expect(pageLabel(view.root)).toContain("Page 2")
    expect(more(view.root)).toBeNull()
    expect(previous(view.root)!.disabled).toBe(false)
    expect(cleared).toBe(1)

    previous(view.root)!.click()
    expect(calls[2]!.params.q).toBe("needle")
    expect(calls[2]!.params.cursor).toBeUndefined()
    calls[2]!.resolve({ data: { results: firstPage, scannedParts: 20, nextCursor: "page-2" } })
    await waitFor(() => hitButtons(view.root).length === 20, "revisited first page")
    expect(pageLabel(view.root)).toContain("Page 1")
    expect(cleared).toBe(1)
  } finally {
    view.dispose()
  }
})

test("an empty page with a cursor can continue, and pagination pins the submitted query", async () => {
  calls.length = 0
  const view = mount(() => (
    <SessionSearch client={client()} directory={directory} sessionID={sessionID} onLocate={async () => true} />
  ))
  try {
    type(view.root, "needle")
    submit(view.root)
    calls[0]!.resolve({ data: { results: [], scannedParts: 5, nextCursor: "page-2" } })
    // 空页不等于没有命中：有游标仍给续扫入口。
    await waitFor(() => more(view.root) !== null, "more button")
    expect(emptyState(view.root)).not.toBeNull()

    const input = type(view.root, "different")
    more(view.root)!.click()
    expect(calls.length).toBe(2)
    expect(calls[1]!.params).toMatchObject({ q: "needle", cursor: "page-2" })

    calls[1]!.resolve({ data: { results: [hit("later", "a needle appears later")], scannedParts: 3 } })
    await waitFor(() => hitButtons(view.root).length === 1, "later hit")
    expect(view.root.querySelector('[data-slot="session-search-scanned"]')?.textContent).toContain("3")
    expect(input.value).toBe("different")
  } finally {
    view.dispose()
  }
})

test("a failed new search drops stale hits; a failed page keeps hits and can retry the same cursor", async () => {
  calls.length = 0
  const view = mount(() => (
    <SessionSearch client={client()} directory={directory} sessionID={sessionID} onLocate={async () => true} />
  ))
  try {
    type(view.root, "first")
    submit(view.root)
    calls[0]!.resolve({ data: { results: [hit("first", "first needle hit")], scannedParts: 2, nextCursor: "page-2" } })
    await waitFor(() => hitButtons(view.root).length === 1, "first hit")

    type(view.root, "second")
    submit(view.root)
    expect(hitButtons(view.root).length).toBe(0)
    calls[1]!.reject(new Error("http 500"))
    await waitFor(() => view.root.querySelector('[data-slot="search-error"]') !== null, "new search error")
    expect(view.root.querySelector('[data-slot="search-error"]')?.textContent).toContain("http 500")
    expect(emptyState(view.root)?.textContent).toBeUndefined()
    expect(hitButtons(view.root).length).toBe(0)
    expect((view.root.querySelector('[data-action="search-session"]') as HTMLButtonElement).disabled).toBe(false)

    type(view.root, "third")
    submit(view.root)
    calls[2]!.resolve({ data: { results: [hit("third", "third needle hit")], scannedParts: 1, nextCursor: "page-3" } })
    await waitFor(() => hitButtons(view.root).length === 1, "third hit")

    more(view.root)!.click()
    expect(hitButtons(view.root)[0]!.disabled).toBe(true)
    calls[3]!.reject({ name: "APIError", data: { message: "page failed" } })
    await waitFor(
      () => view.root.querySelector('[data-slot="search-error"]')?.textContent?.includes("page failed") ?? false,
      "page error",
    )
    expect(hitButtons(view.root)[0]!.textContent).toContain("third needle hit")
    expect(more(view.root)!.disabled).toBe(false)

    more(view.root)!.click()
    expect(calls.length).toBe(5)
    expect(calls[4]!.params).toMatchObject({ q: "third", cursor: "page-3" })
  } finally {
    view.dispose()
  }
})

test("an explicit new search supersedes the pending query without resubmitting duplicates", async () => {
  calls.length = 0
  const view = mount(() => (
    <SessionSearch client={client()} directory={directory} sessionID="ses_a" onLocate={async () => true} />
  ))
  try {
    type(view.root, "first")
    submit(view.root)
    submit(view.root)
    expect(calls).toHaveLength(1)
    type(view.root, "second")
    expect(calls).toHaveLength(1)
    submit(view.root)
    expect(calls[0]!.options?.signal?.aborted).toBe(true)
    calls[1]!.resolve({ data: { results: [hit("b", "second result")], scannedParts: 1 } })
    await flush()
    calls[0]!.resolve({ data: { results: [hit("a", "first result")], scannedParts: 1 } })
    await flush()
    expect(view.root.textContent).toContain("second result")
    expect(view.root.textContent).not.toContain("first result")
  } finally {
    view.dispose()
  }
})

test("a late response from the previous session never lands, and switching back restores its own scope", async () => {
  calls.length = 0
  const fake = client()
  const [active, setActive] = createSignal("ses_a")
  const view = mount(() => (
    <SessionSearch client={fake} directory={directory} sessionID={active()} onLocate={async () => true} />
  ))
  try {
    type(view.root, "needle-a")
    submit(view.root)
    expect(calls[0]!.params.sessionID).toBe("ses_a")

    setActive("ses_b")
    await flush()
    expect(calls[0]!.options?.signal?.aborted).toBe(true)
    expect((view.root.querySelector('[data-slot="session-search-input"]') as HTMLInputElement).value).toBe("")

    calls[0]!.resolve({ data: { results: [hit("a", "stale needle-a hit")], scannedParts: 1 } })
    await flush()
    expect(view.root.textContent).not.toContain("stale needle-a hit")

    type(view.root, "needle-b")
    submit(view.root)
    expect(calls[1]!.params.sessionID).toBe("ses_b")
    calls[1]!.resolve({ data: { results: [hit("b", "needle-b hit")], scannedParts: 1 } })
    await waitFor(() => view.root.textContent?.includes("needle-b hit") ?? false, "fresh hit")

    // 切回 A：只恢复 A 自己的关键词；B 的命中不能串进 A，也不会重新发请求。
    setActive("ses_a")
    await flush()
    expect((view.root.querySelector('[data-slot="session-search-input"]') as HTMLInputElement).value).toBe("needle-a")
    expect(view.root.textContent).not.toContain("needle-b hit")
    expect(calls.length).toBe(2)
  } finally {
    view.dispose()
  }
})

test("a newer hit click aborts the previous locate and only the latest success folds a narrow panel", async () => {
  calls.length = 0
  let cleared = 0
  const pending: Array<{ signal: AbortSignal; query: string; resolve: (located: boolean) => void }> = []
  const onLocate: SessionSearchLocate = (_hit, query, signal) =>
    new Promise((resolve) => pending.push({ signal, query, resolve }))
  const view = mount(() => (
    <SessionSearch
      client={client()}
      directory={directory}
      sessionID={sessionID}
      onLocate={onLocate}
      onClear={() => cleared++}
      collapsible
    />
  ))
  try {
    toggle(view.root)
    type(view.root, "needle")
    submit(view.root)
    calls[0]!.resolve({ data: { results: [hit("one", "needle one"), hit("two", "needle two")], scannedParts: 2 } })
    await waitFor(() => hitButtons(view.root).length === 2, "two hits")

    hitButtons(view.root)[0]!.click()
    hitButtons(view.root)[1]!.click()
    expect(pending.length).toBe(2)
    expect(pending[0]!.signal.aborted).toBe(true)
    expect(pending[1]!.signal.aborted).toBe(false)
    expect(pending[1]!.query).toBe("needle")

    pending[0]!.resolve(true)
    await flush()
    expect(collapsed(view.root)).toBe("false")

    pending[1]!.resolve(true)
    await waitFor(() => collapsed(view.root) === "true", "narrow fold")
    // 自动折起只收起面板，不动正文高亮；关键词与命中保留。
    expect(cleared).toBe(1)
    toggle(view.root)
    expect(hitButtons(view.root).length).toBe(2)
    expect((view.root.querySelector('[data-slot="session-search-input"]') as HTMLInputElement).value).toBe("needle")
  } finally {
    view.dispose()
  }
})

test("a hit the reader cannot locate reports it and leaves the panel open", async () => {
  calls.length = 0
  let attempt = 0
  const onLocate: SessionSearchLocate = async () => {
    attempt++
    if (attempt === 2) throw new Error("load back failed")
    return false
  }
  const view = mount(() => (
    <SessionSearch
      client={client()}
      directory={directory}
      sessionID={sessionID}
      onLocate={onLocate}
      collapsible
    />
  ))
  try {
    toggle(view.root)
    type(view.root, "needle")
    submit(view.root)
    calls[0]!.resolve({ data: { results: [hit("one", "needle one"), hit("two", "needle two")], scannedParts: 2 } })
    await waitFor(() => hitButtons(view.root).length === 2, "two hits")

    hitButtons(view.root)[0]!.click()
    await waitFor(() => view.root.querySelector('[data-slot="search-error"]') !== null, "locate failure")
    expect((view.root.querySelector('[data-slot="search-error"]')?.textContent ?? "").length).toBeGreaterThan(0)
    expect(collapsed(view.root)).toBe("false")

    hitButtons(view.root)[1]!.click()
    await waitFor(
      () => view.root.querySelector('[data-slot="search-error"]')?.textContent?.includes("load back failed") ?? false,
      "locate error detail",
    )
    expect(collapsed(view.root)).toBe("false")
  } finally {
    view.dispose()
  }
})

test("a deliberate AbortError from the reader cancels silently", async () => {
  calls.length = 0
  const onLocate: SessionSearchLocate = async () => {
    const error = new Error("aborted")
    error.name = "AbortError"
    throw error
  }
  const view = mount(() => (
    <SessionSearch
      client={client()}
      directory={directory}
      sessionID={sessionID}
      onLocate={onLocate}
      collapsible
    />
  ))
  try {
    toggle(view.root)
    type(view.root, "needle")
    submit(view.root)
    calls[0]!.resolve({ data: { results: [hit("one", "needle one")], scannedParts: 1 } })
    await waitFor(() => hitButtons(view.root).length === 1, "hit")

    hitButtons(view.root)[0]!.click()
    await flush()
    await flush()
    expect(view.root.querySelector('[data-slot="search-error"]')).toBeNull()
    expect(collapsed(view.root)).toBe("false")
  } finally {
    view.dispose()
  }
})

test("clearing aborts a pending locate, drops the query state and clears the body highlight", async () => {
  calls.length = 0
  let cleared = 0
  const pending: Array<{ signal: AbortSignal; resolve: (located: boolean) => void }> = []
  const onLocate: SessionSearchLocate = (_hit, _query, signal) =>
    new Promise((resolve) => pending.push({ signal, resolve }))
  const view = mount(() => (
    <SessionSearch
      client={client()}
      directory={directory}
      sessionID={sessionID}
      onLocate={onLocate}
      onClear={() => cleared++}
      collapsible
    />
  ))
  try {
    toggle(view.root)
    type(view.root, "needle")
    submit(view.root)
    calls[0]!.resolve({ data: { results: [hit("one", "needle one")], scannedParts: 1 } })
    await waitFor(() => hitButtons(view.root).length === 1, "hit")
    expect(cleared).toBe(1)

    hitButtons(view.root)[0]!.click()
    expect(pending.length).toBe(1)
    ;(view.root.querySelector('[data-action="clear-session-search"]') as HTMLButtonElement).click()
    expect(cleared).toBe(2)
    expect(pending[0]!.signal.aborted).toBe(true)
    expect((view.root.querySelector('[data-slot="session-search-input"]') as HTMLInputElement).value).toBe("")
    expect(hitButtons(view.root).length).toBe(0)
    expect(view.root.querySelector('[data-slot="search-error"]')).toBeNull()

    pending[0]!.resolve(false)
    await flush()
    expect(view.root.querySelector('[data-slot="search-error"]')).toBeNull()
    expect(collapsed(view.root)).toBe("false")
  } finally {
    view.dispose()
  }
})

test("highlighting matches the raw text before whitespace is folded for display", async () => {
  calls.length = 0
  const view = mount(() => (
    <SessionSearch client={client()} directory={directory} sessionID={sessionID} onLocate={async () => true} />
  ))
  try {
    type(view.root, "needle split")
    submit(view.root)
    calls[0]!.resolve({
      data: {
        results: [hit("exact", "alpha needle split omega"), hit("folded", "alpha needle\nsplit omega")],
        scannedParts: 2,
      },
    })
    await waitFor(() => hitButtons(view.root).length === 2, "hits")
    const [exact, folded] = Array.from(hitButtons(view.root))
    expect(exact!.querySelector("mark")?.textContent).toBe("needle split")
    expect(folded!.querySelector("mark")).toBeNull()
    expect(folded!.textContent).toContain("alpha needle split omega")
  } finally {
    view.dispose()
  }
})

test("remounting the same reader scope restores the current page, cursor and hits without searching again", async () => {
  calls.length = 0
  let cleared = 0
  const fake = client()
  const first = mount(() => (
    <SessionSearch
      client={fake}
      directory={directory}
      sessionID={sessionID}
      onLocate={async () => true}
      onClear={() => cleared++}
    />
  ))
  try {
    type(first.root, "needle")
    submit(first.root)
    calls[0]!.resolve({ data: { results: [hit("first", "kept needle hit")], scannedParts: 2, nextCursor: "page-2" } })
    await waitFor(() => hitButtons(first.root).length === 1, "first page")
    more(first.root)!.click()
    calls[1]!.resolve({
      data: { results: [hit("second", "kept older needle"), hit("third", "kept older needle 2")], scannedParts: 2, nextCursor: "page-3" },
    })
    await waitFor(() => hitButtons(first.root).length === 2, "second page")
    expect(pageLabel(first.root)).toContain("Page 2")
  } finally {
    first.dispose()
  }

  const second = mount(() => (
    <SessionSearch
      client={fake}
      directory={directory}
      sessionID={sessionID}
      onLocate={async () => true}
      onClear={() => cleared++}
    />
  ))
  try {
    expect((second.root.querySelector('[data-slot="session-search-input"]') as HTMLInputElement).value).toBe("needle")
    expect(hitButtons(second.root).length).toBe(2)
    expect(pageLabel(second.root)).toContain("Page 2")
    expect(more(second.root)).not.toBeNull()
    expect(previous(second.root)!.disabled).toBe(false)
    expect(calls.length).toBe(2)
    expect(cleared).toBe(1)
  } finally {
    second.dispose()
  }
})

test("the capsules turns tab mounts search only with a locate handler and keeps its scope after a narrow fold", async () => {
  calls.length = 0
  let cleared = 0
  const fake = client()
  const view = mount(() => (
    <ReaderCapsules
      client={fake}
      directory={directory}
      sessionID={sessionID}
      rows={[]}
      onSearchHit={async () => true}
      onClearSearch={() => cleared++}
    />
  ))
  try {
    openCapsules(view.root)
    ;(view.root.querySelector('[data-tab="outline"]') as HTMLButtonElement).click()
    await waitFor(() => view.root.querySelector('[data-slot="session-search-input"]') !== null, "search panel")

    type(view.root, "needle")
    submit(view.root)
    expect(cleared).toBe(1)
    calls[0]!.resolve({ data: { results: [hit("cap", "needle in capsules")], scannedParts: 1 } })
    await waitFor(() => hitButtons(view.root).length === 1, "capsule hit")
    hitButtons(view.root)[0]!.click()
    await waitFor(
      () => view.root.querySelector('[data-component="reader-capsules"]')?.getAttribute("data-open") === "false",
      "capsules fold",
    )
    expect(cleared).toBe(1)

    // 窄窗定位成功会卸载胶囊内容；重开恢复同一关键词与命中，不重新搜索、不清正文高亮。
    openCapsules(view.root)
    await waitFor(() => view.root.querySelector('[data-slot="session-search-input"]') !== null, "restored panel")
    expect((view.root.querySelector('[data-slot="session-search-input"]') as HTMLInputElement).value).toBe("needle")
    expect(hitButtons(view.root).length).toBe(1)
    expect(calls.length).toBe(1)
    expect(cleared).toBe(1)
  } finally {
    view.dispose()
  }

  const plainFake = client()
  const plain = mount(() => (
    <ReaderCapsules client={plainFake} directory={directory} sessionID={sessionID} rows={[]} />
  ))
  try {
    openCapsules(plain.root)
    ;(plain.root.querySelector('[data-tab="outline"]') as HTMLButtonElement).click()
    await flush()
    expect(plain.root.querySelector('[data-slot="session-search"]')).toBeNull()
  } finally {
    plain.dispose()
  }
})

test("Escape cancels IME candidates without folding search and focus loss resets an unfinished composition", async () => {
  calls.length = 0
  const view = mount(() => (
    <SessionSearch client={client()} directory={directory} sessionID={sessionID} onLocate={async () => true} collapsible />
  ))
  try {
    for (const reset of ["focusout", "blur"]) {
      toggle(view.root)
      await flush()
      const field = type(view.root, "xuan")
      const escape = (code = 27) => {
        const key = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
        Object.defineProperty(key, "keyCode", { value: code })
        field.dispatchEvent(key)
      }
      escape(229)
      expect(collapsed(view.root)).toBe("false")
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
      escape()
      submit(view.root)
      expect(calls).toHaveLength(0)
      expect(collapsed(view.root)).toBe("false")
      if (reset === "blur") window.dispatchEvent(new Event("blur"))
      else field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))
      escape()
      expect(collapsed(view.root)).toBe("true")
    }
  } finally {
    view.dispose()
  }
})
