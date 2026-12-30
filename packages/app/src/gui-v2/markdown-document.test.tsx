import { expect, test } from "bun:test"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import { MarkedProvider } from "@redcode-ai/ui/context/marked"
import { MarkdownDocument } from "./markdown-document"

// Syntax highlighting can finish after the first render. Wait for the same
// outline buttons a reader can interact with, including on document replacement.
function waitForOutline(root: HTMLElement, count: number, first?: string) {
  return new Promise<void>((resolve, reject) => {
    function check() {
      const items = root.querySelectorAll("[data-heading-id]")
      if (items.length !== count || (first && items[0]?.textContent !== first)) return
      observer.disconnect()
      clearTimeout(timeout)
      resolve()
    }
    const observer = new MutationObserver(check)
    const timeout = setTimeout(() => {
      observer.disconnect()
      reject(new Error("Markdown outline did not render " + count + " entries"))
    }, 4000)
    observer.observe(root, { childList: true, characterData: true, subtree: true })
    check()
  })
}

function mount(getText: () => string) {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <MarkedProvider deferMedia>
        <MarkdownDocument text={getText()} cacheKey="markdown-document-test" />
      </MarkedProvider>
    ),
    root,
  )
  return {
    root,
    dispose: () => {
      dispose()
      root.remove()
    },
  }
}

test("the outline follows rendered headings and ignores fenced code", async () => {
  const source = [
    "Lead paragraph.",
    "",
    "## Intro",
    "",
    "### Repeat",
    "",
    "#### Repeat",
    "",
    "```md",
    "# not a heading",
    "```",
    "",
    "Setext heading",
    "--------------",
  ].join("\n")
  const view = mount(() => source)
  try {
    await waitForOutline(view.root, 4)
    const headings = Array.from(view.root.querySelectorAll<HTMLHeadingElement>("h2, h3, h4"))
    headings[0]!.getBoundingClientRect = () => ({ top: 0, bottom: 24 }) as DOMRect
    headings[1]!.getBoundingClientRect = () => ({ top: 80, bottom: 104 }) as DOMRect
    headings[2]!.getBoundingClientRect = () => ({ top: 160, bottom: 184 }) as DOMRect
    headings[3]!.getBoundingClientRect = () => ({ top: 240, bottom: 264 }) as DOMRect
    view.root.querySelector(".gui-v2-markdown-document")!.dispatchEvent(new Event("scroll"))
    const buttons = Array.from(view.root.querySelectorAll<HTMLButtonElement>("[data-heading-id]"))
    expect(buttons.map((button) => button.textContent)).toEqual(["Intro", "Repeat", "Repeat", "Setext heading"])
    expect(new Set(buttons.map((button) => button.dataset.headingId)).size).toBe(4)
    expect(view.root.querySelector("pre")?.textContent).toContain("# not a heading")
    expect(buttons[0]?.getAttribute("aria-current")).toBe("location")
  } finally {
    view.dispose()
  }
})

test("clicking an outline entry scrolls its heading into view", async () => {
  const view = mount(() => "Lead\n\n## First\n\n### Second\n\n#### Third")
  try {
    await waitForOutline(view.root, 3)
    const scroller = view.root.querySelector<HTMLDivElement>(".gui-v2-markdown-document")!
    const headings = Array.from(view.root.querySelectorAll<HTMLHeadingElement>("h2, h3, h4"))
    headings[0]!.getBoundingClientRect = () => ({ top: -100, bottom: -70 }) as DOMRect
    headings[1]!.getBoundingClientRect = () => ({ top: 20, bottom: 50 }) as DOMRect
    headings[2]!.getBoundingClientRect = () => ({ top: 200, bottom: 230 }) as DOMRect
    const calls: ScrollToOptions[] = []
    scroller.scrollTo = ((options: ScrollToOptions | number) => {
      if (typeof options === "object") calls.push(options)
    }) as typeof scroller.scrollTo
    const second = view.root.querySelector<HTMLButtonElement>('[data-heading-id$="-1"]')!
    second.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    expect(calls).toHaveLength(1)
    expect(calls[0]?.top).toBe(8)
    expect(second.getAttribute("aria-current")).toBe("location")
  } finally {
    view.dispose()
  }
})

test("scrolling updates the active heading", async () => {
  const view = mount(() => "Lead\n\n## First\n\n### Second\n\n#### Third")
  try {
    await waitForOutline(view.root, 3)
    const scroller = view.root.querySelector<HTMLDivElement>(".gui-v2-markdown-document")!
    const headings = Array.from(view.root.querySelectorAll<HTMLHeadingElement>("h2, h3, h4"))
    headings[0]!.getBoundingClientRect = () => ({ top: -100, bottom: -70 }) as DOMRect
    headings[1]!.getBoundingClientRect = () => ({ top: 20, bottom: 50 }) as DOMRect
    headings[2]!.getBoundingClientRect = () => ({ top: 200, bottom: 230 }) as DOMRect
    scroller.dispatchEvent(new Event("scroll"))
    const second = view.root.querySelector<HTMLButtonElement>('[data-heading-id$="-1"]')!
    expect(second.getAttribute("aria-current")).toBe("location")
  } finally {
    view.dispose()
  }
})

test("changing the document replaces stale outline entries", async () => {
  const [state, setState] = createStore({ text: "Lead\n\n## Old\n\n### Removed" })
  const view = mount(() => state.text)
  try {
    await waitForOutline(view.root, 2)
    setState("text", "Lead\n\n## New\n\n### Current")
    await waitForOutline(view.root, 2, "New")
    const buttons = Array.from(view.root.querySelectorAll<HTMLButtonElement>("[data-heading-id]"))
    expect(buttons.map((button) => button.textContent)).toEqual(["New", "Current"])
  } finally {
    view.dispose()
  }
})
