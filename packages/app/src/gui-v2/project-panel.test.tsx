import { afterEach, expect, test } from "bun:test"
import { createOpencodeClient, type Event as WorkspaceEvent } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { HtmlPreviewTarget } from "./html-preview-path"
import { ProjectPanel, type ProjectPanelProps } from "./project-panel"
import { createReviewDraft, readReviewComments } from "./review-comments"
import { reviewLocation } from "./review-comment-list"
import type { WorkspaceEventSource } from "./session-event-source"
import { ReaderCapsules } from "./reader-insights-view"
import { WorkspaceFilePreview } from "./workspace-file-view"

const directory = "D:\\example\\工程"
const cleanups: Array<() => void> = []

function clientFor(handle: (r: Request) => Response | Promise<Response>) {
  return createOpencodeClient({
    baseUrl: "http://project-panel.test",
    // 与 entry-actions.test 相同：SDK 需要 fetch 上可调用的 preconnect。
    fetch: Object.assign(async (input: RequestInfo | URL) => handle(new Request(input)), { preconnect() {} }),
  })
}

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 1500
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

function node(name: string, path: string, type: "file" | "directory", ignored = false) {
  return { name, path, absolute: `${directory}\\${path}`, type, ignored }
}

function generatedPatch(lines: number, tail: string) {
  const header = ["diff --git a/big.ts b/big.ts", "--- a/big.ts", "+++ b/big.ts", `@@ -0,0 +1,${lines} @@`]
  const body = Array.from({ length: lines }, (_, index) => {
    const n = String(index + 1).padStart(5, "0")
    return `+row ${n} ${index === lines - 1 ? tail : "data"}`
  })
  return [...header, ...body].join("\n")
}

function TestPanel(props: ProjectPanelProps) {
  const [open, setOpen] = createSignal(false)
  let button: HTMLButtonElement | undefined
  return (
    <>
      <button ref={button} data-action="project-panel" aria-expanded={open()} onClick={() => setOpen(!open())} />
      <ProjectPanel {...props} open={open()} onOpenChange={setOpen} restoreFocus={() => button?.focus()} />
    </>
  )
}

function switchScope(scope: string) {
  document.querySelector<HTMLInputElement>(`[data-slot="change-scope"] input[value="${scope}"]`)!.click()
}

const toggle = () => document.querySelector<HTMLButtonElement>('[data-action="project-panel"]')!

function watchedWorkspace() {
  let receive: ((event: WorkspaceEvent, directory?: string) => void) | undefined
  let disconnect: (() => void) | undefined
  const source: WorkspaceEventSource = {
    listen: () => () => {},
    listenGlobal(event, _connected, disconnected) {
      receive = event
      disconnect = disconnected
      return () => { receive = undefined; disconnect = undefined }
    },
  }
  return { source, push: (event: WorkspaceEvent) => receive?.(event, directory), disconnect: () => disconnect?.() }
}

// 路径里带反斜杠时不能直接塞进 CSS 属性选择器（\a 会被当成转义）。
function row(action: string, path: string) {
  return [...document.querySelectorAll<HTMLElement>(`[data-action="${action}"]`)].find(
    (element) => element.dataset.path === path,
  )
}

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

test("opens on demand, expands nested folders, and reads the selected file for this directory", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file") {
      const path = url.searchParams.get("path")
      if (path === "") return Response.json([node("src", "src", "directory"), node("README.md", "README.md", "file")])
      if (path === "src") return Response.json([node("app.ts", "src\\app.ts", "file")])
      return Response.json([])
    }
    if (url.pathname === "/file/content") {
      return Response.json({ type: "text", content: `text:${url.searchParams.get("path")}` })
    }
    return Response.json([])
  })
  const dispose = render(
    () => <TestPanel kind="files" client={client} directory={directory} sessionID="ses_one" />,
    document.body,
  )
  cleanups.push(dispose)

  expect(toggle().getAttribute("aria-expanded")).toBe("false")
  expect(document.querySelector('[data-component="project-panel-shell"]')).toBeNull()
  expect(requests).toHaveLength(0)

  toggle().click()
  await waitFor(() => !!document.querySelector('[data-action="project-panel-file"][data-path="README.md"]'))
  expect(toggle().getAttribute("aria-expanded")).toBe("true")
  expect(requests[0]!.pathname).toBe("/file")
  expect(requests[0]!.searchParams.get("directory")).toBe(directory)
  expect(requests[0]!.searchParams.get("path")).toBe("")

  const folder = () => document.querySelector<HTMLButtonElement>('[data-action="project-panel-dir"][data-path="src"]')!
  folder().click()
  await waitFor(() => folder().getAttribute("aria-expanded") === "true" && !!row("project-panel-file", "src\\app.ts"))
  const nested = requests.find((url) => url.pathname === "/file" && url.searchParams.get("path") === "src")!
  expect(nested.searchParams.get("directory")).toBe(directory)

  row("project-panel-file", "src\\app.ts")!.click()
  await waitFor(
    () => document.querySelector('[data-slot="file-text"]')?.textContent?.includes("text:src\\app.ts") === true,
  )
  const read = requests.find((url) => url.pathname === "/file/content")!
  expect(read.searchParams.get("directory")).toBe(directory)
  expect(read.searchParams.get("path")).toBe("src\\app.ts")

  expect(document.querySelector('[data-slot="change-scope"]')).toBeNull()

  toggle().click()
  expect(document.querySelector('[data-component="project-panel-shell"]')).toBeNull()
  expect(toggle().getAttribute("aria-expanded")).toBe("false")
})

test("stops at the binary and truncation boundaries instead of rendering raw payloads", async () => {
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/file")
      return Response.json([node("img.png", "img.png", "file"), node("big.txt", "big.txt", "file")])
    if (url.pathname === "/file/content") {
      const path = url.searchParams.get("path")
      if (path === "img.png") return Response.json({ type: "binary", content: "", mimeType: "image/png" })
      return Response.json({ type: "text", content: "prefix", truncated: true })
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="files" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!document.querySelector('[data-action="project-panel-file"][data-path="img.png"]'))

  document.querySelector<HTMLButtonElement>('[data-action="project-panel-file"][data-path="img.png"]')!.click()
  await waitFor(() => !!document.querySelector('[data-slot="file-state"][data-state="binary"]'))
  expect(document.querySelector('[data-slot="file-text"]')).toBeNull()
  expect(document.querySelector('[data-slot="file-state"]')!.textContent).toContain("image/png")

  document.querySelector<HTMLButtonElement>('[data-action="project-panel-file"][data-path="big.txt"]')!.click()
  await waitFor(() => !!document.querySelector('[data-slot="truncated"]'))
  expect(document.querySelector('[data-slot="file-text"]')!.textContent).toContain("prefix")
})

test("only complete SVGs render as images; truncated source is readable and labelled", async () => {
  const [path, change] = createSignal("full.svg")
  const client = clientFor((request) => {
    const full = new URL(request.url).searchParams.get("path") === "full.svg"
    return Response.json({
      type: "text", mimeType: "image/svg+xml", content: full ? "<svg/>" : "<svg>", truncated: !full,
    })
  })
  cleanups.push(render(() => <WorkspaceFilePreview client={client} directory={directory} path={path()} />, document.body))
  await waitFor(() => !!document.querySelector('[data-slot="file-image"] img'))
  change("partial.svg")
  await waitFor(() => !!document.querySelector('[data-slot="truncated"]'))
  expect(document.querySelector('[data-slot="file-image"]')).toBeNull()
  expect(document.querySelector('[data-slot="file-text"]')?.textContent).toContain("<svg>")
})

test("shows working tree changes from vcs.diff and never substitutes session snapshots", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/vcs/diff") {
      return Response.json([
        {
          file: "src/a.ts",
          patch: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old line\n+new line\n",
          additions: 1, deletions: 1, status: "modified",
        },
        { file: "new.txt", additions: 3, deletions: 0, status: "added" },
      ])
    }
    if (url.pathname.startsWith("/session/")) return Response.json([node("wrong.txt", "wrong.txt", "file")])
    if (url.pathname === "/file") return Response.json([])
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!document.querySelector('[data-component="project-panel"][data-tab="changes"]'))
  await waitFor(() => document.querySelectorAll('[data-action="project-panel-change"]').length === 2)

  const vcs = requests.find((url) => url.pathname === "/vcs/diff")!
  expect(vcs.searchParams.get("mode")).toBe("git")
  expect(vcs.searchParams.get("directory")).toBe(directory)
  expect(requests.some((url) => url.pathname.startsWith("/session/"))).toBe(false)
  expect(document.querySelector('[data-slot="changes-list"]')!.textContent).not.toContain("wrong.txt")

  document.querySelector<HTMLButtonElement>('[data-action="project-panel-change"][data-path="src/a.ts"]')!.click()
  await waitFor(() => document.querySelectorAll('[data-slot="diff"] .gui-v2-project-diff-line').length > 0)
  const kinds = [...document.querySelectorAll("[data-slot='diff'] .gui-v2-project-diff-line")].map((line) =>
    line.getAttribute("data-kind"),
  )
  expect(kinds).toContain("del")
  expect(kinds).toContain("add")
  expect(document.querySelector('[data-slot="diff"]')!.textContent).toContain("new line")

  document.querySelector<HTMLButtonElement>('[data-action="project-panel-change"][data-path="new.txt"]')!.click()
  await waitFor(() => !!document.querySelector('[data-slot="diff-empty"]'))
  expect(document.querySelector('[data-slot="diff"]')).toBeNull()
})

test("bounds a large patch to one page, pages to the end, restores the page and copies the full patch", async () => {
  const big = generatedPatch(1200, "W4-BIG-PATCH-TAIL")
  const small = "diff --git a/small.ts b/small.ts\n--- a/small.ts\n+++ b/small.ts\n@@ -1 +1,2 @@\n-old\n+new\n+extra"
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/vcs/diff") {
      return Response.json([
        { file: "big.ts", patch: big, additions: 1200, deletions: 0, status: "modified" },
        { file: "small.ts", patch: small, additions: 2, deletions: 1, status: "modified" },
      ])
    }
    return Response.json([])
  })

  const execCommand = document.execCommand
  document.execCommand = () => false
  const clipboard = navigator.clipboard
  let written: string | undefined
  let denied = false
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (denied) throw Error("clipboard denied")
        written = text
      },
    },
  })

  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))
  const lines = () => document.querySelectorAll<HTMLElement>('[data-slot="diff"] .gui-v2-project-diff-line')
  const range = () => document.querySelector('[data-slot="diff-window"]')?.textContent ?? ""
  const button = (action: string) => document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!
  try {
    toggle().click()
    await waitFor(() => !!row("project-panel-change", "big.ts"))
    row("project-panel-change", "big.ts")!.click()

    // 首屏只构造一页（400 行），并明确标注只是局部视图。
    await waitFor(() => lines().length === 400)
    expect(range()).toContain("Showing lines 1–400 of 1204. This is a partial view.")
    expect(lines()[0]!.textContent).toBe("diff --git a/big.ts b/big.ts")
    expect(lines()[399]!.textContent).toContain("+row 00396 data")
    expect(button("project-panel-diff-first").disabled).toBe(true)
    expect(button("project-panel-diff-prev").disabled).toBe(true)

    button("project-panel-diff-next").click()
    await waitFor(() => range().includes("401–800"))
    expect(lines().length).toBe(400)
    expect(lines()[0]!.textContent).toContain("+row 00397 data")

    button("project-panel-diff-last").click()
    await waitFor(() => range().includes("1201–1204"))
    expect(lines().length).toBe(4)
    expect(lines()[3]!.textContent).toContain("W4-BIG-PATCH-TAIL")
    expect(button("project-panel-diff-next").disabled).toBe(true)
    expect(button("project-panel-diff-last").disabled).toBe(true)

    // 复制失败可恢复：错误提示留在原地，再次点击成功复制完整原始 patch（含换行）。
    denied = true
    button("project-panel-diff-copy").click()
    await waitFor(() => !!document.querySelector('[data-slot="diff-copy-error"]'))
    expect(written).toBeUndefined()
    expect(button("project-panel-diff-copy").textContent).toBe("Copy full patch")
    denied = false
    button("project-panel-diff-copy").click()
    await waitFor(() => button("project-panel-diff-copy").textContent === "Copied")
    expect(written).toBe(big)
    expect(written!.split("\n")).toHaveLength(1204)

    // 同一文件重开面板：选中与页码一起恢复。
    toggle().click()
    expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
    toggle().click()
    await waitFor(() => lines().length === 4)
    expect(range()).toContain("1201–1204")
    expect(row("project-panel-change", "big.ts")!.getAttribute("aria-current")).toBe("true")

    // 每个文件保留自己的位置；首次看小 patch 不出现翻页/复制控件。
    row("project-panel-change", "small.ts")!.click()
    await waitFor(() => lines().length === 7)
    expect(document.querySelector('[data-slot="diff-window"]')).toBeNull()
    row("project-panel-change", "big.ts")!.click()
    await waitFor(() => range().includes("1201–1204") && lines().length === 4)

    // 不同来源各自记忆；回到工作区大文件仍是离开时的一页。
    button("project-panel-diff-prev").click()
    await waitFor(() => range().includes("801–1200"))
    switchScope("session")
    await waitFor(() => !!document.querySelector('[data-slot="changes-empty"]'))
    switchScope("worktree")
    await waitFor(() => !!row("project-panel-change", "big.ts"))
    row("project-panel-change", "big.ts")!.click()
    await waitFor(() => range().includes("801–1200") && lines().length === 400)
  } finally {
    document.execCommand = execCommand
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard })
  }
})

test("reports an empty working tree honestly", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file") return Response.json([])
    if (url.pathname === "/vcs/diff") return Response.json([])
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!document.querySelector('[data-component="project-panel"][data-tab="changes"]'))
  await waitFor(() => !!document.querySelector('[data-slot="changes-empty"]'))
  expect(requests.find((url) => url.pathname === "/vcs/diff")!.searchParams.get("mode")).toBe("git")
  expect(requests.some((url) => url.pathname.startsWith("/session/"))).toBe(false)
})

test("switching to the session requests only its snapshot summary; a late worktree diff cannot replace it", async () => {
  const requests: URL[] = []
  const tree = Promise.withResolvers<Response>()
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/vcs/diff") return tree.promise
    if (url.pathname === "/session/ses_src/diff") {
      const item = { file: "from-this-session.txt", additions: 2, deletions: 1, status: "modified" }
      return Response.json([
        url.searchParams.get("file") === item.file
          ? { ...item, patch: "@@ -1 +1,2 @@\n-old snapshot\n+new snapshot\n+second line" }
          : item,
      ])
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_src" />, document.body))
  toggle().click()
  await waitFor(() => requests.some((url) => url.pathname === "/vcs/diff"))
  switchScope("session")
  await waitFor(() => !!row("project-panel-change", "from-this-session.txt"))
  const url = requests.find((u) => u.pathname === "/session/ses_src/diff")!
  expect(url.searchParams.get("directory")).toBe(directory)
  expect(url.searchParams.get("patch")).toBe("false")
  tree.resolve(Response.json([{ file: "from-worktree.txt", additions: 0, deletions: 1 }]))
  await Bun.sleep(0)
  expect(row("project-panel-change", "from-worktree.txt")).toBeUndefined()
  row("project-panel-change", "from-this-session.txt")!.click()
  await waitFor(() => !!document.querySelector('[data-slot="diff"]')?.textContent?.includes("new snapshot"))
  expect(document.querySelector('[data-slot="changes-list"]')?.textContent).toContain("+2")
})

test("latest edits load their own summary and patch, ignore a late session list and refresh on tool completion", async () => {
  const watched = watchedWorkspace()
  const workspace = "wrk_review"
  const stale = Promise.withResolvers<Response>()
  const requests: URL[] = []
  let version = 1
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/vcs/diff") return Response.json([{ file: "unrelated.ts", additions: 1, deletions: 0 }])
    if (url.pathname !== "/session/ses_one/diff") return Response.json([])
    requests.push(url)
    if (!url.searchParams.has("scope")) return stale.promise
    const item = { file: "shared.ts", additions: 1, deletions: 1 }
    return Response.json([url.searchParams.has("file") ? { ...item, patch: `@@ -1 +1 @@\n-old\n+turn ${version}` } : item])
  })
  cleanups.push(render(() => (
    <TestPanel kind="changes" client={client} directory={directory} workspace={workspace} sessionID="ses_one" eventSource={watched.source} />
  ), document.body))
  toggle().click()
  await waitFor(() => !!row("project-panel-change", "unrelated.ts"))
  switchScope("session")
  await waitFor(() => requests.length === 1)
  switchScope("latest")
  await waitFor(() => !!row("project-panel-change", "shared.ts"))
  stale.resolve(Response.json([{ file: "older.ts", additions: 1, deletions: 0 }]))
  await Bun.sleep(0)
  expect(row("project-panel-change", "older.ts")).toBeUndefined()
  expect(row("project-panel-change", "unrelated.ts")).toBeUndefined()
  row("project-panel-change", "shared.ts")!.click()
  const patch = () => document.querySelector('[data-slot="diff"]')?.textContent ?? ""
  await waitFor(() => patch().includes("turn 1"))
  expect(requests.map((url) => Object.fromEntries(url.searchParams))).toEqual([
    { directory, workspace, patch: "false" },
    { directory, workspace, scope: "latest", patch: "false" },
    { directory, workspace, scope: "latest", file: "shared.ts" },
  ])
  version++
  watched.push({
    id: "edit", type: "message.part.updated",
    properties: { part: { type: "tool", sessionID: "ses_one", tool: "edit", state: { status: "completed" } } },
  } as WorkspaceEvent)
  await waitFor(() => patch().includes("turn 2"))
  toggle().click()
  version++
  toggle().click()
  await waitFor(() => patch().includes("turn 3"))
  version = 2
  watched.push({
    id: "undo", type: "message.updated",
    properties: { sessionID: "ses_one", info: { role: "user", sessionID: "ses_one", filesUndone: true } },
  } as WorkspaceEvent)
  await waitFor(() => patch().includes("turn 2"))
})

test("a latest draft highlights and annotates just one occurrence of a repeated line", async () => {
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.searchParams.get("scope") !== "latest") return Response.json([])
    const patch = "@@ -1 +1 @@\n-old\n+same\n@@ -1 +1 @@\n-other\n+same"
    return Response.json([{ file: "same.ts", additions: 2, deletions: 2, patch }])
  })
  const draft = createReviewDraft("project-panel-latest-review", async () => [])
  draft.replace(readReviewComments([{
    id: "repeat", source: "latest", path: "same.ts", start: 1, end: 1, side: "additions",
    patchRow: 5, preview: "same", comment: "second edit",
  }]))
  cleanups.push(render(() => (
    <ProjectPanel kind="changes" client={client} directory={directory} sessionID="ses_one"
      review={draft} focusChange={draft.items()[0]} />
  ), document.body))
  await waitFor(() => !!document.querySelector('[data-slot="review-comments"]'))
  expect(document.querySelectorAll('[data-slot="review-comments"]')).toHaveLength(1)
  expect(document.querySelectorAll("[data-review-target]")).toHaveLength(1)
  expect(document.querySelector("[data-review-target]")?.getAttribute("data-review-row")).toBe("5")
})

test("latest review anchors survive drafts and a session switch discards an old patch", async () => {
  const [session, setSession] = createSignal("ses_a")
  const stale = Promise.withResolvers<Response>()
  let requested = false
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname !== "/session/ses_a/diff" || url.searchParams.get("scope") !== "latest") return Response.json([])
    if (!url.searchParams.has("file")) return Response.json([{ file: "a.ts", additions: 1, deletions: 0 }])
    requested = true
    return stale.promise
  })
  const [note] = readReviewComments([{
    id: "n", source: "latest", path: "a.ts", start: 1, end: 1, side: "additions", preview: "old", comment: "why?",
  }])
  expect(reviewLocation(note!)).toBe("a.ts:1 · Latest edits · After")
  cleanups.push(render(() => (
    <ProjectPanel kind="changes" client={client} directory={directory} sessionID={session()} focusChange={note} />
  ), document.body))
  await waitFor(() => requested)
  setSession("ses_b")
  await waitFor(() => !!document.querySelector('[data-slot="changes-empty"]'))
  stale.resolve(Response.json([{ file: "a.ts", patch: "@@ -0,0 +1 @@\n+old" }]))
  await Bun.sleep(0)
  expect(document.querySelector('[data-slot="diff"]')).toBeNull()
  expect(document.querySelector('[data-slot="changes-empty"]')?.textContent).toBe("No agent edits recorded in this session yet.")
})

test("surfaces list and read failures with retries that stay on the same folder and file", async () => {
  let listCalls = 0
  let readCalls = 0
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/file") {
      listCalls++
      if (listCalls === 1) return new Response(null, { status: 500 })
      return Response.json([node("a.txt", "a.txt", "file")])
    }
    if (url.pathname === "/file/content") {
      readCalls++
      if (readCalls === 1) return new Response(null, { status: 500 })
      return Response.json({ type: "text", content: "recovered" })
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="files" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!document.querySelector('[data-action="project-panel-retry-files"]'))
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-retry-files"]')!.click()
  await waitFor(() => !!document.querySelector('[data-action="project-panel-file"][data-path="a.txt"]'))

  document.querySelector<HTMLButtonElement>('[data-action="project-panel-file"][data-path="a.txt"]')!.click()
  await waitFor(() => !!document.querySelector('[data-action="project-panel-retry-file"]'))
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-retry-file"]')!.click()
  await waitFor(() => document.querySelector('[data-slot="file-text"]')?.textContent?.includes("recovered") === true)
  expect(readCalls).toBe(2)
})

test("switching sessions aborts old requests and ignores late results without touching the draft", async () => {
  const pending: Array<{ path: string; url: URL; resolve: (response: Response) => void; signal: AbortSignal }> = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/file") {
      return new Promise<Response>((resolve) =>
        pending.push({ path: url.searchParams.get("path") ?? "", url, resolve, signal: r.signal }),
      )
    }
    return Response.json([])
  })
  const [target, setTarget] = createSignal({ directory, sessionID: "ses_one" })
  cleanups.push(
    render(
      () => (
        <div>
          <textarea value="draft" />
          <TestPanel kind="files" client={client} directory={target().directory} sessionID={target().sessionID} />
        </div>
      ),
      document.body,
    ),
  )

  const draft = document.querySelector("textarea")!
  draft.value = "draft text"
  toggle().click()
  await waitFor(() => pending.length === 1)
  expect(pending[0]!.url.searchParams.get("directory")).toBe(directory)

  const other = "D:\\example\\另一个工程"
  setTarget({ directory: other, sessionID: "ses_two" })
  await waitFor(() => pending.length === 2)
  expect(pending[0]!.signal.aborted).toBe(true)
  expect(pending[1]!.url.searchParams.get("directory")).toBe(other)
  expect(pending[1]!.url.searchParams.get("path")).toBe("")

  pending[1]!.resolve(Response.json([node("next.txt", "next.txt", "file")]))
  await waitFor(() => !!document.querySelector('[data-action="project-panel-file"][data-path="next.txt"]'))

  // 旧目标的迟到成功不能落进新目标的界面。
  pending[0]!.resolve(Response.json([node("old.txt", "old.txt", "file")]))
  await Bun.sleep(10)
  expect(document.querySelector('[data-action="project-panel-file"][data-path="old.txt"]')).toBeNull()
  expect(document.querySelector('[data-action="project-panel-file"][data-path="next.txt"]')).not.toBeNull()

  toggle().click()
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
  expect(draft.value).toBe("draft text")
  expect(draft.isConnected).toBe(true)
})

test("Escape closes the panel only from inside it and returns focus to the toggle", async () => {
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/file") return Response.json([])
    return Response.json([])
  })
  cleanups.push(
    render(
      () => (
        <div>
          <textarea value="draft" />
          <TestPanel kind="files" client={client} directory={directory} sessionID="ses_one" />
        </div>
      ),
      document.body,
    ),
  )

  const draft = document.querySelector("textarea")!
  draft.value = "draft text"
  draft.focus()
  toggle().click()
  await waitFor(() => !!document.querySelector('[data-component="project-panel"]'))

  draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(document.querySelector('[data-component="project-panel"]')).not.toBeNull()
  expect(document.activeElement).toBe(draft)

  const tab = document.querySelector<HTMLButtonElement>('[data-action="project-panel-close"]')!
  tab.focus()
  tab.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
  expect(document.activeElement).toBe(toggle())
  expect(draft.value).toBe("draft text")
})

test("reopening keeps the tab, expanded folders and selected file while reloading their content", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file") {
      const path = url.searchParams.get("path")
      if (path === "") return Response.json([node("src", "src", "directory"), node("README.md", "README.md", "file")])
      if (path === "src") return Response.json([node("app.ts", "src\\app.ts", "file")])
      return Response.json([])
    }
    if (url.pathname === "/file/content") {
      return Response.json({ type: "text", content: `text:${url.searchParams.get("path")}` })
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="files" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!row("project-panel-file", "README.md"))
  const folder = () => document.querySelector<HTMLButtonElement>('[data-action="project-panel-dir"][data-path="src"]')!
  folder().click()
  await waitFor(() => !!row("project-panel-file", "src\\app.ts"))
  row("project-panel-file", "src\\app.ts")!.click()
  await waitFor(
    () => document.querySelector('[data-slot="file-text"]')?.textContent?.includes("text:src\\app.ts") === true,
  )

  const pre = document.querySelector<HTMLElement>('[data-slot="file-text"]')!
  pre.scrollTop = 81
  pre.dispatchEvent(new Event("scroll"))
  toggle().click()
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()

  // 再打开：位置跟着列表回来（展开的文件夹、选中的文件），重内容按当前视图重读。
  const before = requests.length
  toggle().click()
  await waitFor(() => folder()?.getAttribute("aria-expanded") === "true")
  await waitFor(
    () => document.querySelector('[data-slot="file-text"]')?.textContent?.includes("text:src\\app.ts") === true,
  )
  expect(row("project-panel-file", "src\\app.ts")!.getAttribute("aria-current")).toBe("true")
  expect(document.querySelector('[data-slot="file-text"]')?.scrollTop).toBe(81)
  const after = requests.slice(before)
  expect(after.filter((url) => url.pathname === "/file").map((url) => url.searchParams.get("path"))).toEqual([
    "",
    "src",
  ])
  expect(after.filter((url) => url.pathname === "/file/content").map((url) => url.searchParams.get("path"))).toEqual([
    "src\\app.ts",
  ])
})

test("reopening on the changes tab keeps the scope and restores a selection that is still listed", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/session/ses_one/diff") {
      return Response.json([
        { file: "from-this-session.txt", additions: 2, deletions: 1, status: "modified" },
        { file: "other.txt", additions: 0, deletions: 1, status: "deleted" },
      ])
    }
    if (url.pathname === "/vcs/diff") {
      return Response.json([{ file: "from-worktree.txt", additions: 0, deletions: 1 }])
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!row("project-panel-change", "from-worktree.txt"))
  switchScope("session")
  await waitFor(() => !!row("project-panel-change", "from-this-session.txt"))
  row("project-panel-change", "from-this-session.txt")!.click()

  toggle().click()
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
  toggle().click()
  // 直接落回变更页与会话来源，不退回工作区；选中在列表回来后恢复。
  expect(document.querySelector<HTMLInputElement>('[data-slot="change-scope"] input:checked')?.value).toBe("session")
  await waitFor(() => !!row("project-panel-change", "from-this-session.txt"))
  expect(row("project-panel-change", "from-this-session.txt")!.getAttribute("aria-current")).toBe("true")
  expect(requests.filter((url) => url.pathname === "/vcs/diff")).toHaveLength(1)
  const snapshots = requests.filter((url) => url.pathname === "/session/ses_one/diff")
  expect(snapshots.filter((url) => url.searchParams.get("patch") === "false")).toHaveLength(2)
  expect(snapshots.filter((url) => url.searchParams.get("file") === "from-this-session.txt")).toHaveLength(2)
})

test("refresh keeps the change list and selection; a vanished file loses selection and a failed refresh keeps the list", async () => {
  let listed = [
    { file: "src/a.ts", additions: 1, deletions: 1, status: "modified" },
    { file: "new.txt", additions: 3, deletions: 0, status: "added" },
  ]
  let mode: "ok" | "hold" | "fail" = "ok"
  const held: Array<(response: Response) => void> = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/vcs/diff") {
      const selected = url.searchParams.get("file")
      if (selected !== null) return Response.json(listed.filter((item) => item.file === selected))
      if (mode === "hold") return new Promise<Response>((resolve) => held.push(resolve))
      if (mode === "fail") return new Response(null, { status: 500 })
      return Response.json(listed)
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => document.querySelectorAll('[data-action="project-panel-change"]').length === 2)
  row("project-panel-change", "src/a.ts")!.click()
  const refresh = () => document.querySelector<HTMLButtonElement>('[data-action="project-panel-refresh-changes"]')!

  // 刷新挂起：旧列表与选中留在原处，不闪成加载态。
  mode = "hold"
  refresh().click()
  expect(refresh().disabled).toBe(true)
  expect(document.querySelectorAll('[data-action="project-panel-change"]').length).toBe(2)
  expect(row("project-panel-change", "src/a.ts")!.getAttribute("aria-current")).toBe("true")
  await waitFor(() => held.length === 1)

  row("project-panel-change", "new.txt")!.click()
  held.shift()!(Response.json(listed))
  await waitFor(() => !refresh().disabled)
  expect(row("project-panel-change", "new.txt")!.getAttribute("aria-current")).toBe("true")
  row("project-panel-change", "src/a.ts")!.click()
  refresh().click()
  await waitFor(() => held.length === 1)

  // 新列表里没有它：解除选中，回到未选择提示。
  listed = [
    { file: "new.txt", additions: 3, deletions: 0, status: "added" },
    { file: "src/c.ts", additions: 0, deletions: 2, status: "deleted" },
  ]
  for (const resolve of held.splice(0)) resolve(Response.json(listed))
  await waitFor(() => !!row("project-panel-change", "src/c.ts") && !row("project-panel-change", "src/a.ts"))
  expect(row("project-panel-change", "new.txt")!.getAttribute("aria-current")).toBeNull()
  expect(document.querySelector('[data-slot="changes-none"]')).not.toBeNull()

  // 刷新失败：错误与重试在列表上方，列表和选中都还在。
  row("project-panel-change", "src/c.ts")!.click()
  mode = "fail"
  refresh().click()
  await waitFor(() => !!document.querySelector('[data-action="project-panel-retry-changes"]'))
  expect(document.querySelectorAll('[data-action="project-panel-change"]').length).toBe(2)
  expect(row("project-panel-change", "src/c.ts")!.getAttribute("aria-current")).toBe("true")

  // 重试成功后仍选中之前的文件。
  mode = "ok"
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-retry-changes"]')!.click()
  await waitFor(() => !document.querySelector('[data-action="project-panel-retry-changes"]'))
  expect(row("project-panel-change", "src/c.ts")!.getAttribute("aria-current")).toBe("true")
})

test("switching the change source never carries a same-named selection across", async () => {
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/vcs/diff") {
      return Response.json([
        {
          file: "shared.ts", patch: "diff --git a/shared.ts b/shared.ts\n@@ -1 +1 @@\n-old\n+new\n",
          additions: 1, deletions: 1, status: "modified",
        },
      ])
    }
    if (url.pathname === "/session/ses_one/diff") {
      return Response.json([{ file: "shared.ts", additions: 2, deletions: 0, status: "modified" }])
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!row("project-panel-change", "shared.ts"))
  row("project-panel-change", "shared.ts")!.click()
  await waitFor(() => !!document.querySelector('[data-slot="diff"]'))
  expect(row("project-panel-change", "shared.ts")!.getAttribute("aria-current")).toBe("true")

  // 同名文件出现在另一来源：旧选中必须清掉，不能借同名继续挂着。
  switchScope("session")
  await waitFor(() => document.querySelector('[data-slot="changes-list"]')?.textContent?.includes("+2") === true)
  expect(row("project-panel-change", "shared.ts")!.getAttribute("aria-current")).toBeNull()
  expect(document.querySelector('[data-slot="changes-none"]')).not.toBeNull()
  expect(document.querySelector('[data-slot="diff"]')).toBeNull()

  // 切回工作区同样不恢复旧选中。
  switchScope("worktree")
  await waitFor(() => document.querySelector('[data-slot="changes-list"]')?.textContent?.includes("+1") === true)
  expect(row("project-panel-change", "shared.ts")!.getAttribute("aria-current")).toBeNull()
  expect(document.querySelector('[data-slot="changes-none"]')).not.toBeNull()
  expect(document.querySelector('[data-slot="diff"]')).toBeNull()
})

test("offers an explicit preview button only for HTML files and hands the project target to the host", async () => {
  const requests: URL[] = []
  const previews: HtmlPreviewTarget[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file") {
      if (url.searchParams.get("path") === "") {
        return Response.json([
          node("index.html", "index.html", "file"),
          node("notes.txt", "notes.txt", "file"),
          node("page.htm", "nested\\page.htm", "file"),
        ])
      }
      return Response.json([])
    }
    return Response.json([])
  })
  cleanups.push(
    render(
      () => (
        <TestPanel kind="files"
          client={client}
          directory={directory}
          sessionID="ses_one"
          onPreview={(target) => previews.push(target)}
        />
      ),
      document.body,
    ),
  )

  toggle().click()
  await waitFor(() => !!row("project-panel-file", "index.html"))
  expect(row("project-panel-preview", "index.html")).not.toBeUndefined()
  expect(row("project-panel-preview", "nested\\page.htm")).not.toBeUndefined()
  expect(row("project-panel-preview", "notes.txt")).toBeUndefined()

  row("project-panel-preview", "index.html")!.click()
  expect(previews).toEqual([{ source: "project", path: "index.html" }])
  await Bun.sleep(10)
  expect(requests.filter((url) => url.pathname === "/file/content")).toHaveLength(0)
})

test("registers a review entry that opens the changes tab and clears itself when the panel is disposed", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file") return Response.json([])
    if (url.pathname === "/vcs/diff") return Response.json([])
    return Response.json([])
  })
  let open: (() => void) | undefined
  const dispose = render(
    () => (
      <TestPanel kind="changes"
        client={client}
        directory={directory}
        sessionID="ses_one"
        registerReview={(callback) => (open = callback)}
      />
    ),
    document.body,
  )
  cleanups.push(dispose)

  expect(open).toBeDefined()
  open!()
  await waitFor(() => !!document.querySelector('[data-component="project-panel"]'))
  expect(document.querySelector('[data-component="project-panel"]')!.getAttribute("data-tab")).toBe("changes")
  await waitFor(() => requests.some((url) => url.pathname === "/vcs/diff"))

  // 已开时复用 selectTab('changes')：不再重复拉一份 diff。
  const diffs = requests.filter((url) => url.pathname === "/vcs/diff").length
  open!()
  await Bun.sleep(10)
  expect(requests.filter((url) => url.pathname === "/vcs/diff").length).toBe(diffs)

  expect(requests.some((url) => url.pathname === "/file")).toBe(false)

  // 面板销毁时把 reader 手里的旧入口换成空函数，迟到调用不再碰已释放状态。
  const stale = open
  cleanups.pop()!()
  expect(open).not.toBe(stale)
  expect(() => open!()).not.toThrow()
})

test("offers the default-branch comparison only for git on another branch and diffs with that mode", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/vcs") return Response.json({ branch: "feature/x", default_branch: "main" })
    if (url.pathname === "/vcs/diff") {
      const mode = url.searchParams.get("mode")
      const file = mode === "branch" ? "branch.ts" : "worktree.ts"
      return Response.json([
        {
          file,
          patch: `diff --git a/${file} b/${file}\n@@ -1 +1 @@\n-old\n+${mode} line\n`,
          additions: 1, deletions: 1, status: "modified",
        },
      ])
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!row("project-panel-change", "worktree.ts"))
  const info = requests.find((url) => url.pathname === "/vcs")!
  expect(info.searchParams.get("directory")).toBe(directory)

  const scope = document.querySelector<HTMLElement>('[data-slot="change-scope"]')!
  await waitFor(() => !!scope.querySelector('input[value="branch"]'))
  switchScope("branch")
  await waitFor(() => !!row("project-panel-change", "branch.ts"))

  const branchDiff = requests.find((url) => url.pathname === "/vcs/diff" && url.searchParams.get("mode") === "branch")!
  expect(branchDiff.searchParams.get("directory")).toBe(directory)
  expect(
    requests
      .filter((url) => url.pathname === "/vcs/diff")
      .every((url) => url.searchParams.get("mode") === "git" || url.searchParams.get("mode") === "branch"),
  ).toBe(true)
  expect(requests.some((url) => url.pathname.startsWith("/session/"))).toBe(false)

  row("project-panel-change", "branch.ts")!.click()
  await waitFor(() => document.querySelector('[data-slot="diff"]')?.textContent?.includes("branch line") === true)
})

test("hides the default-branch comparison on the default branch, outside git or when git info fails", async () => {
  const requests: URL[] = []
  function mount(info: () => Response) {
    const client = clientFor((r) => {
      const url = new URL(r.url)
      requests.push(url)
      if (url.pathname === "/vcs") return info()
      return Response.json([])
    })
    cleanups.push(
      render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body),
    )
  }
  async function openChanges() {
    toggle().click()
    await waitFor(() => requests.some((url) => url.pathname === "/vcs"))
    await Bun.sleep(10)
    return document.querySelector<HTMLElement>('[data-slot="change-scope"]')!
  }

  for (const info of [
    () => Response.json({ branch: "main", default_branch: "main" }),
    () => Response.json({}),
    () => new Response(null, { status: 500 }),
  ]) {
    mount(info)
    const scope = await openChanges()
    expect(scope.querySelector('input[value="branch"]')).toBeNull()
    // 取不到 Git 信息不影响面板其余部分，来源仍停在工作树。
    expect(scope.querySelector<HTMLInputElement>("input:checked")?.value).toBe("worktree")
    expect(document.querySelector('[data-component="project-panel"]')).not.toBeNull()
    cleanups.pop()!()
    document.body.replaceChildren()
    requests.length = 0
  }
  expect(
    requests.filter((url) => url.pathname === "/vcs/diff").every((url) => url.searchParams.get("mode") === "git"),
  ).toBe(true)
})

test("a failed default-branch diff leaves the panel usable and retryable", async () => {
  let fail = true
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/vcs") return Response.json({ branch: "feature/x", default_branch: "main" })
    if (url.pathname === "/vcs/diff") {
      if (url.searchParams.get("mode") === "branch" && fail) return new Response(null, { status: 500 })
      return Response.json([{ file: "branch.ts", additions: 1, deletions: 0, status: "added" }])
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  const scope = document.querySelector<HTMLElement>('[data-slot="change-scope"]')!
  await waitFor(() => !!scope.querySelector('input[value="branch"]'))
  switchScope("branch")
  await waitFor(() => !!document.querySelector('[data-action="project-panel-retry-changes"]'))
  expect(document.querySelector('[data-component="project-panel"]')).not.toBeNull()
  expect(scope.querySelector<HTMLInputElement>("input:checked")?.value).toBe("branch")

  fail = false
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-retry-changes"]')!.click()
  await waitFor(() => !!row("project-panel-change", "branch.ts"))
  const attempts = requests.filter((url) => url.pathname === "/vcs/diff" && url.searchParams.get("mode") === "branch")
  expect(attempts).toHaveLength(2)
})

test("reports an honest empty state when the branch matches the default branch", async () => {
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/vcs") return Response.json({ branch: "feature/x", default_branch: "main" })
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  const scope = document.querySelector<HTMLElement>('[data-slot="change-scope"]')!
  await waitFor(() => !!scope.querySelector('input[value="branch"]'))
  switchScope("branch")
  await waitFor(
    () =>
      document.querySelector('[data-slot="changes-empty"]')?.textContent === "No changes against the default branch.",
  )
})

test("keeps default-branch review comments separate from working tree comments", async () => {
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/vcs") return Response.json({ branch: "feature/x", default_branch: "main" })
    if (url.pathname === "/vcs/diff") {
      const branch = url.searchParams.get("mode") === "branch"
      return Response.json([
        {
          file: "shared.ts",
          patch: branch
            ? "diff --git a/shared.ts b/shared.ts\n@@ -1 +1,3 @@\n-old\n+branch line\n+branch line 2\n"
            : "diff --git a/shared.ts b/shared.ts\n@@ -1 +1,2 @@\n-old\n+worktree line\n",
          additions: branch ? 2 : 1, deletions: 1, status: "modified",
        },
      ])
    }
    return Response.json([])
  })
  const draft = createReviewDraft("project-panel-source-review", async () => [])
  draft.replace([
    {
      id: "note_worktree", path: "shared.ts", source: "worktree", side: "additions",
      start: 1, end: 1, preview: "worktree line", comment: "worktree note",
    },
    {
      id: "note_branch", path: "shared.ts", source: "branch", side: "additions",
      start: 1, end: 1, preview: "branch line", comment: "branch note",
    },
  ])
  cleanups.push(
    render(
      () => <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" review={draft} />,
      document.body,
    ),
  )
  const gutter = (line: number) =>
    document.querySelector<HTMLButtonElement>(
      `[data-slot="diff"] .gui-v2-review-gutter[data-side="additions"][data-line="${line}"]`,
    )!
  const notes = () => document.querySelector('[data-slot="review-comments"]')!.textContent ?? ""

  toggle().click()
  await waitFor(() => !!row("project-panel-change", "shared.ts"))
  row("project-panel-change", "shared.ts")!.click()
  await waitFor(() => !!document.querySelector('[data-slot="review-comments"]'))
  expect(notes()).toContain("worktree note")
  expect(notes()).not.toContain("branch note")

  // 工作树来源下点行号照常打开编辑器。
  gutter(1).click()
  await waitFor(() => !!document.querySelector(".gui-v2-review-editor"))
  expect(document.querySelector(".gui-v2-review-editor")!.getAttribute("aria-label")).toContain("shared.ts:1")

  const scope = document.querySelector<HTMLElement>('[data-slot="change-scope"]')!
  await waitFor(() => !!scope.querySelector('input[value="branch"]'))
  switchScope("branch")
  await waitFor(() => document.querySelector('[data-slot="changes-list"]')?.textContent?.includes("+2") === true)
  row("project-panel-change", "shared.ts")!.click()
  await waitFor(() => document.querySelector('[data-slot="diff"]')?.textContent?.includes("branch line 2") === true)
  expect(notes()).toContain("branch note")
  expect(notes()).not.toContain("worktree note")

  // 分支来源下同样能点行号、Shift 选范围。
  gutter(1).click()
  await waitFor(() => !!document.querySelector(".gui-v2-review-editor"))
  gutter(2).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))
  await waitFor(
    () => document.querySelector(".gui-v2-review-editor")!.getAttribute("aria-label")?.includes("1–2") === true,
  )
  expect(document.querySelectorAll('[data-slot="diff"] .gui-v2-project-diff-line[data-selected]').length).toBe(2)
})


test("the files tab refreshes loaded folders without collapsing them", async () => {
 const calls: string[] = []
 const client = clientFor((r) => {
   const url = new URL(r.url)
   if (url.pathname === "/file") {
     const path = url.searchParams.get("path") ?? ""
     calls.push(path)
     if (path === "src") return Response.json([node("a.txt", "src/a.txt", "file")])
     return Response.json([node("src", "src", "directory")])
   }
   return Response.json([])
 })
 cleanups.push(render(() => <ProjectPanel kind="files" open client={client} directory={directory} sessionID="ses_one" />, document.body))

 await waitFor(() => !!row("project-panel-dir", "src"))
 row("project-panel-dir", "src")!.click()
 await waitFor(() => !!row("project-panel-file", "src/a.txt"))
 const before = calls.length

 document.querySelector<HTMLButtonElement>('[data-action="project-panel-refresh-files"]')!.click()
 await waitFor(() => calls.length >= before + 2)
 expect([...new Set(calls.slice(before))].sort()).toEqual(["", "src"])
 expect(row("project-panel-file", "src/a.txt")).not.toBeUndefined()
 expect(row("project-panel-dir", "src")!.getAttribute("aria-expanded")).toBe("true")
})

test("watched source files reuse content and individual positions, then refresh after edits or a lost connection", async () => {
  const watched = watchedWorkspace()
  const reads: string[] = []
  let revision = 1
  const client = clientFor((request) => {
    const url = new URL(request.url)
    if (url.pathname === "/file") return Response.json([node("a.ts", "a.ts", "file"), node("b.ts", "b.ts", "file")])
    if (url.pathname === "/file/content") {
      const path = url.searchParams.get("path")!
      reads.push(path)
      return Response.json({ type: "text", content: `${path} revision ${revision}` })
    }
    return Response.json([])
  })
  cleanups.push(render(() => <TestPanel kind="files" client={client} directory={directory} sessionID="ses_one" eventSource={watched.source} />, document.body))
  const text = () => document.querySelector<HTMLElement>('[data-slot="file-text"]')
  toggle().click()
  await waitFor(() => !!row("project-panel-file", "a.ts"))
  row("project-panel-file", "a.ts")!.click()
  await waitFor(() => text()?.textContent?.includes("a.ts revision 1") === true)
  text()!.scrollTop = 81
  text()!.dispatchEvent(new Event("scroll"))
  row("project-panel-file", "b.ts")!.click()
  await waitFor(() => text()?.textContent?.includes("b.ts revision 1") === true)
  expect(text()!.scrollTop).toBe(0)
  text()!.scrollTop = 23
  text()!.dispatchEvent(new Event("scroll"))
  row("project-panel-file", "a.ts")!.click()
  await waitFor(() => text()?.scrollTop === 81)
  expect(reads).toEqual(["a.ts", "b.ts"])
  toggle().click()
  toggle().click()
  await waitFor(() => text()?.scrollTop === 81)
  expect(reads).toEqual(["a.ts", "b.ts"])

  revision = 2
  watched.push({ id: "edited", type: "file.edited", properties: { file: "a.ts" } })
  await waitFor(() => text()?.textContent?.includes("a.ts revision 2") === true)
  expect(text()!.scrollTop).toBe(81)
  expect(reads).toEqual(["a.ts", "b.ts", "a.ts"])

  revision = 3
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-refresh-files"]')!.click()
  await waitFor(() => text()?.textContent?.includes("a.ts revision 3") === true)
  toggle().click()
  watched.disconnect()
  revision = 4
  toggle().click()
  await waitFor(() => text()?.textContent?.includes("a.ts revision 4") === true)
  expect(text()!.scrollTop).toBe(81)
})

test("a disconnect during auto-preview followed by a scope switch refreshes only the new list", async () => {
  const watched = watchedWorkspace()
  const reads: string[] = []
  const stale = Promise.withResolvers<Response>()
  const client = clientFor((request) => {
    const url = new URL(request.url)
    if (url.pathname === "/vcs") return Response.json({ branch: "dev", default_branch: "main" })
    const mode = url.searchParams.get("mode")
    const selected = url.searchParams.get("file")
    reads.push(mode + "/" + (selected ?? "list"))
    if (selected) return stale.promise
    return Response.json([{ file: mode + ".ts", additions: 1, deletions: 1 }])
  })
  cleanups.push(render(() => (
    <ProjectPanel kind="changes" open autoPreview client={client} directory={directory} sessionID="ses" eventSource={watched.source} />
  ), document.body))
  await waitFor(() => reads.includes("git/git.ts") && !!document.querySelector('[data-change-scope="branch"]'))
  watched.disconnect()
  switchScope("branch")
  await waitFor(() => !!row("project-panel-change", "branch.ts"))
  stale.resolve(Response.json([]))
  // Let the invalidation debounce expire, including any stale timer from the old scope.
  await Bun.sleep(150)
  expect(reads).toEqual(["git/list", "git/git.ts", "branch/list"])
})

test("watched session patches are reused on A to B to A and invalidated by summary updates and refresh", async () => {
  const watched = watchedWorkspace()
  const reads: string[] = []
  let revision = 1
  const client = clientFor((request) => {
    const url = new URL(request.url)
    if (url.pathname === "/vcs/diff") return Response.json([])
    if (url.pathname === "/session/ses_one/diff") {
      const file = url.searchParams.get("file")
      if (file) reads.push(file)
      return Response.json((file ? [file] : ["a.ts", "b.ts"]).map((path) => ({
        file: path, additions: 1, deletions: 1,
        ...(file ? { patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${path} revision ${revision}` } : {}),
      })))
    }
    return Response.json({ branch: "main", default_branch: "main" })
  })
  const draft = createReviewDraft("patch-reread", async () => [])
  cleanups.push(render(() => (
    <TestPanel kind="changes" client={client} directory={directory} sessionID="ses_one" eventSource={watched.source} review={draft} />
  ), document.body))
  const text = () => document.querySelector<HTMLElement>('[data-slot="diff"]')
  toggle().click()
  switchScope("session")
  await waitFor(() => !!row("project-panel-change", "a.ts"))
  row("project-panel-change", "a.ts")!.click()
  await waitFor(() => text()?.textContent?.includes("a.ts revision 1") === true)
  text()!.scrollTop = 43
  text()!.dispatchEvent(new Event("scroll"))
  row("project-panel-change", "b.ts")!.click()
  await waitFor(() => text()?.textContent?.includes("b.ts revision 1") === true)
  row("project-panel-change", "a.ts")!.click()
  await waitFor(() => text()?.scrollTop === 43)
  expect(reads).toEqual(["a.ts", "b.ts"])
  toggle().click()
  toggle().click()
  await waitFor(() => text()?.scrollTop === 43)
  expect(reads).toEqual(["a.ts", "b.ts"])

  text()!.querySelector<HTMLButtonElement>('[data-side="additions"][data-line="1"]')!.click()
  const editor = document.querySelector(".gui-v2-review-editor")
  expect(editor).not.toBeNull()
  watched.push({ id: "unchanged", type: "session.diff", properties: { sessionID: "ses_one", diff: [] } })
  await waitFor(() => reads.length === 3)
  await Bun.sleep(10)
  expect(document.querySelector(".gui-v2-review-editor") === editor).toBe(true)
  revision = 2
  watched.push({ id: "summary", type: "session.diff", properties: { sessionID: "ses_one", diff: [] } })
  await waitFor(() => text()?.textContent?.includes("a.ts revision 2") === true)
  expect(text()!.scrollTop).toBe(43)
  expect(document.querySelector(".gui-v2-review-editor")).toBeNull()
  revision = 3
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-refresh-changes"]')!.click()
  await waitFor(() => text()?.textContent?.includes("a.ts revision 3") === true)
  expect(text()!.scrollTop).toBe(43)
})

test("the real review capsule keeps its selected file and page across closing and changing tabs", async () => {
  const watched = watchedWorkspace()
  let patchReads = 0
  let mounts = 0
  const client = clientFor((request) => {
    const url = new URL(request.url)
    if (url.pathname === "/vcs") return Response.json({ branch: "main", default_branch: "main" })
    if (url.pathname === "/vcs/diff") {
      const patch = url.searchParams.has("file")
      if (patch) patchReads++
      return Response.json([{ file: "big.ts", additions: 1200, deletions: 0,
        ...(patch ? { patch: generatedPatch(1200, "capsule tail") } : {}),
      }])
    }
    if (url.pathname === "/config/providers") return Response.json({ providers: [] })
    if (url.pathname.endsWith("/goal")) return Response.json(null)
    return Response.json([])
  })
  cleanups.push(render(() => <ReaderCapsules
    client={client} directory={directory} sessionID="ses_one" rows={[]} reviewRequest={{}}
    renderReview={(active) => {
      mounts++
      return <ProjectPanel kind="changes" embedded open={active()} client={client} directory={directory}
        sessionID="ses_one" eventSource={watched.source} />
    }}
  />, document.body))
  const button = (action: string) => document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!
  const range = () => document.querySelector('[data-slot="diff-window"]')?.textContent ?? ""
  await waitFor(() => !!row("project-panel-change", "big.ts"))
  row("project-panel-change", "big.ts")!.click()
  await waitFor(() => range().includes("1–400"))
  button("project-panel-diff-last").click()
  await waitFor(() => range().includes("1201–1204"))
  expect(patchReads).toBe(1)
  button("collapse-capsules").click()
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
  await Bun.sleep(120)
  expect(patchReads).toBe(1)
  button("open-capsules").click()
  await waitFor(() => range().includes("1201–1204"))
  expect(row("project-panel-change", "big.ts")!.getAttribute("aria-current")).toBe("true")
  expect(patchReads).toBe(1)
  document.querySelector<HTMLButtonElement>('[data-tab="outline"]')!.click()
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
  document.querySelector<HTMLButtonElement>('[data-tab="review"]')!.click()
  await waitFor(() => range().includes("1201–1204"))
  expect(patchReads).toBe(1)
  expect(mounts).toBe(1)
})

test("a collapsed folder changed by a watcher reloads only on expansion and ignores its old listing", async () => {
  const watched = watchedWorkspace()
  const stale = Promise.withResolvers<Response>()
  const calls: string[] = []
  const client = clientFor((request) => {
    const url = new URL(request.url)
    if (url.pathname !== "/file") return Response.json([])
    const path = url.searchParams.get("path") ?? ""
    calls.push(path)
    if (!path) return Response.json([node("src", "src", "directory")])
    if (calls.filter((value) => value === "src").length === 1) return stale.promise
    return Response.json([node("new.ts", "src/new.ts", "file")])
  })
  cleanups.push(render(() => (
    <ProjectPanel kind="files" open client={client} directory={directory} sessionID="ses" eventSource={watched.source} />
  ), document.body))
  const folder = () => row("project-panel-dir", "src")
  await waitFor(() => !!folder())
  folder()!.click()
  await waitFor(() => calls.length === 2)
  folder()!.click()
  watched.push({ id: "replaced", type: "file.watcher.updated", properties: { file: "src\\new.ts", event: "add" } })
  await waitFor(() => calls.length >= 3)
  expect(calls).toEqual(["", "src", ""])
  stale.resolve(Response.json([node("old.ts", "src/old.ts", "file")]))
  await Bun.sleep(10)
  folder()!.click()
  await waitFor(() => !!row("project-panel-file", "src/new.ts") || !!row("project-panel-file", "src/old.ts"))
  expect(!!row("project-panel-file", "src/old.ts")).toBe(false)
  expect(!!row("project-panel-file", "src/new.ts")).toBe(true)
  expect(calls).toEqual(["", "src", "", "src"])
})

test("an identical reread preserves the source comment range but a changed file replaces it", async () => {
  const watched = watchedWorkspace()
  const refresh = Promise.withResolvers<Response>()
  let reads = 0
  const text = "one\ntwo\nthree"
  const client = clientFor((request) => {
    const url = new URL(request.url)
    if (url.pathname === "/file") return Response.json([node("a.ts", "a.ts", "file")])
    if (url.pathname !== "/file/content") return Response.json([])
    if (++reads === 2) return refresh.promise
    return Response.json({ type: "text", content: reads === 1 ? text : "changed" })
  })
  const draft = createReviewDraft("reread", async () => [])
  cleanups.push(render(() => (
    <ProjectPanel kind="files" open client={client} directory={directory} sessionID="ses" eventSource={watched.source} review={draft} />
  ), document.body))
  await waitFor(() => !!row("project-panel-file", "a.ts"))
  row("project-panel-file", "a.ts")!.click()
  const line = (n: number) => document.querySelector<HTMLButtonElement>(`[data-line="${n}"]`)
  const editor = () => document.querySelector(".gui-v2-review-editor")
  await waitFor(() => !!line(3))
  line(2)!.click()
  const selected = editor()
  expect(selected?.getAttribute("aria-label")).toBe("a.ts:2")
  watched.disconnect()
  await waitFor(() => reads === 2)
  expect(editor() === selected).toBe(true)
  refresh.resolve(Response.json({ type: "text", content: text }))
  await Bun.sleep(10)
  expect(editor() === selected).toBe(true)
  line(3)!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))
  expect(editor()?.getAttribute("aria-label")).toBe("a.ts:2–3")
  await waitFor(() => !!editor()?.querySelector("textarea"))
  const input = editor()!.querySelector("textarea")!
  input.value = "unfinished"
  input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  line(1)!.click()
  expect(draft.items()).toHaveLength(0)
  line(2)!.click()
  await waitFor(() => editor()?.querySelector("textarea")?.value === "unfinished")
  expect(editor()?.getAttribute("aria-label")).toBe("a.ts:2–3")
  watched.push({ id: "edited", type: "file.edited", properties: { file: "a.ts" } })
  await waitFor(() => document.querySelector('[data-slot="file-text"]')?.textContent?.includes("changed") === true)
  expect(document.querySelector('[data-slot="file-text"] .gui-v2-review-editor')).toBeNull()
  expect(document.querySelector<HTMLTextAreaElement>('[data-slot="review-drafts"] textarea')?.value).toBe("unfinished")
})

test("switching environments at one directory aborts old file reads and never retries locally", async () => {
  const [workspace, setWorkspace] = createSignal("wrk_a")
  const seen: string[] = []
  const old = Promise.withResolvers<Response>()
  const client = clientFor((request) => {
    const url = new URL(request.url)
    const scope = url.searchParams.get("workspace")
    seen.push(scope + url.pathname)
    if (url.pathname === "/file") return Response.json([node("README.md", "README.md", "file")])
    if (scope === "wrk_a") return old.promise
    return Response.json({ type: "text", content: "B contents" })
  })
  cleanups.push(render(() => <TestPanel kind="files" client={client} directory={directory}
    sessionID="ses_one" workspace={workspace()} />, document.body))
  toggle().click()
  const file = () => document.querySelector<HTMLButtonElement>('[data-action="project-panel-file"]')
  await waitFor(() => !!file())
  file()!.click()
  await waitFor(() => seen.includes("wrk_a/file/content"))
  setWorkspace("wrk_b")
  await waitFor(() => seen.includes("wrk_b/file") && !!file())
  file()!.click()
  await waitFor(() => !!document.body.textContent?.includes("B contents"))
  old.resolve(Response.json({ type: "text", content: "A contents" }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(document.body.textContent).not.toContain("A contents")
  expect(seen.some((request) => request.startsWith("null"))).toBe(false)
})
