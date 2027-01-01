import { expect, test } from "bun:test"
import type { Message, OpencodeClient, Part, ToolPart } from "@redcode-ai/sdk/v2/client"
import { MarkedProvider, useMarked } from "@redcode-ai/ui/context/marked"
import { createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import type { SessionFeedRow } from "./session-feed"
import { SessionMessageContent } from "./session-content"
import { selectionMarkdown } from "./selection-markdown"
import { computerDetail, computerFrame, previousComputerPart } from "./computer-record"
import { messageFileTarget, replyLinks, workspaceFileLinks } from "./deliverable-preview-target"
import { WorkspaceInspector } from "./workspace-inspector"
import { setWorkspaceProfile, workspaceProfile } from "./workspace-settings-profile"

const directory = "D:/gui-v2-content-test"
const sessionID = "ses_content_test"

function base(id: string, role: "user" | "assistant", extra: Record<string, unknown> = {}): Message {
  return {
    id, sessionID, role,
    time: role === "assistant" ? { created: 1, completed: 2 } : { created: 1 },
    ...extra,
  } as unknown as Message
}

function textPart(messageID: string, id: string, text: string): Part {
  return { id, sessionID, messageID, type: "text", text }
}

function row(info: Message, parts: Part[]): SessionFeedRow {
  return { info, parts }
}

const emptyClient = () => ({}) as OpencodeClient

type Mounted = {
  root: HTMLDivElement
  dispose: () => void
  setRow: (next: SessionFeedRow) => void
}

function mount(initial: SessionFeedRow, client: OpencodeClient = emptyClient(), inspector?: typeof WorkspaceInspector.defaultValue): Mounted {
  const root = document.createElement("div")
  document.body.append(root)
  const [current, setCurrent] = createSignal(initial)
  const dispose = render(
    () => (
      <MarkedProvider deferMedia workspaceImageLinks>
        <WorkspaceInspector.Provider value={inspector}>
          <SessionMessageContent row={current()} client={client} directory={directory} sessionID={sessionID} />
        </WorkspaceInspector.Provider>
      </MarkedProvider>
    ),
    root,
  )
  return { root, dispose, setRow: setCurrent }
}

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test("a compaction marker needs its own commit receipt, and errors survive later compactions", () => {
  const root = document.createElement("div")
  const marker = { type: "compaction", auto: true, messageID: "u", sessionID, id: "p" } as const
  const [part, setPart] = createSignal<Part>(marker)
  const [summary, setSummary] = createSignal(base("s", "assistant", { parentID: "u", summary: true, time: { created: 2 } }))
  const [start, setStart] = createSignal<number | undefined>(2)
  const user = () => row(base("u", "user"), [part()])
  const dispose = render(() => <SessionMessageContent
    row={user()} rows={[user(), row(summary(), [])]} compactingSince={start()}
    client={emptyClient()} directory={directory} sessionID={sessionID}
  />, root)
  const label = () => root.querySelector('[data-slot="compaction"]')?.textContent
  try {
    expect(label()).toMatch(/Compacting context|正在压缩上下文/)
    const done = { parentID: "u", summary: true, time: { created: 2, completed: 3 } }
    setSummary(base("s", "assistant", done))
    expect(label()).toMatch(/Validating|正在校验/)
    setSummary(base("s", "assistant", { ...done, error: { name: "APIError" } }))
    setStart(4)
    expect(label()).toMatch(/failed|失败/)
    setSummary(base("s", "assistant", { ...done, error: { name: "MessageAbortedError" } }))
    expect(label()).toMatch(/cancelled|已取消/)
    setSummary(base("s", "assistant", done))
    setStart(undefined)
    expect(label()).toMatch(/incomplete|未完成/)
    setPart({ ...marker, tokens_after: 0 })
    expect(label()).toMatch(/Context compacted|上下文已压缩/)
  } finally {
    dispose()
  }
})

test("only the user's trusted recorded turn has a lazy audio player, not arbitrary WAV files", () => {
  const messageID = "msg_voice"
  const info = base(messageID, "user")
  const recording = {
    type: "file" as const, id: "prt_audio", sessionID, messageID, filename: "voice.wav", mime: "audio/wav",
    url: "data:audio/wav;base64," + "A".repeat(42724), metadata: { voice: "confirmed" },
  }
  const view = mount(row(info, [recording]))
  const player = () => view.root.querySelector("audio[data-slot=voice-player]")
  try {
    expect(player()?.getAttribute("src")).toBeNull()
    expect(view.root.querySelector('[data-action="voice-play"]')?.textContent).toContain("0:01")
    for (const part of [
      { ...recording, metadata: undefined },
      { ...recording, metadata: { voice: "confirmed", trust: "untrusted" } },
      { ...recording, sessionID: "another" },
      { ...recording, url: "https://example.invalid/track.wav" },
    ]) {
      view.setRow(row(info, [part]))
      expect(player()).toBeNull()
    }
    view.setRow(row(base(messageID, "assistant"), [recording]))
    expect(player()).toBeNull()
  } finally {
    view.dispose()
  }
})

test("assistant text renders sanitized markdown, fenced code and its copy control", async () => {
  const source = "## Heading\n\nA **finished** paragraph with a [link](https://example.com).\n\n```js\nconst a = 1\n```"
  const view = mount(row(base("msg_md", "assistant"), [textPart("msg_md", "prt_md", source)]))
  try {
    // 旧阅读器的同步契约：首帧（解析完成前）就能读到正文纯文本。
    expect(view.root.textContent).toContain("finished")
    await waitFor(() => !!view.root.querySelector("strong"), "markdown parsed")
    expect(view.root.textContent).toContain("Heading")
    expect(view.root.querySelector("strong")?.textContent).toBe("finished")
    const link = view.root.querySelector<HTMLAnchorElement>("a.external-link")
    expect(link).not.toBeNull()
    expect(link!.getAttribute("href")).toContain("example.com")
    expect(link!.getAttribute("target")).toBe("_blank")
    expect(link!.getAttribute("rel")).toContain("noopener")
    expect(view.root.querySelector('[data-component="markdown-code"] code')?.textContent).toContain("const a = 1")
    expect(view.root.querySelector('[data-slot="markdown-copy-button"]')).not.toBeNull()
    expect(view.root.querySelectorAll("img").length).toBe(0)
    // 旧阅读器测试的契约：正文 class 仍然是 .session-reader-text。
    expect(view.root.querySelector(".session-reader-text")).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("copying a range from rendered assistant prose keeps only the selected Markdown", async () => {
  const source = "intro [docs](guide.md) tail\n\n- first\n- `second`\n\n| A | B |\n| --- | --- |\n| one | two |\n\noutside"
  const view = mount(row(base("msg_selection", "assistant"), [textPart("msg_selection", "prt_selection", source)]))
  try {
    await waitFor(() => !!view.root.querySelector("td"), "rendered table")
    const range = document.createRange()
    range.setStart(view.root.querySelector("a")!.firstChild!, 1)
    range.setEnd(view.root.querySelector("td")!.firstChild!, 2)
    expect(selectionMarkdown(range)).toBe("[ocs](guide.md) tail\n\n- first\n- `second`\n\n| A | B |\n| --- | --- |\n| on |  |")
  } finally {
    view.dispose()
  }
})

test("assistant executable links require confirmation of the actual workspace path", async () => {
  for (const href of ["../x.exe", "%2e%2e%5cx.exe", "//host/x.exe", "C:/x.exe", "https://host/x.exe", "a.exe?x"]) {
    expect(messageFileTarget(directory, href)).toBeUndefined()
  }
  expect(messageFileTarget(directory, "./dist/My%20Video.EXE")).toEqual({ kind: "run", path: "dist/My Video.EXE" })
  expect(messageFileTarget(directory, "a.cmd")?.kind).toBe("file")
  const host: NonNullable<typeof WorkspaceInspector.defaultValue> = { html() {}, child() {} }
  const view = mount(row(base("exe", "assistant"), [textPart("exe", "exe-link", "[打开新版 RedVideo.exe](dist/RedVideo.exe)")]), emptyClient(), host)
  const opened: string[] = []
  const path = "D:\\gui-v2-content-test\\dist\\RedVideo.exe"
  try {
    await waitFor(() => !!view.root.querySelector("a"), "executable link")
    const link = view.root.querySelector("a")!
    const click = () => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    host.openPath = async (value) => { opened.push(value) }
    const dialog = () => view.root.querySelector<HTMLDialogElement>('dialog[role="alertdialog"]')
    const confirm = () => dialog()!.querySelector<HTMLButtonElement>('[data-action="confirm-run-file"]')!.click()
    expect(click()).toBe(false)
    expect(dialog()?.querySelector("h2")?.textContent).toContain("RedVideo.exe")
    expect(dialog()?.querySelector("bdi")?.textContent).toBe(path)
    expect(opened).toEqual([])
    dialog()!.querySelector<HTMLButtonElement>('[data-action="cancel-run-file"]')!.click()
    expect(dialog()).toBeNull()
    click()
    dialog()!.dispatchEvent(new Event("cancel", { cancelable: true }))
    expect(dialog()).toBeNull()
    expect(opened).toEqual([])
    click()
    confirm()
    expect(dialog()).toBeNull()
    expect(opened).toEqual([path])
    host.openPath = async () => { throw new Error("missing") }
    click()
    confirm()
    await waitFor(() => !!view.root.querySelector('[role="alert"]')?.textContent?.includes(path), "launch failure")
    delete host.openPath
    click()
    expect(view.root.querySelector('[role="alert"]')?.textContent).toContain(path)
  } finally {
    view.dispose()
  }
})

test("message links route documents, source lines and unknown files without launching scripts", async () => {
  const source = "[PDF](D:/gui-v2-content-test/a%20b.pdf) [source](src/app.ts:42) [link](a.lnk) [folder](dist/) [outside](../x.exe)"
  const actions: string[] = []
  const view = mount(row(base("links", "assistant"), [textPart("links", "paths", source)]), emptyClient(), {
    html() {}, child() {},
    file: (_, path, line) => actions.push(`${path}:${line}`),
    openPath: async (path) => { actions.push(`open ${path}`) },
    revealPath: async (path) => { actions.push(`show ${path}`) },
  })
  try {
    await waitFor(() => view.root.querySelectorAll("a").length === 5, "local links")
    for (const link of view.root.querySelectorAll("a")) link.click()
    expect(actions).toEqual(["open D:\\gui-v2-content-test\\a b.pdf", "src/app.ts:42", "show D:\\gui-v2-content-test\\a.lnk", "show D:\\gui-v2-content-test\\dist"])
    expect(view.root.querySelector('[role="alert"]')?.textContent).toContain("../x.exe")
  } finally {
    view.dispose()
  }
})

test("quoted file links stay clickable without becoming deliveries or changing code examples", async () => {
  const source = [
    `> [Report](file:///${directory}/a%20b.pdf)`,
    "> [Preview]",
    `> (file:///${directory}/preview.png)`,
    "",
    `[Document](file:///${directory}/real.docx)`,
  ].join("\n")
  const opened: string[] = []
  const view = mount(row(base("quotes", "assistant"), [textPart("quotes", "quoted", source)]), emptyClient(), {
    html() {}, child() {},
    openPath: async (path) => { opened.push(path) },
    file: (_, path) => opened.push(path),
  })
  try {
    await waitFor(() => !!view.root.querySelector("a"), "document link")
    const links = [...view.root.querySelectorAll<HTMLAnchorElement>("a")]
    expect(links.map((link) => link.textContent)).toEqual(["Report", "Preview", "Document"])
    const example = ["> ```md", `> [Example](file:///${directory}/example.pdf)`, "> ```"].join("\n")
    expect(workspaceFileLinks(directory, example)).toBe(example)
    expect([...replyLinks(directory, source)].map((link) => link.path)).toEqual(["real.docx"])
    expect(opened).toBeEmpty()
    for (const link of links.slice(0, 2)) link.click()
    expect(opened).toEqual(["D:\\gui-v2-content-test\\a b.pdf", "preview.png"])
  } finally {
    view.dispose()
  }
})

test("fragment links scroll within their own message or show a missing target", async () => {
  const source = "[跳转](#build-notes) [失效](#missing)\n\n## Build Notes"
  const view = mount(row(base("toc", "assistant"), [textPart("toc", "toc-content", source)]))
  try {
    await waitFor(() => !!view.root.querySelector("h2"), "message heading")
    let scrolled = false
    view.root.querySelector("h2")!.scrollIntoView = () => { scrolled = true }
    const links = view.root.querySelectorAll("a")
    links[0]!.click()
    expect(scrolled).toBe(true)
    links[1]!.click()
    expect(view.root.querySelector('[role="alert"]')?.textContent).toContain("#missing")
  } finally {
    view.dispose()
  }
})

test("remote images and raw html never load; a click opens the deferred preview", async () => {
  const source = '![pixel](https://tracker.example/p.png?x=1)\n\n<img src="https://tracker.example/raw.png">'
  const view = mount(row(base("msg_img", "assistant"), [textPart("msg_img", "prt_img", source)]))
  try {
    await waitFor(() => !!view.root.querySelector("a[data-image-preview]"), "image reference")
    expect(view.root.querySelectorAll("img").length).toBe(0)
    expect(view.root.textContent).toContain('<img src="https://tracker.example/raw.png">')

    const anchor = view.root.querySelector<HTMLAnchorElement>("a[data-image-preview]")!
    expect(anchor.textContent).toBe("pixel")
    expect(anchor.getAttribute("data-image-alt")).toBe("pixel")
    expect(anchor.getAttribute("href")).toBe("https://tracker.example/p.png?x=1")

    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    await waitFor(() => !!view.root.querySelector('[data-slot="image-preview"] img'), "preview image")
    const image = view.root.querySelector<HTMLImageElement>('[data-slot="image-preview"] img')!
    expect(image.getAttribute("src")).toBe("https://tracker.example/p.png?x=1")
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer")
    expect(image.getAttribute("loading")).toBe("lazy")

    ;(view.root.querySelector(".session-content-preview-close") as HTMLButtonElement).click()
    expect(view.root.querySelector('[data-slot="image-preview"]')).toBeNull()
  } finally {
    view.dispose()
  }
})

test("the user's current avatar and name update in place and open the profile settings directly", () => {
  const saved = workspaceProfile.data()
  const view = mount(row(base("me", "user"), [textPart("me", "text", "Keep this text")]))
  const text = view.root.querySelector('[data-slot="text"]')
  let section: string | undefined
  const listen = (e: Event) => {
    section = (e as CustomEvent).detail.section
  }
  window.addEventListener("gui-v2:settings", listen)
  try {
    const avatar = "data:image/png;base64,AA=="
    setWorkspaceProfile({ displayName: "山", avatar })
    expect(view.root.querySelector(".session-reader-role")?.textContent).toBe("山")
    expect(view.root.querySelector('[data-slot="avatar-image"]')?.getAttribute("src")).toBe(avatar)
    view.root.querySelector<HTMLButtonElement>('[data-action="edit-user-profile"]')!.click()
    expect(section).toBe("general")
    setWorkspaceProfile({ displayName: "山", avatar: "" })
    expect(view.root.querySelector('[data-slot="avatar-image"]')).toBeNull()
    expect(view.root.querySelector('[data-slot="text"]') === text).toBe(true)
  } finally {
    view.dispose()
    setWorkspaceProfile(saved)
    window.removeEventListener("gui-v2:settings", listen)
  }
})

test("user text stays literal and assistant rows show the recorded usage beside the role label", async () => {
  const view = mount(row(base("msg_literal", "user"), [textPart("msg_literal", "prt_literal", "**literal**")]))
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(view.root.querySelector("strong")).toBeNull()
    expect(view.root.querySelector(".session-reader-text")?.textContent).toBe("**literal**")
    const article = view.root.querySelector<HTMLElement>('[data-slot="row"]')!
    expect(article.dataset.rowId).toBe("msg_literal")
    expect(article.dataset.role).toBe("user")
    expect(article.querySelector(".session-reader-role")?.textContent).toBe("You")
    expect(view.root.querySelector('[data-slot="turn-usage"]')).toBeNull()
  } finally {
    view.dispose()
  }

  const usage = mount(
    row(
      base("msg_usage", "assistant", {
        modelID: "gpt-x", providerID: "prov", variant: "high",
        tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 90, miss: 10, write: 0 } },
      }),
      [textPart("msg_usage", "prt_usage", "usage row")],
    ),
  )
  try {
    const details = usage.root.querySelector<HTMLElement>('[data-slot="turn-usage"]')!
    expect(details).not.toBeNull()
    expect(details.textContent).toContain("gpt-x")
    expect(details.textContent).toContain("high")
    expect(details.textContent).toContain("90")
  } finally {
    usage.dispose()
  }
})

test("assistant usage shows the catalog model name while details keep the recorded ID", async () => {
  const catalogClient = {
    config: {
      providers: async () => ({
        data: {
          providers: [{ id: "prov", name: "Prov", models: { "hy4-flash": { id: "hy4-flash", name: "Hy4.1 flash" } } }],
        },
      }),
    },
  } as unknown as OpencodeClient
  const view = mount(
    row(
      base("msg_catalog_name", "assistant", {
        modelID: "hy4-flash", providerID: "prov", variant: "high",
        tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 90, miss: 10, write: 0 } },
      }),
      [textPart("msg_catalog_name", "prt_catalog_name", "usage name")],
    ),
    catalogClient,
  )
  try {
    await waitFor(
      () => view.root.querySelector('[data-slot="turn-usage"] summary')?.textContent?.includes("Hy4.1 flash") ?? false,
      "catalog display name",
    )
    const details = view.root.querySelector<HTMLElement>('[data-slot="turn-usage"]')!
    expect(details.querySelector("summary")?.textContent).toContain("Hy4.1 flash")
    expect(details.querySelector("summary")?.textContent).toContain("high")
    expect(details.querySelector("div")?.textContent).toContain("prov / hy4-flash")
  } finally {
    view.dispose()
  }
})

test("reasoning and tool bodies stay collapsed until expanded", async () => {
  const parts: Part[] = [
    {
      id: "prt_reason", sessionID, messageID: "msg_fold", type: "reasoning",
      text: "REASONING_BODY", time: { start: 1 },
    } as Part,
    {
      id: "prt_tool", sessionID, messageID: "msg_fold", type: "tool",
      callID: "call_1", tool: "bash",
      state: {
        status: "completed", input: { command: "echo hi" }, output: "HEAVY_OUTPUT", title: "echo hi",
        metadata: {}, time: { start: 1, end: 2 },
      },
    } as ToolPart,
  ]
  const view = mount(row(base("msg_fold", "assistant"), parts))
  try {
    expect(view.root.textContent).not.toContain("REASONING_BODY")
    expect(view.root.textContent).not.toContain("HEAVY_OUTPUT")

    ;(view.root.querySelector('[data-slot="tool"] .session-reader-toggle') as HTMLButtonElement).click()
    // 与 session-reader.test 相同的时序：一次微任务后折叠正文必须可读。
    await Promise.resolve()
    expect(view.root.querySelector('[data-slot="tool-output"]')?.textContent).toBe("HEAVY_OUTPUT")

    ;(view.root.querySelector('[data-slot="reasoning"] .session-reader-toggle') as HTMLButtonElement).click()
    await Promise.resolve()
    expect(view.root.querySelector('[data-slot="reasoning"]')?.textContent).toContain("REASONING_BODY")
  } finally {
    view.dispose()
  }
})

function receipts(...tools: string[]) {
  return tools.map((tool, i) => ({
    callID: `call:rc${i + 1}`, tool, started: true, state: "completed", effect: "read",
  }))
}

function program(children: unknown[], metadata: Record<string, unknown> = {}) {
  return {
    id: "prt_nested", sessionID, messageID: "msg_nested", type: "tool", callID: "call", tool: "run_code",
    state: {
      status: "completed", input: { description: "Inspect files" }, title: "run_code: Inspect files",
      time: { start: 1, end: 2 }, output: "PROGRAM_OUTPUT",
      metadata: { calls: children.length, truncated: false, nestedCalls: { parent: "call", children }, ...metadata },
    },
  } satisfies ToolPart
}

test("run_code summarizes only final, homogeneous built-in receipts and keeps the original card", async () => {
  const info = base("msg_nested", "assistant")
  const reads = program(receipts("read", "read", "read", "read", "read", "read"))
  const view = mount(row(info, [{
    ...reads, state: { status: "running", input: {}, time: { start: 1 }, metadata: reads.state.metadata },
  }]))
  const count = () => view.root.querySelector('[data-slot="nested-count"]')?.textContent
  try {
    expect(count()).not.toContain("×")
    view.setRow(row(info, [program(receipts("grep", "glob"))]))
    expect(count()).toMatch(/^(Search|搜索) × 2$/)
    view.setRow(row(info, [reads]))
    expect(count()).toMatch(/^(Read|读取) × 6$/)
    expect(view.root.querySelector(".session-reader-tool-name")?.textContent).toBe("run_code")
    expect(view.root.querySelector(".session-reader-tool-title")?.textContent).toBe("run_code: Inspect files")
    expect(view.root.querySelector('[data-slot="nested-call"]')).toBeNull()
    expect(view.root.textContent).not.toContain("PROGRAM_OUTPUT")
    expandTool(view.root)
    await Promise.resolve()
    expect(view.root.querySelectorAll('[data-slot="nested-call"]')).toHaveLength(6)
    expect(view.root.querySelector('[data-slot="tool-output"]')?.textContent).toBe("PROGRAM_OUTPUT")
  } finally { view.dispose() }
})

test("run_code never infers an activity from a subset, shadowed name, or incomplete receipt", () => {
  const info = base("msg_nested", "assistant")
  const [a, b] = receipts("read", "read")
  const view = mount(row(info, [program([a, b])]))
  try {
    for (const part of [
      program([]), program(receipts("read", "glob")), program(receipts("read", "other")),
      program([a, { ...b, effect: "unverified" }]), program([a, { ...b, started: false }]),
      program([a, null]), program([a, a]), program([a, { ...b, callID: "call:rc?" }]),
      program([a, { ...b, callID: "other:rc2" }]), program([a], { calls: 2 }),
      program([a], { calls: undefined }), program([a], { truncated: true }), program([a], { truncated: undefined }),
      program([a], { isError: true }), program([a], { blocked: true }),
      program(receipts(...Array(65).fill("read"))), program([a], { nestedCalls: undefined }),
    ]) {
      view.setRow(row(info, [part]))
      expect(view.root.textContent).not.toContain("×")
    }
  } finally { view.dispose() }
})

test("a successful program cannot hide child issues in collapsed groups or cards", async () => {
  const info = base("msg_nested", "assistant")
  const [a, b] = receipts("read", "read")
  const sibling = { ...program([]), id: "prt_sibling", callID: "other", tool: "bash" }
  const view = mount(row(info, [program([a, b]), sibling]))
  const issue = () => view.root.querySelector('[data-slot="tool-group-nested-issue"]')
  try {
    expect(issue()).toBeNull()
    for (const state of ["failed", "blocked", "unknown", "not-started"]) {
      const child = { ...b, state, started: state !== "not-started", effect: state === "failed" ? "read" : "none" }
      view.setRow(row(info, [program([a, child]), sibling]))
      expect(issue()?.textContent).toMatch(/Check child calls|子调用异常/)
      expect(view.root.querySelector('[data-slot="tool-group-failures"]')).toBeNull()
      expect(view.root.querySelector('[data-slot="nested-issue"]')).not.toBeNull()
      expect(view.root.querySelector('[data-slot="nested-count"]')?.textContent).toBe("1/2")
    }
    view.root.querySelector<HTMLButtonElement>('[data-action="toggle-tool-group"]')!.click()
    expandTool(view.root)
    await Promise.resolve()
    expect(view.root.querySelector('[data-slot="nested-call"][data-state="not-started"]')).not.toBeNull()
    view.setRow(row(info, [program([a, b]), sibling]))
    expect(issue()).toBeNull()
  } finally { view.dispose() }
})

test("interrupted run_code shows each child receipt, never another program's results or raw metadata", async () => {
  const children = ["completed", "completed", "blocked", "not-started", "unknown"].map((state, i) => ({
    callID: "call:rc" + (i + 1), tool: ["read", "edit", "bash", "write", "docs_lookup"][i], state,
    effect: i === 1 ? "write-checked" : "none", output: "private-body",
  }))
  children.push({ ...children[0], callID: "other:rc1", tool: "private-wrong-owner" })
  const tool: ToolPart = {
    id: "prt_nested", sessionID, messageID: "msg_nested", type: "tool", callID: "call", tool: "run_code",
    state: {
      status: "error", input: {}, error: "Interrupted", time: { start: 1, end: 2 },
      metadata: { interrupted: true, nestedCalls: { parent: "call", children } },
    },
  }
  const view = mount(row(base("msg_nested", "assistant"), [tool]))
  try {
    if (!view.root.querySelector('[data-slot="nested-call"]')) expandTool(view.root)
    await Promise.resolve()
    expect(view.root.querySelector('[data-slot="nested-count"]')?.textContent).toBe("2/5")
    const rows = Array.from(view.root.querySelectorAll('[data-slot="nested-call"]'))
    expect(rows.map((item) => item.getAttribute("data-state"))).toEqual(children.slice(0, 5).map((item) => item.state))
    expect(rows[1].textContent).toMatch(/Write checked|写入已核实/)
    expect(view.root.innerHTML).not.toContain("private-")
  } finally {
    view.dispose()
  }
})

test("a resolved tool wrapper can still represent a blocked operation or failed command", () => {
  for (const [metadata, label] of [[{ blocked: true }, /Not run|未执行/], [{ exit: 2 }, /Failed|失败/]] as const) {
    const tool: ToolPart = {
      id: "prt_result", sessionID, messageID: "msg_result", type: "tool", callID: "call", tool: "bash",
      state: { status: "completed", input: {}, output: "", title: "", metadata, time: { start: 1, end: 2 } },
    }
    const view = mount(row(base("msg_result", "assistant"), [tool]))
    try {
      expect(view.root.querySelector(".session-reader-status")?.textContent).toMatch(label)
    } finally { view.dispose() }
  }
})

test("a background launch stays neutral until the exit or stop receipt reaches both the tool and its group", () => {
  const info = base("msg_jobs", "assistant")
  const job = (id: string, metadata: Record<string, unknown>): ToolPart => ({
    id, sessionID, messageID: info.id, type: "tool", callID: id, tool: "bash",
    state: {
      status: "completed", input: { background: true }, output: "Started in background", title: "Preview",
      metadata: { backgroundJob: { pid: 123, dir: "job" }, exit: null, ...metadata }, time: { start: 1, end: 2 },
    },
  })
  const tools = (metadata: Record<string, unknown>) => row(info, [
    job("prt_preview", metadata), job("prt_done", { exit: 0, backgroundExit: "exit 0" }),
  ])
  const view = mount(tools({}))
  const card = () => view.root.querySelector('[data-slot="tool"][data-part-id="prt_preview"]')
  const group = () => view.root.querySelector('[data-action="toggle-tool-group"]')
  const failures = () => view.root.querySelector('[data-slot="tool-group-failures"]')
  try {
    expect(card()?.getAttribute("data-status")).toBe("background")
    expect(group()?.textContent).toMatch(/Started in background|后台已启动/)
    expect(failures()).toBeNull()
    view.setRow(tools({ exit: 1, backgroundExit: "exit 1", backgroundStopped: true }))
    expect(card()?.getAttribute("data-status")).toBe("stopped")
    expect(group()?.textContent).toMatch(/Stopped|已停止/)
    expect(failures()).toBeNull()
    view.setRow(tools({ exit: 1, backgroundExit: "exit 1" }))
    expect(card()?.getAttribute("data-status")).toBe("error")
    expect(failures()?.textContent).toContain("1")
    view.setRow(tools({ backgroundExit: "signal SIGTERM" }))
    expect(card()?.getAttribute("data-status")).toBe("error")
    view.setRow(tools({ exit: 0, backgroundExit: "exit 0" }))
    expect(card()?.getAttribute("data-status")).toBe("completed")
    expect(failures()).toBeNull()
  } finally { view.dispose() }
})

test("Markdown tool results distinguish paths, commands and statuses while raw tool output stays literal", async () => {
  const source = "## Result\n\n`src/main.ts` · `bun run dev` · `通过`"
  const tool: ToolPart = {
    id: "prt_fetch", sessionID, messageID: "msg_fetch", type: "tool",
    callID: "fetch", tool: "webfetch",
    state: {
      status: "completed", input: { format: "markdown" }, output: source, title: "",
      metadata: {}, time: { start: 1, end: 2 },
    },
  }
  const info = base("msg_fetch", "assistant")
  const view = mount(row(info, [tool]))
  try {
    view.root.querySelector<HTMLButtonElement>('[data-slot="tool"] .session-reader-toggle')!.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="tool-output"] code[data-inline-kind]'), "formatted tool output")
    expect(Array.from(view.root.querySelectorAll("code"), (code) => code.dataset.inlineKind)).toEqual([
      "file",
      "command",
      "success",
    ])
    view.setRow(row(info, [{ ...tool, tool: "bash" }]))
    view.root.querySelector<HTMLButtonElement>('[data-slot="tool"] .session-reader-toggle[aria-expanded="false"]')?.click()
    await waitFor(() => !!view.root.querySelector('pre[data-slot="tool-output"]'), "raw shell output")
    expect(view.root.querySelector('pre[data-slot="tool-output"]')?.textContent).toBe(source)
  } finally {
    view.dispose()
  }
})

test("collapsed reasoning follows the newest line until that reasoning part finishes", async () => {
  const info = base("msg_thinking", "assistant", { time: { created: 1 } })
  const part = {
    id: "prt_thinking", sessionID, messageID: info.id, type: "reasoning" as const,
    text: "**Reviewing**\nFirst line", time: { start: 1 },
  }
  const view = mount(row(info, [part]))
  const preview = () => view.root.querySelector('[data-slot="reasoning-preview"]')?.textContent
  const toggle = () => view.root.querySelector<HTMLButtonElement>('[data-slot="reasoning"] button')!
  try {
    expect(toggle().getAttribute("aria-expanded")).toBe("false")
    expect(preview()).toBe("Reviewing — First line")
    const updated = { ...part, text: `${part.text}\n## Second line\n\n` }
    view.setRow(row(info, [updated]))
    expect(preview()).toBe("Reviewing — Second line")
    expect(view.root.querySelector(".session-reader-fold-body")).toBeNull()

    view.setRow(row(info, [{ ...updated, time: { start: 1, end: 2 } }]))
    expect(preview()).toBe("Reviewing")
    toggle().click()
    expect(preview()).toBeUndefined()
    await waitFor(() => !!view.root.querySelector(".session-reader-fold-body")?.textContent?.includes("Second line"), "reasoning body")
    toggle().click()
    expect(preview()).toBe("Reviewing")
  } finally {
    view.dispose()
  }
})

function imageTool(messageID: string, partID: string, url = "redcode-attachment:0"): ToolPart {
  return {
    id: partID, sessionID, messageID, type: "tool",
    callID: "call_attachment", tool: "read",
    state: {
      status: "completed", input: {}, output: "ok", title: "read",
      metadata: {}, time: { start: 1, end: 2 },
      attachments: [
        { id: `${partID}_file`, sessionID, messageID, type: "file", mime: "image/png", filename: "shot.png", url },
      ],
    },
  } as ToolPart
}

function stubObjectUrls() {
  const created: string[] = []
  const revoked: string[] = []
  const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL")
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL")
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: () => {
      const url = `blob:session-content-test-${created.length}`
      created.push(url)
      return url
    },
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: (url: string) => {
      revoked.push(url)
    },
  })
  return {
    created, revoked,
    restore() {
      if (originalCreate) Object.defineProperty(URL, "createObjectURL", originalCreate)
      else Reflect.deleteProperty(URL, "createObjectURL")
      if (originalRevoke) Object.defineProperty(URL, "revokeObjectURL", originalRevoke)
      else Reflect.deleteProperty(URL, "revokeObjectURL")
    },
  }
}

function expandTool(root: HTMLElement) {
  ;(root.querySelector('[data-slot="tool"] .session-reader-toggle') as HTMLButtonElement).click()
}

test("tool attachments load a bounded thumbnail through the session API only on demand", async () => {
  const calls: { params: unknown; signal?: AbortSignal }[] = []
  const client = {
    session: {
      toolAttachment: async (params: unknown, options?: { signal?: AbortSignal }) => {
        calls.push({ params, signal: options?.signal })
        return { data: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) }
      },
    },
  } as unknown as OpencodeClient
  const view = mount(row(base("msg_attach", "assistant"), [imageTool("msg_attach", "prt_attach")]), client)
  const urls = stubObjectUrls()
  try {
    expandTool(view.root)
    await waitFor(() => !!view.root.querySelector('[data-slot="file"]'), "attachment reference")
    const button = view.root.querySelector<HTMLButtonElement>('[data-action="preview-attachment"]')!
    expect(button).not.toBeNull()
    expect(calls).toHaveLength(0)
    expect(view.root.querySelector('[data-slot="attachment-preview"]')).toBeNull()

    button.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="attachment-preview"]'), "attachment preview")
    expect(calls[0]!.params).toEqual({
      sessionID, messageID: "msg_attach", partID: "prt_attach", index: "0",
      directory, variant: "thumbnail",
    })
    expect(urls.created).toHaveLength(1)
    const image = view.root.querySelector<HTMLImageElement>('[data-slot="attachment-preview"]')!
    expect(image.getAttribute("src")).toBe(urls.created[0])

    view.root.querySelector<HTMLButtonElement>('[data-action="original-attachment"]')!.click()
    await waitFor(() => urls.created.length === 2, "original loaded")
    expect(calls[1]?.params).not.toHaveProperty("variant")
    expect(view.root.querySelector("dialog[open] img")?.getAttribute("src")).toBe(urls.created[1])
    expect(image.getAttribute("src")).toBe(urls.created[0])
    expect(urls.revoked).toHaveLength(0)
    view.root.querySelector<HTMLDialogElement>("dialog")!.close()
    await waitFor(() => !view.root.querySelector("dialog"), "original closed")
    expect(urls.revoked).toEqual([urls.created[1]])

    button.click()
    await waitFor(() => !view.root.querySelector('[data-slot="attachment-preview"]'), "preview closed")
    expect(urls.revoked).toEqual([urls.created[1], urls.created[0]])
  } finally {
    view.dispose()
    urls.restore()
  }
})

test("clicking a tool image keeps its thumbnail on failure and aborts a pending retry on close", async () => {
  const urls = stubObjectUrls()
  const data = new Blob(["image"], { type: "image/png" })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const signals: AbortSignal[] = []
  const client = {
    session: {
      toolAttachment: async (params: { variant?: string }, options: { signal: AbortSignal }) => {
        if (params.variant === "thumbnail") return { data }
        signals.push(options.signal)
        if (signals.length === 1) return { data: new Blob(["unexpected"], { type: "text/plain" }) }
        if (signals.length === 2) await gate
        return { data }
      },
    },
  } as unknown as OpencodeClient
  const view = mount(row(base("msg_zoom", "assistant"), [imageTool("msg_zoom", "prt_zoom")]), client)
  try {
    expandTool(view.root)
    view.root.querySelector<HTMLButtonElement>('[data-action="preview-attachment"]')!.click()
    const thumbnail = () => view.root.querySelector<HTMLImageElement>('[data-slot="attachment-preview"]')!
    await waitFor(() => !!thumbnail(), "thumbnail")
    thumbnail().click()
    const retry = () => view.root.querySelector<HTMLButtonElement>('[data-action="retry-original"]')
    await waitFor(() => !!retry(), "retry available")
    expect(view.root.querySelector("dialog img")?.getAttribute("src")).toBe(urls.created[0])
    retry()!.click()
    expect(signals).toHaveLength(2)
    view.root.querySelector<HTMLButtonElement>('[data-action="close-image"]')!.click()
    await waitFor(() => signals[1]!.aborted, "abort on close")
    thumbnail().click()
    await waitFor(() => urls.created.length === 2, "reopened original")
    release()
    await Bun.sleep(10)
    expect(urls.created).toHaveLength(2)
    expect(view.root.querySelector("dialog img")?.getAttribute("src")).toBe(urls.created[1])
    expect(thumbnail().getAttribute("src")).toBe(urls.created[0])
  } finally {
    release()
    view.dispose()
    urls.restore()
  }
  expect(urls.revoked.toSorted()).toEqual(urls.created)
})

test("closing an in-flight preview aborts the request without creating a blob url", async () => {
  let release!: (value: unknown) => void
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const signals: AbortSignal[] = []
  const client = {
    session: {
      toolAttachment: async (_params: unknown, options?: { signal?: AbortSignal }) => {
        if (options?.signal) signals.push(options.signal)
        return gate
      },
    },
  } as unknown as OpencodeClient
  const view = mount(row(base("msg_late", "assistant"), [imageTool("msg_late", "prt_late")]), client)
  const urls = stubObjectUrls()
  try {
    expandTool(view.root)
    await waitFor(() => !!view.root.querySelector('[data-action="preview-attachment"]'), "attachment reference")
    const button = view.root.querySelector<HTMLButtonElement>('[data-action="preview-attachment"]')!
    button.click()
    await waitFor(() => button.textContent === "Loading preview…", "loading state")
    expect(signals).toHaveLength(1)

    button.click()
    expect(signals[0]!.aborted).toBe(true)
    release({ data: new Blob([new Uint8Array([1])], { type: "image/png" }) })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(urls.created).toHaveLength(0)
    expect(view.root.querySelector('[data-slot="attachment-preview"]')).toBeNull()
    expect(button.getAttribute("aria-expanded")).toBe("false")
  } finally {
    view.dispose()
    urls.restore()
  }
})

test("unmounting during the thumbnail request aborts it and never creates a url", async () => {
  let release!: (value: unknown) => void
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const signals: AbortSignal[] = []
  const client = {
    session: {
      toolAttachment: async (_params: unknown, options?: { signal?: AbortSignal }) => {
        if (options?.signal) signals.push(options.signal)
        return gate
      },
    },
  } as unknown as OpencodeClient
  const view = mount(row(base("msg_unmount", "assistant"), [imageTool("msg_unmount", "prt_unmount")]), client)
  const urls = stubObjectUrls()
  try {
    expandTool(view.root)
    await waitFor(() => !!view.root.querySelector('[data-action="preview-attachment"]'), "attachment reference")
    ;(view.root.querySelector('[data-action="preview-attachment"]') as HTMLButtonElement).click()
    await waitFor(() => signals.length === 1, "request started")

    view.dispose()
    expect(signals[0]!.aborted).toBe(true)
    release({ data: new Blob([new Uint8Array([1])], { type: "image/png" }) })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(urls.created).toHaveLength(0)
  } finally {
    urls.restore()
  }
})

test("a failed preview can be retried in one step from the same button", async () => {
  let calls = 0
  const client = {
    session: {
      toolAttachment: async () => {
        calls++
        if (calls === 1) return { data: undefined }
        return { data: new Blob([new Uint8Array([1])], { type: "image/png" }) }
      },
    },
  } as unknown as OpencodeClient
  const view = mount(row(base("msg_retry", "assistant"), [imageTool("msg_retry", "prt_retry")]), client)
  const urls = stubObjectUrls()
  try {
    expandTool(view.root)
    await waitFor(() => !!view.root.querySelector('[data-action="preview-attachment"]'), "attachment reference")
    const button = view.root.querySelector<HTMLButtonElement>('[data-action="preview-attachment"]')!
    button.click()
    await waitFor(() => view.root.querySelector(".session-content-attachment-error") !== null, "failed preview state")
    expect(calls).toBe(1)

    button.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="attachment-preview"]'), "retried preview")
    expect(calls).toBe(2)
  } finally {
    view.dispose()
    urls.restore()
  }
})

test("a reconciled attachment cannot use another slot, keep a revoked preview or show a late result", async () => {
  const [file, change] = createStore({
    id: "file_a", sessionID, messageID: "msg_swap", type: "file" as const, mime: "image/png",
    url: "redcode-attachment:1", metadata: { trust: "trusted" },
  })
  const tool = imageTool("msg_swap", "part_swap")
  if (tool.state.status !== "completed") throw new Error("expected completed tool")
  tool.state.attachments = [file]
  const replies: Array<(result: unknown) => void> = []
  const signals: AbortSignal[] = []
  const client = { session: { toolAttachment: (_: unknown, options: { signal: AbortSignal }) => {
    signals.push(options.signal)
    return new Promise((resolve) => replies.push(resolve))
  } } } as unknown as OpencodeClient
  const urls = stubObjectUrls()
  const view = mount(row(base("msg_swap", "assistant"), [tool]), client)
  const button = () => view.root.querySelector<HTMLButtonElement>('[data-action="preview-attachment"]')
  const preview = () => view.root.querySelector('[data-slot="attachment-preview"]')
  const result = { data: new Blob(["test"], { type: "image/png" }) }
  try {
    expandTool(view.root)
    await waitFor(() => !!view.root.querySelector('[data-slot="file"]'), "attachment")
    expect(button()).toBeNull()
    change("url", "redcode-attachment:0")
    button()!.click()
    change("id", "file_b")
    expect(signals[0]?.aborted).toBe(true)
    replies[0]!(result)
    button()!.click()
    replies[1]!(result)
    await waitFor(() => !!preview(), "new attachment")
    expect(urls.created).toHaveLength(1)
    change("metadata", "trust", "untrusted")
    expect(preview()).toBeNull()
    expect(button()).toBeNull()
    expect(urls.revoked).toEqual(urls.created)
  } finally {
    view.dispose()
    urls.restore()
  }
})

test("untrusted and non-image attachments stay references without a preview control", async () => {
  const parts: Part[] = [
    {
      id: "prt_untrusted", sessionID, messageID: "msg_untrusted", type: "file",
      mime: "image/png", filename: "external.png", url: "data:image/png;base64,AAAA",
      metadata: { trust: "untrusted" },
    } as Part,
    {
      id: "prt_pdf", sessionID, messageID: "msg_untrusted", type: "file",
      mime: "application/pdf", filename: "notes.pdf", url: "data:application/pdf;base64,AAAA",
    } as Part,
  ]
  const view = mount(row(base("msg_untrusted", "assistant"), parts))
  try {
    expect(view.root.querySelectorAll('[data-slot="file"]')).toHaveLength(2)
    expect(view.root.querySelector('[data-action="preview-attachment"]')).toBeNull()
    expect(view.root.querySelectorAll("img")).toHaveLength(0)
  } finally {
    view.dispose()
  }
})

test("an inline data image attachment previews only after a click", async () => {
  const file = {
    id: "prt_data", sessionID, messageID: "msg_data", type: "file",
    mime: "image/png", filename: "local.png", url: "data:image/png;base64,AAAA",
  } as Part
  const view = mount(row(base("msg_data", "assistant"), [file]))
  try {
    const button = view.root.querySelector<HTMLButtonElement>('[data-action="preview-attachment"]')!
    expect(button).not.toBeNull()
    expect(view.root.querySelectorAll("img")).toHaveLength(0)
    button.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="attachment-preview"]'), "data preview")
    expect(view.root.querySelector('[data-slot="attachment-preview"]')?.getAttribute("src")).toBe(
      "data:image/png;base64,AAAA",
    )
    view.root.querySelector<HTMLButtonElement>('[data-action="enlarge-attachment"]')!.click()
    expect(view.root.querySelector("dialog[open] img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA")
  } finally {
    view.dispose()
  }
})

test("a completed row parses once and remounts from the block cache instead of re-parsing history", async () => {
  let parses = 0
  const client = emptyClient()
  const initial = row(base("msg_cache", "assistant"), [textPart("msg_cache", "prt_cache_unique", "**cached**")])

  function Probe(props: { row: SessionFeedRow }) {
    const marked = useMarked()
    const parse = marked.parse
    marked.parse = (...args) => {
      parses++
      return parse(...args)
    }
    return <SessionMessageContent row={props.row} client={client} directory={directory} sessionID={sessionID} />
  }

  const renderRow = (target: HTMLElement) =>
    render(
      () => (
        <MarkedProvider deferMedia>
          <Probe row={initial} />
        </MarkedProvider>
      ),
      target,
    )

  const firstRoot = document.createElement("div")
  document.body.append(firstRoot)
  const first = renderRow(firstRoot)
  try {
    await waitFor(() => !!firstRoot.querySelector("strong"), "first parse")
    expect(parses).toBe(1)
  } finally {
    first()
    firstRoot.remove()
  }

  parses = 0
  const secondRoot = document.createElement("div")
  document.body.append(secondRoot)
  const second = renderRow(secondRoot)
  try {
    await waitFor(() => !!secondRoot.querySelector("strong"), "cached parse")
    expect(parses).toBe(0)
  } finally {
    second()
    secondRoot.remove()
  }
})

test("the live assistant row streams text updates and an error-only row keeps the message error slot", async () => {
  const live = row(base("msg_live", "assistant", { time: { created: 1 } }), [
    textPart("msg_live", "prt_live", "partial"),
  ])
  const view = mount(live)
  try {
    await waitFor(() => view.root.textContent?.includes("partial") ?? false, "first streamed text")
    view.setRow(
      row(base("msg_live", "assistant", { time: { created: 1 } }), [
        textPart("msg_live", "prt_live", "partial **done**"),
      ]),
    )
    await waitFor(() => !!view.root.querySelector("strong"), "streamed markdown update")
  } finally {
    view.dispose()
  }

  const failed = mount(
    row(
      base("msg_failed", "assistant", { error: { name: "ProviderError", data: { message: "provider exploded" } } }),
      [],
    ),
  )
  try {
    expect(failed.root.querySelector('[data-slot="message-error"]')?.textContent).toContain("provider exploded")
    const error = { name: "ContextOverflowError", data: { message: "raw provider response" } }
    failed.setRow(row(base("msg_failed", "assistant", { error }), []))
    expect(failed.root.querySelector('[data-slot="message-error"]')?.textContent).toMatch(/new session|新会话/)
    expect(failed.root.textContent).not.toContain("raw provider response")
  } finally {
    failed.dispose()
  }
})

function desktopTool(tool: string, id: string, record: Record<string, unknown>): ToolPart {
  const part = imageTool("msg_desktop", id)
  if (part.state.status !== "completed") throw new Error("expected image tool")
  return {
    ...part,
    tool: "computer_" + tool,
    state: {
      ...part.state,
      input: { text: "private-input", purpose: "private-purpose" }, title: "private-title",
      output: "private-output",
      metadata: {
        computer: { version: 1, action: tool, mode: "redmind", elapsedMs: 285, samples: 3, bytes: 2048, ...record },
      },
    },
  }
}

test("desktop records resolve the matching prior image, mark only it, and release both previews on close", async () => {
  const before = desktopTool("observe", "prt_observation", { afterID: "original" })
  const other = desktopTool("observe", "prt_other", { afterID: "other" })
  const click = desktopTool("click", "prt_action", {
    beforeID: "original", afterID: "new", outcome: "changed", approval: "approved",
    role: "Button", point: { x: 333, y: 999 },
  })
  const reads: { partID: string; variant?: string }[] = []
  const client = {
    session: {
      toolAttachment: async (params: (typeof reads)[number]) => {
        reads.push(params)
        return { data: new Blob(["preview"], { type: "image/png" }) }
      },
    },
  } as unknown as OpencodeClient
  const view = mount(row(base("msg_desktop", "assistant"), [before, other, click]), client)
  const urls = stubObjectUrls()
  try {
    view.root.querySelector<HTMLButtonElement>('[data-action="toggle-tool-group"]')!.click()
    const card = view.root.querySelector<HTMLElement>('[data-part-id="prt_action"]')!
    card.querySelector<HTMLButtonElement>(".session-reader-toggle")!.click()
    expect(card.textContent).toContain("Click · (333, 999) / 999 · Button")
    expect(card.textContent).toContain("RedMind · Approved by user · 285 ms · 3 samples · 2.0 KiB Base64")
    expect(card.textContent).toContain("Screen changed, effect unconfirmed")
    expect(view.root.innerHTML).not.toContain("private-")
    expect(reads).toHaveLength(0)
    expect(card.querySelectorAll('[data-slot="file"]')).toHaveLength(0)
    const toggle = card.querySelector<HTMLButtonElement>('[data-action="computer-screenshots"]')!
    toggle.click()
    await waitFor(() => card.querySelectorAll("img").length === 2, "before and after")
    expect(reads.map((read) => [read.partID, read.variant])).toEqual([
      ["prt_observation", "thumbnail"],
      ["prt_action", "thumbnail"],
    ])
    expect(Array.from(card.querySelectorAll("img"), (img) => img.alt)).toEqual(["Before", "After"])
    const markers = card.querySelectorAll<HTMLElement>('[data-slot="computer-target"]')
    expect(markers.length).toBe(1)
    expect(markers[0]!.parentElement!.querySelector("img")?.alt).toBe("Before")
    expect(parseFloat(markers[0]!.style.left)).toBeCloseTo(100 / 3)
    expect(markers[0]!.style.top).toBe("100%")
    toggle.click()
    expect(card.querySelectorAll("img").length).toBe(0)
    expect(urls.revoked.sort()).toEqual(urls.created.sort())
  } finally {
    view.dispose()
    urls.restore()
  }
})

test("desktop history never shows raw typed text, titles, errors or unexpected record strings", () => {
  const typed = desktopTool("type", "prt_private", {
    outcome: "blocked", approval: "denied", reason: "denied", textLength: 13,
    role: "private-role",
  })
  const view = mount(row(base("msg_desktop", "assistant"), [typed]))
  try {
    expandTool(view.root)
    expect(view.root.textContent).toContain("13 characters hidden")
    expect(view.root.textContent).toContain("Denied by user")
    expect(view.root.textContent).toContain("Action blocked")
    expect(view.root.innerHTML).not.toContain("private-")
    const states: ToolPart["state"][] = [
      { status: "pending", input: {}, raw: "private-arguments" },
      { status: "running", input: { text: "private-input" }, title: "private-title", time: { start: 1 } },
      {
        status: "error", input: { textLength: 9 }, error: "private-error", time: { start: 1, end: 2 },
        metadata: { computer: { version: 1, action: "type", reason: "private-reason", outcome: "cancelled" } },
      },
    ]
    for (const state of states) {
      const tool = state.status === "pending" ? "COMPUTER_TYPE" : "computer_type"
      view.setRow(row(base("msg_desktop", "assistant"), [{ ...typed, tool, state }]))
      if (!view.root.querySelector('[data-slot="computer-record"]')) expandTool(view.root)
      expect(view.root.querySelector('[data-slot="computer-record"]')).not.toBeNull()
      expect(view.root.innerHTML).not.toContain("private-")
    }
    expect(view.root.textContent).toContain("9 characters hidden")
    expect(view.root.textContent).toContain("Action interrupted")
    expect(view.root.textContent).toContain("Screenshot unavailable")
    expect(view.root.querySelector('[data-action="computer-screenshots"]')).toBeNull()
  } finally {
    view.dispose()
  }
})

test("a capped observation does not claim a new screenshot", () => {
  const item = (samples: number, bytes: number) =>
    computerDetail(desktopTool("observe", "prt_view", { outcome: "observed", samples, bytes }))?.outcome
  expect(item(0, 0)).toBe("No new screenshot")
  expect(item(1, 2048)).toBe("Screenshot captured")
})

test("desktop history shows only the observation count, control number and known actions", () => {
  const title = (action: string, record: Record<string, unknown>) =>
    computerDetail(desktopTool(action, "prt_action", { name: "private-name", find: "private-query", ...record }))?.title
  expect(title("observe", {})).toBe("Observe window")
  expect(title("observe", { controls: 0 })).toBe("Observe window · 0 controls")
  expect(title("observe", { controls: 1 })).toBe("Observe window · 1 control")
  expect(title("observe", { controls: 3 })).toBe("Observe window · 3 controls")
  expect(title("click", { variant: "single", element: 1 })).toBe("Click · Control #1")
  expect(title("click", { variant: "double", element: 2 })).toBe("Double-click · Control #2")
  expect(title("click", { variant: "right", point: { x: 12, y: 34 } })).toBe("Right-click · (12, 34) / 999")
  const px = { space: "pixel", point: { x: 1500, y: 240 }, imageSize: { width: 1800, height: 800 } }
  const shot = computerDetail(desktopTool("click", "prt_action", px))
  expect(shot?.title).toBe("Click · (1500, 240) px")
  expect(shot?.target?.x).toBeCloseTo(999 * 1500.5 / 1800)
  expect(shot?.target?.y).toBeCloseTo(999 * 240.5 / 800)
  expect(computerDetail(desktopTool("click", "prt_action", { ...px, imageSize: undefined }))?.target).toBeUndefined()
  expect(title("click", { variant: "invoke", element: 3 })).toBe("Invoke control · Control #3")
  expect(title("type", { replace: true, textLength: 5 })).toContain("Replace entire field")
  expect(title("key", { key: "Ctrl+A", selection: "private-text" })).toBe("Select all · Ctrl+A")
  expect(title("key", { key: "Shift+ArrowLeft" })).toBe("Extend selection left · Shift+ArrowLeft")
  expect(title("key", { key: "Shift+ArrowRight" })).toBe("Extend selection right · Shift+ArrowRight")
  expect(title("key", { key: "Ctrl+C", element: 1, controls: 5, variant: "right" })).toBe("Press key")
  expect(title("click", { variant: "constructor", element: 0 })).toBe("Click")
  for (const invalid of ["private-name", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(title("observe", { controls: invalid })).toBe("Observe window")
    expect(title("click", { variant: "private-action", element: invalid })).toBe("Click")
  }
})

test("desktop history leaves unavailable or untrusted frames empty and keeps the other image on demand", async () => {
  const command = desktopTool("scroll", "prt_scroll", {
    beforeID: "paged-out", delta: -2, outcome: "boundary", reason: "edge",
    approval: "auto",
  })
  let reads = 0
  const client = {
    session: {
      toolAttachment: async () => {
        reads++
        return { data: undefined }
      },
    },
  } as unknown as OpencodeClient
  const view = mount(row(base("msg_desktop", "assistant"), [command]), client)
  try {
    expandTool(view.root)
    expect(view.root.textContent).toContain("Scroll · ↑ 2")
    expect(view.root.textContent).toContain("Scroll limit reached")
    view.root.querySelector<HTMLButtonElement>('[data-action="computer-screenshots"]')!.click()
    await waitFor(() => !!view.root.querySelector(".session-content-attachment-error"), "preview error")
    expect(reads).toBe(1)
    expect(view.root.textContent).toContain("Before · Screenshot unavailable")
    expect(view.root.textContent).toContain("Preview unavailable")
    const observed = desktopTool("observe", "prt_protected", {
      region: { x: 2, y: 1, width: 120, height: 340 }, outcome: "observed",
    })
    if (observed.state.status !== "completed") throw new Error("expected screenshot")
    observed.state.attachments![0]!.metadata = { trust: "untrusted" }
    view.setRow(row(base("msg_desktop", "assistant"), [observed]))
    expandTool(view.root)
    expect(view.root.textContent).toContain("Read-only region")
    expect(view.root.textContent).toContain("Screenshot unavailable")
    expect(view.root.querySelector('[data-action="computer-screenshots"]')).toBeNull()
    expect(reads).toBe(1)
  } finally {
    view.dispose()
  }
})

test("desktop replay rejects later, unrelated and cross-session references and never embeds live image bytes", () => {
  const step = desktopTool("key", "prt_key", { key: "Enter", beforeID: "frame", approval: "approved" })
  const observed = desktopTool("observe", "prt_image", { afterID: "frame" })
  const other = { ...observed, sessionID: "other" }
  const ordinary = { ...observed, tool: "read" }
  const items = [row(base("msg_desktop", "assistant"), [other, ordinary, step, observed])]
  expect(previousComputerPart(items, step, "frame")).toBeUndefined()
  expect(computerDetail(step)?.title).toContain("Press key · Enter")
  expect(computerDetail(desktopTool("key", "prt_invalid", { key: "secret" }))?.title).toBe("Press key")
  const live = imageTool("msg_live", "prt_live", "data:image/png;base64,AAAA")
  expect(computerFrame(live)?.url).toBe("redcode-attachment:0")
  if (live.state.status !== "completed") throw new Error("expected screenshot")
  expect(live.state.attachments?.[0]?.url).toBe("data:image/png;base64,AAAA")
})

test("tool history keeps batch boundaries, estimates and expansion independent", () => {
  const info = base("msg_batches", "assistant")
  function part(batch: string, index: number) {
    const p = imageTool(info.id, batch + index)
    if (p.state.status !== "completed") throw new Error("missing tool")
    p.state.metadata = {
      redspaceBatch: {
        id: batch, index, start: index * 400, end: 1000 + index * 400,
        spans: [[index * 400, 1000 + index * 400]],
      },
    }
    return p
  }
  const view = mount(row(info, [part("alpha", 0), part("alpha", 1), part("beta", 0), part("beta", 1)]))
  try {
    const buttons = view.root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-tool-group"]')
    expect(buttons.length).toBe(2)
    expect(buttons[0].textContent).toContain("1.4s")
    expect(buttons[0].textContent).toContain("600ms")
    buttons[0].click()
    expect(buttons[0].getAttribute("aria-expanded")).toBe("true")
    expect(buttons[1].getAttribute("aria-expanded")).toBe("false")
  } finally {
    view.dispose()
  }
})
