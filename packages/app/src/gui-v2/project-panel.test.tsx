import { afterEach, expect, test } from "bun:test"
import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { ProjectPanel } from "./project-panel"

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

const toggle = () => document.querySelector<HTMLButtonElement>('[data-action="project-panel"]')!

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
    () => <ProjectPanel client={client} directory={directory} sessionID="ses_one" />,
    document.body,
  )
  cleanups.push(dispose)

  expect(toggle().getAttribute("aria-expanded")).toBe("false")
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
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

  const filesTab = document.querySelector<HTMLButtonElement>('[data-action="project-panel-tab-files"]')!
  filesTab.focus()
  filesTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
  await waitFor(
    () => document.querySelector('[data-action="project-panel-tab-changes"]')!.getAttribute("aria-selected") === "true",
  )
  expect(document.activeElement).toBe(document.querySelector('[data-action="project-panel-tab-changes"]'))

  toggle().click()
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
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
  cleanups.push(render(() => <ProjectPanel client={client} directory={directory} sessionID="ses_one" />, document.body))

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
          additions: 1,
          deletions: 1,
          status: "modified",
        },
        { file: "new.txt", additions: 3, deletions: 0, status: "added" },
      ])
    }
    if (url.pathname.startsWith("/session/")) return Response.json([node("wrong.txt", "wrong.txt", "file")])
    if (url.pathname === "/file") return Response.json([])
    return Response.json([])
  })
  cleanups.push(render(() => <ProjectPanel client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!document.querySelector('[data-action="project-panel-tab-changes"]'))
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-tab-changes"]')!.click()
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

test("reports an empty working tree honestly", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file") return Response.json([])
    if (url.pathname === "/vcs/diff") return Response.json([])
    return Response.json([])
  })
  cleanups.push(render(() => <ProjectPanel client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  await waitFor(() => !!document.querySelector('[data-action="project-panel-tab-changes"]'))
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-tab-changes"]')!.click()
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
    if (url.pathname === "/session/ses_src/diff")
      return Response.json([{ file: "from-this-session.txt", additions: 2, deletions: 1, status: "modified" }])
    return Response.json([])
  })
  cleanups.push(render(() => <ProjectPanel client={client} directory={directory} sessionID="ses_src" />, document.body))
  toggle().click()
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-tab-changes"]')!.click()
  await waitFor(() => requests.some((url) => url.pathname === "/vcs/diff"))
  const scope = document.querySelector<HTMLSelectElement>('[data-slot="change-scope"]')!
  scope.value = "session"
  scope.dispatchEvent(new Event("change", { bubbles: true }))
  await waitFor(() => !!row("project-panel-change", "from-this-session.txt"))
  const url = requests.find((u) => u.pathname === "/session/ses_src/diff")!
  expect(url.searchParams.get("directory")).toBe(directory)
  expect(url.searchParams.get("patch")).toBe("false")
  tree.resolve(Response.json([{ file: "from-worktree.txt", additions: 0, deletions: 1 }]))
  await Bun.sleep(0)
  expect(row("project-panel-change", "from-worktree.txt")).toBeUndefined()
  row("project-panel-change", "from-this-session.txt")!.click()
  expect(document.querySelector('[data-slot="diff"]')).toBeNull()
  expect(document.querySelector('[data-slot="changes-list"]')?.textContent).toContain("+2")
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
  cleanups.push(render(() => <ProjectPanel client={client} directory={directory} sessionID="ses_one" />, document.body))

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
  const pendingDiff: Array<{ resolve: (response: Response) => void; signal: AbortSignal }> = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/file") {
      return new Promise<Response>((resolve) =>
        pending.push({ path: url.searchParams.get("path") ?? "", url, resolve, signal: r.signal }),
      )
    }
    if (url.pathname === "/vcs/diff") {
      return new Promise<Response>((resolve) => pendingDiff.push({ resolve, signal: r.signal }))
    }
    return Response.json([])
  })
  const [target, setTarget] = createSignal({ directory, sessionID: "ses_one" })
  cleanups.push(
    render(
      () => (
        <div>
          <textarea value="draft" />
          <ProjectPanel client={client} directory={target().directory} sessionID={target().sessionID} />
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

  // 关闭面板要撤销还在飞的变更请求。
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-tab-changes"]')!.click()
  await waitFor(() => pendingDiff.length === 1)
  toggle().click()
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
  expect(pendingDiff[0]!.signal.aborted).toBe(true)
  pendingDiff[0]!.resolve(Response.json([{ file: "late.ts", additions: 1, deletions: 0, status: "modified" }]))
  await Bun.sleep(10)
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
          <ProjectPanel client={client} directory={directory} sessionID="ses_one" />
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

  const tab = document.querySelector<HTMLButtonElement>('[data-action="project-panel-tab-files"]')!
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
  cleanups.push(render(() => <ProjectPanel client={client} directory={directory} sessionID="ses_one" />, document.body))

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
  cleanups.push(render(() => <ProjectPanel client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-tab-changes"]')!.click()
  await waitFor(() => !!row("project-panel-change", "from-worktree.txt"))
  const scope = document.querySelector<HTMLSelectElement>('[data-slot="change-scope"]')!
  scope.value = "session"
  scope.dispatchEvent(new Event("change", { bubbles: true }))
  await waitFor(() => !!row("project-panel-change", "from-this-session.txt"))
  row("project-panel-change", "from-this-session.txt")!.click()

  toggle().click()
  expect(document.querySelector('[data-component="project-panel"]')).toBeNull()
  toggle().click()
  // 直接落回变更页与会话来源，不退回工作区；选中在列表回来后恢复。
  expect(document.querySelector<HTMLSelectElement>('[data-slot="change-scope"]')!.value).toBe("session")
  await waitFor(() => !!row("project-panel-change", "from-this-session.txt"))
  expect(row("project-panel-change", "from-this-session.txt")!.getAttribute("aria-current")).toBe("true")
  expect(requests.filter((url) => url.pathname === "/vcs/diff")).toHaveLength(1)
  expect(requests.filter((url) => url.pathname === "/session/ses_one/diff")).toHaveLength(2)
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
      if (mode === "hold") return new Promise<Response>((resolve) => held.push(resolve))
      if (mode === "fail") return new Response(null, { status: 500 })
      return Response.json(listed)
    }
    return Response.json([])
  })
  cleanups.push(render(() => <ProjectPanel client={client} directory={directory} sessionID="ses_one" />, document.body))

  toggle().click()
  document.querySelector<HTMLButtonElement>('[data-action="project-panel-tab-changes"]')!.click()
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
