import { afterEach, expect, spyOn, test, vi } from "bun:test"
import type { Message, OpencodeClient, Part } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import * as realFeed from "./session-feed"
import type { SessionFeed, SessionFeedRow } from "./session-feed"
import { SessionReader } from "./session-reader"
import { WorkspaceInspector, WorkspaceSplit } from "./workspace-split"
import type { TurnDeliverable } from "./turn-deliverables"
import { localImageTarget, previewTargetFromLink } from "./deliverable-preview-target"
import { TurnDeliverablesPanel } from "./turn-deliverables-panel"

const cleanups: Array<() => void> = []

function file(path: string, kind: TurnDeliverable["kind"] = "file"): TurnDeliverable {
  return { path, kind, change: "created", messageID: "msg_assistant", partID: `part_${path}` }
}

function mount(props: Parameters<typeof TurnDeliverablesPanel>[0]) {
  const root = document.createElement("div")
  document.body.append(root)
  cleanups.push(render(() => <TurnDeliverablesPanel {...props} />, root))
  return root
}

function stubOpenPath(openPath: (path: string) => Promise<void>) {
  Object.defineProperty(window, "api", {
    configurable: true,
    value: { openPath },
  })
}

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  delete (window as unknown as { api?: unknown }).api
})

test("arrows navigate the sampled previews while showing their source page numbers", () => {
  const output = file("slides.pptx", "document")
  output.delivery = { attachment: false, external: false, bytes: 1400, modified: 1,
    pages: [1, 8, 13, 24, 36].map((number) => ({ number, path: number + ".png" })) }
  const root = mount({ files: [output], directory: "/work", onSource: () => {} })
  const press = (node: Element) => node.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
  const position = () => root.querySelector("[data-slot=office-preview-position]")?.textContent
  press(root.querySelector("article")!)
  expect(position()).toContain("2 / 5 · Page 8")
  const input = root.querySelector("input")!
  expect(input.type).toBe("text")
  expect(input.inputMode).toBe("numeric")
  expect(root.querySelector(".gui-v2-preview-source")?.textContent).toBe("Page 8")
  press(input)
  expect(position()).toContain("2 / 5")
  input.value = "5"
  input.dispatchEvent(new Event("change", { bubbles: true }))
  expect(position()).toContain("5 / 5 · Page 36")
  const key = (key: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
  key("ArrowUp")
  expect(input.value).toBe("5")
  key("ArrowDown")
  expect(input.value).toBe("4")
  for (const invalid of ["", "0", "6", "1.5", "1e0"]) {
    input.value = invalid
    key("Enter")
    expect(input.value).toBe("4")
  }
  input.value = "3"
  key("Escape")
  expect(input.value).toBe("4")
  input.value = "3"
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }))
  expect(position()).toContain("4 / 5")
  key("Enter")
  expect(position()).toContain("3 / 5 · Page 13")
})

test("renders nothing for an empty turn", () => {
  const root = mount({ files: [], directory: "D:\\work", onSource: () => {} })
  expect(root.querySelector('[data-component="turn-deliverables"]')).toBeNull()
})

test("a single file uses the compact card and opens through the system fallback", () => {
  const openPath = vi.fn(async () => {})
  stubOpenPath(openPath)
  const source = vi.fn()
  const item = file("docs/brief.md", "document")
  const root = mount({ files: [item], directory: "D:\\work", onSource: source })

  const card = root.querySelector('[data-component="turn-deliverables"]')
  expect(card?.hasAttribute("data-single")).toBe(true)
  expect(root.querySelector(".gui-v2-turn-deliverable-compact")).not.toBeNull()
  expect(root.querySelector('[data-slot="deliverable-grid"]')).toBeNull()
  expect(root.textContent).toContain("brief.md")
  expect(root.textContent).toContain("Created")

  root.querySelector<HTMLButtonElement>('[data-action="open-deliverable"]')!.click()
  expect(openPath).toHaveBeenCalledWith("D:\\work\\docs\\brief.md")

  root.querySelector<HTMLButtonElement>('[data-action="deliverable-source"]')!.click()
  expect(source).toHaveBeenCalledWith(item)
})

test("source code is viewed in-app, without changing the system-open behavior of binary formats", () => {
  const openPath = vi.fn(async () => {})
  stubOpenPath(openPath)
  const onViewFile = vi.fn()
  const root = mount({
    files: [file("src/panel.tsx"), file("docs/brief.pdf", "document")],
    directory: "D:/work",
    onViewFile,
    onSource: () => {},
  })
  const [code, pdf] = root.querySelectorAll<HTMLButtonElement>('[data-action="open-deliverable"]')
  expect(code?.getAttribute("aria-label")).toBe("View src/panel.tsx")
  code?.click()
  expect(onViewFile).toHaveBeenCalledWith("src/panel.tsx")
  expect(openPath).not.toHaveBeenCalled()
  pdf?.click()
  expect(openPath).toHaveBeenCalledTimes(1)
})

test("an HTML file opens in the workspace inspector instead of the system", () => {
  const openPath = vi.fn(async () => {})
  stubOpenPath(openPath)
  const onOpenHtml = vi.fn()
  const page = file("site/index.html", "page")
  const root = mount({ files: [page], directory: "/work", onOpenHtml, onSource: () => {} })

  root.querySelector<HTMLButtonElement>('[data-action="open-deliverable"]')!.click()
  expect(onOpenHtml).toHaveBeenCalledWith({ source: "project", path: "site/index.html" })
  expect(openPath).not.toHaveBeenCalled()
})

test("an HTML file without an inspector still opens through the system", () => {
  const openPath = vi.fn(async () => {})
  stubOpenPath(openPath)
  const root = mount({ files: [file("site/index.html", "page")], directory: "/work", onSource: () => {} })

  root.querySelector<HTMLButtonElement>('[data-action="open-deliverable"]')!.click()
  expect(openPath).toHaveBeenCalledWith("/work/site/index.html")
})

const readerDirectory = "D:/gui-v2-deliverables-test"
const readerSession = "ses_deliverables_test"

function readerFeed(): SessionFeed {
  const info = (id: string, role: "user" | "assistant", extra: Record<string, unknown> = {}) =>
    ({
      id,
      sessionID: readerSession,
      role,
      time: { created: 1, ...(role === "assistant" ? { completed: 2 } : {}) },
      ...extra,
    }) as unknown as Message
  const write: Part = {
    id: "part_write",
    sessionID: readerSession,
    messageID: "msg_assistant",
    type: "tool",
    callID: "call_write",
    tool: "write",
    state: {
      status: "completed",
      input: { filePath: `${readerDirectory}/site/index.html` },
      output: "",
      title: "write",
      metadata: { filepath: `${readerDirectory}/site/index.html`, exists: false },
      time: { start: 1, end: 2 },
    },
  } as unknown as Part
  const rows: SessionFeedRow[] = [
    { info: info("msg_user", "user"), parts: [] },
    { info: info("msg_assistant", "assistant", { parentID: "msg_user", finish: "stop" }), parts: [write] },
  ]
  return {
    rows,
    status: "ready",
    more: false,
    loadingOlder: false,
    newer: false,
    lastError: undefined,
    loadOlder: async () => {},
    loadLatest: async () => {},
    loadAround: async () => false,
    retry: () => {},
    subscribe: () => () => {},
  }
}

function readerClient() {
  return {
    session: {
      status: async () => ({ data: {} }),
      messageVersions: async () => ({ data: [] }),
    },
    permission: { list: async () => ({ data: [] }) },
    question: { list: async () => ({ data: [] }) },
    command: { list: async () => ({ data: [] }) },
    config: { providers: async () => ({ data: { providers: [] } }) },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
}

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test("the reader routes HTML deliverables to the inspector and highlights the source tool", async () => {
  const html = vi.fn()
  const child = vi.fn()
  const root = document.createElement("div")
  document.body.append(root)
  using feedFactory = spyOn(realFeed, "createSessionFeed").mockImplementationOnce(() => readerFeed())
  cleanups.push(
    render(
      () => (
        <WorkspaceInspector.Provider value={{ html, child, flight: () => {} }}>
          <SessionReader
            client={readerClient()}
            directory={readerDirectory}
            sessionID={readerSession}
            serverKey="desktop:local"
            mode="code"
          />
        </WorkspaceInspector.Provider>
      ),
      root,
    ),
  )

  await waitFor(() => !!root.querySelector('[data-action="open-deliverable"]'), "deliverable card")
  root.querySelector<HTMLButtonElement>('[data-action="open-deliverable"]')!.click()
  expect(html).toHaveBeenCalledWith(readerDirectory, { source: "project", path: "site/index.html" })

  root.querySelector<HTMLButtonElement>('[data-action="deliverable-source"]')!.click()
  await waitFor(() => !!root.querySelector('[data-slot="tool"][data-search-target]'), "source tool highlighted")
})

test("multiple files show 4 cards, then 8 more per step", () => {
  const files = Array.from({ length: 13 }, (_, index) => file(`out/file-${index}.ts`))
  const root = mount({ files, directory: "/work", onSource: () => {} })

  const cards = () => root.querySelectorAll('[data-slot="deliverable-grid"] article').length
  expect(cards()).toBe(4)
  root.querySelector<HTMLButtonElement>('[data-action="deliverable-more"]')!.click()
  expect(cards()).toBe(12)
  root.querySelector<HTMLButtonElement>('[data-action="deliverable-more"]')!.click()
  expect(cards()).toBe(13)
  root.querySelector<HTMLButtonElement>('[data-action="deliverable-less"]')!.click()
  expect(cards()).toBe(4)
})


test("a failed system open is reported instead of silently swallowed", async () => {
 stubOpenPath(async () => {
   throw new Error("no handler")
 })
 const root = mount({ files: [file("docs/brief.md", "document")], directory: "D:\\work", onSource: () => {} })

 root.querySelector<HTMLButtonElement>('[data-action="open-deliverable"]')!.click()
 await waitFor(
   () => root.querySelector('[role="alert"]')?.textContent?.includes("Could not open") === true,
   "open failure",
 )
})

test("without a desktop host the action copies the path and reports success", async () => {
 const writeText = vi.fn(async () => {})
 Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
 const root = mount({ files: [file("docs/brief.md", "document")], directory: "/work", onSource: () => {} })

  expect(root.textContent).toContain("Copy path")
  root.querySelector<HTMLButtonElement>('[data-action="open-deliverable"]')!.click()
  await waitFor(() => !!root.querySelector('[data-kind="copied"]'), "copied feedback")
  expect(writeText.mock.calls.length).toBe(1)
  expect(root.querySelector('[data-kind="copied"]')?.textContent).toContain("Path copied")
})

test("assistant links only preview supported files within this workspace", () => {
  const dir = "D:/work"
  expect(previewTargetFromLink(dir, "./.redcode/temp/merge-msg-dev.txt")).toEqual({
    kind: "file", path: ".redcode/temp/merge-msg-dev.txt",
  })
  expect(previewTargetFromLink(dir, "docs/Release%20Notes.MD#heading")).toEqual({
    kind: "file", path: "docs/Release Notes.MD",
  })
  expect(previewTargetFromLink(dir, "./site/demo.html")).toEqual({
    kind: "html", target: { source: "project", path: "site/demo.html" },
  })
  for (const href of ["../outside.txt", "%2e%2e/outside.txt", "%5coutside.txt", "https://example.com/report.md",
    "/private.png", "file:///D:/work/private.txt", "D:/other/note.txt", "#heading", "bad%ZZ.txt", "out.zip"]) {
    expect(previewTargetFromLink(dir, href)).toBeUndefined()
  }
})

test("drive image links use registered roots, not a sibling prefix or a directory chosen by the message", () => {
  const project = { id: "art", title: "Art", detail: "", directory: "F:\\Game\\Art", sandboxes: ["G:/sandbox"] }
  const projects = [project, { ...project, id: "global", directory: "F:/" }]
  const target = (href: string) => localImageTarget(readerDirectory, href, projects)
  expect(target("f:/game/ART/docs/sky%20rain.webp#preview")).toEqual({
    kind: "file", directory: project.directory, path: "docs/sky rain.webp", absolute: "f:\\game\\ART\\docs\\sky rain.webp",
  })
  expect(target("G:%5Csandbox%5C图.png")).toMatchObject({ kind: "file", directory: "G:/sandbox", path: "图.png" })
  expect(target("F:/Game/Artist/sky.png")).toEqual({ kind: "reveal", absolute: "F:\\Game\\Artist\\sky.png" })
  for (const href of ["F://host/p.png", "F:/Game/Art/%2e%2e/p.png", "F:/bad%zz.png", "F:/nul%00.png",
    "F:/test.exe:stream.png", "F:/test.exe", "file:///F:/image.png", "//host/image.png", "https://example.org/p.png"]) {
    expect(target(href)).toBeUndefined()
  }
})

test("unknown drive images reveal the file only on click and report failed reveals", async () => {
  const feed = readerFeed()
  feed.rows[1]!.parts = [{
    type: "text", id: "part_drive", sessionID: readerSession, messageID: "msg_assistant",
    text: "![image](E:/elsewhere/sky%20rain.webp)\n\n[missing](E:/elsewhere/gone.png)\n\n[project](./image.png)",
  }]
  using feedFactory = spyOn(realFeed, "createSessionFeed").mockImplementationOnce(() => feed)
  const revealPath = vi.fn(async (path: string) => {
    if (path.endsWith("gone.png")) throw new Error("missing")
  })
  const client = readerClient()
  Object.assign(client, { file: { read: async () => ({ data: { type: "binary", content: "" } }) } })
  const root = document.createElement("div")
  document.body.append(root)
  cleanups.push(render(() => (
    <WorkspaceSplit client={client} serverKey="desktop:local" scope={readerSession} preserve={(fn) => fn()} revealPath={revealPath}>
      <SessionReader client={client} directory={readerDirectory} sessionID={readerSession} serverKey="desktop:local" mode="code" />
    </WorkspaceSplit>
  ), root))
  const links = () => root.querySelectorAll<HTMLAnchorElement>("[data-markdown] a[data-local-image]")
  await waitFor(() => links().length === 2, "drive image links")
  expect(revealPath).not.toHaveBeenCalled()
  links()[0]!.click()
  expect(revealPath).toHaveBeenCalledWith("E:\\elsewhere\\sky rain.webp")
  expect(root.querySelector('[data-component="workspace-file-preview"]')).toBeNull()
  links()[1]!.click()
  await waitFor(() => !!root.querySelector('[data-markdown] [role="alert"]')?.textContent?.includes("gone.png"), "reveal error")
  root.querySelector<HTMLAnchorElement>('[data-markdown] a[href="./image.png"]')!.click()
  expect(root.querySelector('[data-markdown] [role="alert"]')).toBeNull()
  expect(root.querySelector('[data-component="workspace-file-preview"]')).not.toBeNull()
})
