import { expect, spyOn, test } from "bun:test"
import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import type { AssistantMessage, ReasoningPart } from "@redcode-ai/sdk/v2"
import { Markdown } from "@redcode-ai/ui/markdown"
import { PART_MAPPING } from "@redcode-ai/ui/message-part"
import { DataProvider } from "@redcode-ai/ui/context/data"
import { MarkedProvider, useMarked } from "@redcode-ai/ui/context/marked"

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test("a deferred-media transcript never borrows a cached inline image from a normal Markdown view", async () => {
  const root = document.createElement("div")
  const source = "![diagram](data:image/png;base64,AA==)\n\n<em>literal HTML</em>"
  const draw = (deferMedia: boolean) =>
    render(
      () => (
        <MarkedProvider deferMedia={deferMedia}>
          <Markdown text={source} cacheKey="media-policy-test" />
        </MarkedProvider>
      ),
      root,
    )
  const old = draw(false)
  try {
    await flush()
    expect(root.querySelector("img")).not.toBeNull()
  } finally {
    old()
  }
  const current = draw(true)
  try {
    await flush()
    expect(root.querySelector("img, em")).toBeNull()
    expect(root.textContent).toContain("<em>literal HTML</em>")
  } finally {
    current()
  }
})

test("deferred reference images become explicit links; text inside code is untouched", async () => {
  let parsed: Promise<string> | undefined
  const source = "![a & b][fig]\n\n`![code][fig]`\n\n[fig]: https://example.invalid/figure.png"
  function Probe() {
    parsed = useMarked().parse(source)
    return null
  }
  const dispose = render(
    () => (
      <MarkedProvider deferMedia>
        <Probe />
      </MarkedProvider>
    ),
    document.createElement("div"),
  )
  try {
    const html = await parsed
    expect(html).toContain('data-image-preview="true"')
    expect(html).toContain("a &amp; b")
    expect(html).toContain("<code>![code][fig]</code>")
    expect(html).not.toContain("<img")
  } finally {
    dispose()
  }
})

test("a cached Markdown remount builds the final DOM once and still invalidates changed text", async () => {
  const container = document.createElement("div")
  document.body.append(container)
  const [state, setState] = createStore({ open: false, text: "### Cached heading\n\nA **finished** paragraph." })
  let parses = 0
  function Content() {
    const marked = useMarked()
    const parse = marked.parse
    marked.parse = (...args) => {
      parses++
      return parse(...args)
    }
    return (
      <Show when={state.open}>
        <Markdown text={state.text} cacheKey="markdown-lifecycle-remount" />
      </Show>
    )
  }
  const dispose = render(
    () => (
      <MarkedProvider>
        <Content />
      </MarkedProvider>
    ),
    container,
  )
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!
  const selection = spyOn(window, "getSelection")
  let writes = 0
  Object.defineProperty(Element.prototype, "innerHTML", {
    ...descriptor,
    set(value: string) {
      writes++
      descriptor.set!.call(this, value)
    },
  })
  try {
    setState("open", true)
    await flush()
    expect(container.querySelector("strong")?.textContent).toBe("finished")
    setState("open", false)
    writes = 0
    selection.mockClear()

    setState("open", true)
    expect(container.querySelector("strong")?.textContent).toBe("finished")
    await flush()
    expect(writes).toBe(1)
    expect(parses).toBe(1)
    expect(selection).not.toHaveBeenCalled()

    setState("text", "### Updated heading\n\nThe **new** paragraph.")
    await flush()
    expect(container.querySelector("strong")?.textContent).toBe("new")
    expect(parses).toBe(2)
  } finally {
    selection.mockRestore()
    Object.defineProperty(Element.prototype, "innerHTML", descriptor)
    dispose()
    container.remove()
  }
})

test("reasoning releases hidden live content, then reuses finished content until its row unmounts", async () => {
  const part: ReasoningPart = {
    id: "reasoning-lifecycle-part",
    sessionID: "ses_lifecycle",
    messageID: "msg_lifecycle",
    type: "reasoning",
    text: "A **live** thought.",
    time: { start: 1 },
  }
  const message: AssistantMessage = {
    id: part.messageID,
    sessionID: part.sessionID,
    role: "assistant",
    time: { created: 1 },
    parentID: "msg_user",
    modelID: "test",
    providerID: "test",
    mode: "chat",
    agent: "test",
    path: { cwd: "/repo", root: "/repo" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  const [state, setState] = createStore({ part, message })
  const data = { session: [], session_status: {}, session_diff: {}, message: {}, part: {} }
  const Reasoning = PART_MAPPING.reasoning!
  const container = document.createElement("div")
  document.body.append(container)
  let parses = 0
  function Content() {
    const marked = useMarked()
    const parse = marked.parse
    marked.parse = (...args) => {
      parses++
      return parse(...args)
    }
    return <Reasoning part={state.part} message={state.message} />
  }
  const dispose = render(
    () => (
      <DataProvider data={data} directory="/repo">
        <MarkedProvider>
          <Content />
        </MarkedProvider>
      </DataProvider>
    ),
    container,
  )
  try {
    const toggle = container.querySelector<HTMLButtonElement>('[data-slot="reasoning-toggle"]')!
    expect(container.querySelector('[data-component="markdown"]')).toBeNull()
    expect(parses).toBe(0)

    toggle.click()
    await flush()
    toggle.click()
    expect(container.querySelector('[data-component="markdown"]')).toBeNull()
    const before = parses
    setState("part", "text", "A **finished** thought.")
    await flush()
    expect(parses).toBe(before)

    toggle.click()
    await flush()
    setState("part", "time", "end", 2)
    await flush()
    const body = container.querySelector<HTMLElement>('[data-component="markdown"]')!
    const finished = parses
    toggle.click()
    expect(body.parentElement?.hidden).toBe(true)
    toggle.click()
    await flush()
    expect(container.querySelector('[data-component="markdown"]')).toBe(body)
    expect(body.parentElement?.hidden).toBe(false)
    expect(parses).toBe(finished)
  } finally {
    dispose()
    expect(container.childElementCount).toBe(0)
    container.remove()
  }
})
