import { afterEach, expect, test } from "bun:test"
import type { ToolPart } from "@redcode-ai/sdk/v2/client"
import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal, Show } from "solid-js"
import { render } from "solid-js/web"
import { HtmlPreviewPane, toolHtmlPreviewTarget, type HtmlPreviewTarget } from "./html-preview"
import { toolHtmlPreviewTargets } from "./html-preview-path"

const directory = "D:\\example\\工程"
const cleanups: Array<() => void> = []

function clientFor(handle: (r: Request) => Response | Promise<Response>) {
  return createOpencodeClient({
    baseUrl: "http://html-preview.test",
    fetch: Object.assign(async (input: RequestInfo | URL) => handle(new Request(input)), { preconnect() {} }),
  })
}

async function waitFor(check: () => boolean | undefined) {
  const limit = Date.now() + 1500
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

function localFile(name: string, source: string) {
  return new File([source], name, { type: "text/html" })
}

function selectLocal(file: File) {
  const input = document.querySelector<HTMLInputElement>('[data-slot="html-preview-file-input"]')!
  Object.defineProperty(input, "files", { configurable: true, value: [file] })
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

const frame = () => document.querySelector<HTMLIFrameElement>('[data-slot="html-preview-frame"]')
const errorSlot = () => document.querySelector<HTMLElement>('[data-slot="html-preview-error"]')

function preview(source: string) {
  return `<!doctype html><p id="out">waiting</p><script>document.getElementById("out").textContent=${JSON.stringify(source)}</script>`
}

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

test("stays in a local-only empty state until a file is chosen and never asks the project", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    requests.push(new URL(r.url))
    return Response.json({ type: "text", content: "" })
  })
  cleanups.push(render(() => <HtmlPreviewPane client={client} directory="" />, document.body))

  const empty = document.querySelector('[data-slot="html-preview-empty"]')!
  expect(empty.textContent).toContain(".htm")
  expect(document.querySelector('[data-action="html-preview-open-local"]')).not.toBeNull()
  expect([...document.querySelectorAll("button")].filter((button) => button.textContent?.includes("Open local file"))).toHaveLength(1)
  expect(document.querySelector<HTMLInputElement>(".gui-v2-htmlpreview-address input")?.value).toBe("")
  expect(document.querySelector(".gui-v2-htmlpreview-tab h2")?.textContent).toBe("New tab")
  expect(document.querySelector('[data-slot="html-preview-recent"]')).toBeNull()
  await Bun.sleep(10)
  expect(requests).toHaveLength(0)
})

test("picks a local HTML file, renders it in a locked-down sandbox, and keeps recents in memory", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    requests.push(new URL(r.url))
    return Response.json({ type: "text", content: "" })
  })
  const [changed, setChanged] = createSignal<HtmlPreviewTarget | undefined>()
  cleanups.push(
    render(
      () => <HtmlPreviewPane client={client} directory="" onTargetChange={(target) => setChanged(target)} />,
      document.body,
    ),
  )

  const source = preview("inline-ran")
  selectLocal(localFile("demo.html", source))
  await waitFor(() => !!frame())

  const view = frame()!
  expect(document.querySelector<HTMLInputElement>(".gui-v2-htmlpreview-address input")?.value).toBe("demo.html")
  expect(view.getAttribute("sandbox")).toBe("allow-scripts")
  expect(view.getAttribute("referrerpolicy")).toBe("no-referrer")
  expect(view.getAttribute("title")).toBe("demo.html")
  expect(view.getAttribute("sandbox")).not.toContain("allow-same-origin")
  expect(view.getAttribute("sandbox")).not.toContain("allow-top-navigation")
  expect(view.getAttribute("sandbox")).not.toContain("allow-popups")
  expect(view.getAttribute("sandbox")).not.toContain("allow-forms")
  const frameDocument = view.getAttribute("srcdoc")!
  expect(frameDocument).toContain('id="out"')
  expect(frameDocument).toContain("default-src 'none'")
  expect(frameDocument).toContain("frame-src 'none'")
  expect(frameDocument).toContain("form-action 'none'")
  expect(frameDocument).toContain("base-uri 'none'")
  expect(frameDocument).toContain("no-referrer")

  expect(changed()?.source).toBe("local")
  expect(localStorage.length).toBe(0)
  expect(requests).toHaveLength(0)

  const recent = document.querySelector('[data-slot="html-preview-recent"]')!
  expect(recent.textContent).toContain("demo.html")
  expect(document.querySelector('[data-action="html-preview-recent"]')!.getAttribute("data-source")).toBe("local")
})

test("rejects the wrong extension, oversize files, and unreadable local files with explicit errors", async () => {
  const client = clientFor(() => Response.json({ type: "text", content: "" }))
  cleanups.push(render(() => <HtmlPreviewPane client={client} directory="" />, document.body))

  selectLocal(localFile("notes.txt", "plain"))
  await waitFor(() => !!errorSlot())
  expect(errorSlot()?.dataset.code).toBe("type")
  expect(errorSlot()!.textContent).toContain(".html or .htm")

  selectLocal(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.html", { type: "text/html" }))
  await waitFor(() => errorSlot()?.dataset.code === "size")

  const broken = localFile("broken.html", "<p>x</p>")
  Object.defineProperty(broken, "text", { value: async () => Promise.reject(Error("gone")) })
  selectLocal(broken)
  await waitFor(() => errorSlot()?.dataset.code === "read")
  expect(document.querySelector('[data-action="html-preview-retry"]')).not.toBeNull()
})

test("reads a trusted project-relative path with the existing file API and normalizes separators", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file/content") {
      return Response.json({ type: "text", content: "<p>from-project</p>" })
    }
    return Response.json([])
  })
  cleanups.push(
    render(
      () => (
        <HtmlPreviewPane client={client} directory={directory} target={{ source: "project", path: "site\\index.html" }} />
      ),
      document.body,
    ),
  )

  await waitFor(() => !!frame())
  const read = requests.find((url) => url.pathname === "/file/content")!
  expect(read.searchParams.get("directory")).toBe(directory)
  expect(read.searchParams.get("path")).toBe("site/index.html")
  expect(document.querySelector<HTMLInputElement>(".gui-v2-htmlpreview-address input")?.value).toBe(directory + "\\site\\index.html")
  expect(frame()!.getAttribute("srcdoc")).toContain("<p>from-project</p>")
  expect(
    document.querySelector('[data-action="html-preview-recent"]')!.getAttribute("data-path"),
  ).toBe("site/index.html")
})

test("never reads absolute paths, parent escapes, sibling projects, or non-HTML files", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    requests.push(new URL(r.url))
    return Response.json({ type: "text", content: "<p>secret</p>" })
  })
  const [target, setTarget] = createSignal<HtmlPreviewTarget>({ source: "project", path: "first.txt" })
  cleanups.push(render(() => <HtmlPreviewPane client={client} directory={directory} target={target()} />, document.body))

  const rejected: HtmlPreviewTarget[] = [
    { source: "project", path: "D:\\other\\page.html" },
    { source: "project", path: "/etc/page.html" },
    { source: "project", path: "\\\\server\\share\\page.html" },
    { source: "project", path: "..\\secret.html" },
    { source: "project", path: "../secret.html" },
    { source: "project", path: "nested/../secret.html" },
    { source: "project", path: "notes.md" },
    { source: "project", path: "page.html:stream" },
  ]
  for (const next of rejected) {
    setTarget(next)
    await waitFor(() => errorSlot()?.dataset.code === "invalidPath")
    expect(frame()).toBeNull()
  }
  await Bun.sleep(10)
  expect(requests).toHaveLength(0)
})

test("refuses project reads when no directory is selected and still accepts local files", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    requests.push(new URL(r.url))
    return Response.json({ type: "text", content: "<p>should-not-load</p>" })
  })
  cleanups.push(
    render(
      () => <HtmlPreviewPane client={client} directory="" target={{ source: "project", path: "index.html" }} />,
      document.body,
    ),
  )

  await waitFor(() => errorSlot()?.dataset.code === "noProject")
  expect(requests).toHaveLength(0)

  selectLocal(localFile("local.html", preview("local-still-works")))
  await waitFor(() => !!frame())
  expect(frame()!.getAttribute("srcdoc")).toContain("local-still-works")
})

test("switching targets aborts the in-flight read and drops its late result", async () => {
  const pending: Array<{ path: string; signal: AbortSignal; resolve: (response: Response) => void }> = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/file/content") {
      return new Promise<Response>((resolve) =>
        pending.push({ path: url.searchParams.get("path") ?? "", signal: r.signal, resolve }),
      )
    }
    return Response.json([])
  })
  const [target, setTarget] = createSignal<HtmlPreviewTarget>({ source: "project", path: "a.html" })
  cleanups.push(render(() => <HtmlPreviewPane client={client} directory={directory} target={target()} />, document.body))

  await waitFor(() => pending.length === 1)
  expect(pending[0]!.path).toBe("a.html")

  setTarget({ source: "project", path: "b.html" })
  await waitFor(() => pending.length === 2)
  expect(pending[0]!.signal.aborted).toBe(true)

  pending[1]!.resolve(Response.json({ type: "text", content: "<p>b</p>" }))
  await waitFor(() => !!frame())
  expect(frame()!.getAttribute("srcdoc")).toContain("<p>b</p>")

  pending[0]!.resolve(Response.json({ type: "text", content: "<p>late-a</p>" }))
  await Bun.sleep(10)
  expect(frame()!.getAttribute("srcdoc")).not.toContain("late-a")
})

test("does not reload the same target, but an explicit reload bypasses the cache", async () => {
  let reads = 0
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/file/content") {
      reads++
      return Response.json({ type: "text", content: `<p>read-${reads}</p>` })
    }
    return Response.json([])
  })
  const [target, setTarget] = createSignal<HtmlPreviewTarget>({ source: "project", path: "same.html" })
  cleanups.push(render(() => <HtmlPreviewPane client={client} directory={directory} target={target()} />, document.body))

  await waitFor(() => !!frame())
  expect(reads).toBe(1)

  setTarget({ source: "project", path: "same.html" })
  await Bun.sleep(20)
  expect(reads).toBe(1)

  document.querySelector<HTMLButtonElement>('[data-action="html-preview-reload"]')!.click()
  await waitFor(() => reads === 2)
  await waitFor(() => frame()?.getAttribute("srcdoc")?.includes("read-2"))
})

test("closing aborts the read, clears the preview, and reports to the host without persisting anything", async () => {
  const pending: AbortSignal[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname === "/file/content") {
      return new Promise<Response>(() => pending.push(r.signal))
    }
    return Response.json([])
  })
  const changes: Array<HtmlPreviewTarget | undefined> = []
  let closed = 0
  cleanups.push(
    render(
      () => (
        <HtmlPreviewPane
          client={client}
          directory={directory}
          target={{ source: "project", path: "index.html" }}
          onTargetChange={(target) => changes.push(target)}
          onClose={() => closed++}
        />
      ),
      document.body,
    ),
  )

  await waitFor(() => pending.length === 1)
  document.querySelector<HTMLButtonElement>('[data-action="html-preview-close"]')!.click()
  expect(pending[0]!.aborted).toBe(true)
  expect(closed).toBe(1)
  expect(changes[changes.length - 1]).toBeUndefined()
  expect(document.querySelector('[data-slot="html-preview-empty"]')).not.toBeNull()
  expect(localStorage.length).toBe(0)
})

test("a directory change drops the old project target, its recents, and never reads it again", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file/content") return Response.json({ type: "text", content: "<p>old</p>" })
    return Response.json([])
  })
  const [target, setTarget] = createSignal<HtmlPreviewTarget | undefined>({
    source: "project",
    path: "old/index.html",
  })
  const [dir, setDir] = createSignal(directory)
  cleanups.push(render(() => <HtmlPreviewPane client={client} directory={dir()} target={target()} />, document.body))

  await waitFor(() => !!frame())
  expect(requests.filter((url) => url.pathname === "/file/content")).toHaveLength(1)
  expect(document.querySelector('[data-action="html-preview-recent"]')).not.toBeNull()

  setTarget(undefined)
  setDir("")
  await waitFor(() => !!document.querySelector('[data-slot="html-preview-empty"]'))
  expect(document.querySelector('[data-slot="html-preview-recent"]')).toBeNull()
  await Bun.sleep(10)
  expect(requests.filter((url) => url.pathname === "/file/content")).toHaveLength(1)
})

test("binary, encoded, truncated, and failed reads surface honest states", async () => {
  let mode: "binary" | "encoded" | "truncated" | "fail" | "ok" = "binary"
  const client = clientFor((r) => {
    const url = new URL(r.url)
    if (url.pathname !== "/file/content") return Response.json([])
    if (mode === "fail") return new Response(null, { status: 500 })
    if (mode === "binary") return Response.json({ type: "binary", content: "", mimeType: "image/png" })
    if (mode === "encoded") return Response.json({ type: "text", content: "PGh0bWw+", encoding: "base64" })
    if (mode === "truncated") return Response.json({ type: "text", content: "<p>cut</p>", truncated: true })
    return Response.json({ type: "text", content: "<p>recovered</p>" })
  })
  const [target, setTarget] = createSignal<HtmlPreviewTarget | undefined>({
    source: "project",
    path: "a.html",
  })
  cleanups.push(render(() => <HtmlPreviewPane client={client} directory={directory} target={target()} />, document.body))

  await waitFor(() => errorSlot()?.dataset.code === "binary")
  expect(frame()).toBeNull()

  mode = "encoded"
  setTarget({ source: "project", path: "b.html" })
  await waitFor(() => errorSlot()?.dataset.code === "encoded")

  mode = "truncated"
  setTarget({ source: "project", path: "c.html" })
  await waitFor(() => !!frame())
  expect(document.querySelector('[data-slot="html-preview-notice"]')!.textContent).toContain("truncated")

  mode = "fail"
  setTarget({ source: "project", path: "d.html" })
  await waitFor(() => errorSlot()?.dataset.code === "read")
  expect(document.querySelector('[data-action="html-preview-retry"]')).not.toBeNull()

  mode = "ok"
  document.querySelector<HTMLButtonElement>('[data-action="html-preview-retry"]')!.click()
  await waitFor(() => !!frame() && frame()?.getAttribute("srcdoc")?.includes("recovered"))
})

test("reopening a recent local file needs no project, and the main composer draft stays untouched", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    requests.push(new URL(r.url))
    return Response.json({ type: "text", content: "" })
  })
  const [view, setView] = createSignal(false)
  cleanups.push(
    render(
      () => (
        <div>
          <textarea value="draft text" />
          <Show when={view()}>
            <HtmlPreviewPane client={client} directory="" />
          </Show>
        </div>
      ),
      document.body,
    ),
  )

  const draft = document.querySelector("textarea")!
  draft.value = "draft text"
  setView(true)
  selectLocal(localFile("again.html", preview("again")))
  await waitFor(() => !!frame())

  document.querySelector<HTMLButtonElement>('[data-action="html-preview-close"]')!.click()
  await waitFor(() => !!document.querySelector('[data-slot="html-preview-empty"]'))
  document.querySelector<HTMLButtonElement>('[data-action="html-preview-recent"]')!.click()
  await waitFor(() => !!frame())
  expect(frame()!.getAttribute("srcdoc")).toContain("again")
  expect(requests).toHaveLength(0)
  expect(draft.value).toBe("draft text")
  expect(draft.isConnected).toBe(true)
  expect(localStorage.length).toBe(0)
})

test("keeps recent references in window memory and filters project items by client and exact directory", async () => {
  const requests: URL[] = []
  const client = clientFor((r) => {
    const url = new URL(r.url)
    requests.push(url)
    if (url.pathname === "/file/content") {
      return Response.json({ type: "text", content: `<p>${url.searchParams.get("path")}</p>` })
    }
    return Response.json([])
  })
  const [visible, setVisible] = createSignal(true)
  const [dir, setDir] = createSignal(directory)
  const [target, setTarget] = createSignal<HtmlPreviewTarget | undefined>(undefined)
  cleanups.push(
    render(
      () => (
        <Show when={visible()}>
          <HtmlPreviewPane client={client} directory={dir()} target={target()} />
        </Show>
      ),
      document.body,
    ),
  )

  selectLocal(localFile("kept.html", preview("kept")))
  await waitFor(() => !!frame())

  setTarget({ source: "project", path: "site/page.html" })
  await waitFor(() => !!frame() && frame()?.getAttribute("srcdoc")?.includes("site/page.html"))

  // 右栏整体卸载再挂载：最近引用留在本窗口内存，正文与凭据不落本地存储。
  setVisible(false)
  await Bun.sleep(0)
  setVisible(true)
  await waitFor(() => !!document.querySelector('[data-slot="html-preview-recent"]'))
  const recentNames = () =>
    [...document.querySelectorAll<HTMLElement>('[data-action="html-preview-recent"]')].map((node) => node.dataset.name)
  expect(recentNames()).toContain("page.html")
  expect(recentNames()).toContain("kept.html")
  expect(localStorage.length).toBe(0)

  // 换到别的目录：项目项按精确 directory 过滤掉，本地项仍在。
  setTarget(undefined)
  setDir("D:\\example\\另一个工程")
  await waitFor(() => !!document.querySelector('[data-slot="html-preview-empty"]'))
  expect(recentNames()).toEqual(["kept.html"])

  // 回到原目录：项目项恢复，点最近项直接重开，不需要重新选工程。
  setDir(directory)
  await waitFor(() => recentNames().includes("page.html"))
  const before = requests.filter((url) => url.pathname === "/file/content").length
  document.querySelector<HTMLButtonElement>('[data-action="html-preview-recent"][data-path="site/page.html"]')!.click()
  await waitFor(() => frame()?.getAttribute("srcdoc")?.includes("site/page.html"))
  expect(requests.filter((url) => url.pathname === "/file/content").length).toBe(before + 1)
})

function toolPart(filepath: string, status: "completed" | "running" = "completed", tool = "write"): ToolPart {
  const base = {
    id: "prt_1",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "tool" as const,
    callID: "call_1",
    tool,
  }
  if (status === "running") {
    return { ...base, state: { status: "running", input: {}, time: { start: 0 } } } as ToolPart
  }
  return {
    ...base,
    state: {
      status: "completed",
      input: {},
      output: "",
      title: "",
      metadata: { filepath },
      time: { start: 0, end: 1 },
    },
  }
}

test("toolHtmlPreviewTarget only accepts completed absolute writes inside the exact project directory", () => {
  expect(toolHtmlPreviewTarget(directory, toolPart(`${directory}\\site\\index.html`))).toEqual({
    source: "project",
    path: "site/index.html",
  })
  expect(toolHtmlPreviewTarget(directory, toolPart(`${directory}\\docs\\README.htm`, "completed", "edit"))).toEqual({
    source: "project",
    path: "docs/README.htm",
  })

  // 外部目录、同名前缀、相对路径、运行中、非 HTML 与空目录一律不返回目标。
  expect(toolHtmlPreviewTarget(directory, toolPart("D:\\example\\工程2\\page.html"))).toBeUndefined()
  expect(toolHtmlPreviewTarget(directory, toolPart("D:\\example\\其他\\page.html"))).toBeUndefined()
  expect(toolHtmlPreviewTarget(directory, toolPart(`${directory}\\..\\other\\page.html`))).toBeUndefined()
  expect(toolHtmlPreviewTarget(directory, toolPart(`${directory}\\notes.md`))).toBeUndefined()
  expect(toolHtmlPreviewTarget(directory, toolPart(`${directory}\\page.html`, "running"))).toBeUndefined()
  expect(toolHtmlPreviewTarget(directory, toolPart("site/index.html"))).toBeUndefined()
  expect(toolHtmlPreviewTarget("", toolPart(`${directory}\\page.html`))).toBeUndefined()
  expect(toolHtmlPreviewTarget(directory, toolPart(`${directory}\\page.html`, "completed", "unrelated"))).toBeUndefined()

  expect(toolHtmlPreviewTarget("/home/user/proj", toolPart("/home/user/proj/site/page.htm"))).toEqual({
    source: "project",
    path: "site/page.htm",
  })
  expect(toolHtmlPreviewTarget("D:\\Example\\Proj", toolPart("d:\\example\\proj\\Page.HTML"))).toEqual({
    source: "project",
    path: "Page.HTML",
  })
})

test("patch artifacts follow final file paths and omit deleted or out-of-project pages", () => {
  const part = toolPart("", "completed", "apply_patch")
  if (part.state.status !== "completed") throw Error("expected a completed patch")
  part.state.metadata = { files: [
    { type: "add", filePath: `${directory}/new.html` },
    { type: "move", filePath: `${directory}/old.html`, movePath: `${directory}/final.htm` },
    { type: "delete", filePath: `${directory}/gone.html` },
    { type: "update", filePath: "D:/elsewhere/other.html" },
  ] }
  expect(toolHtmlPreviewTargets(directory, part).map((target) => target.path)).toEqual(["new.html", "final.htm"])
})
