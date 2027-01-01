import { afterEach, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { selectionMarkdown } from "./selection-markdown"
import { SideSelection } from "./side-chat-entry"
import { sideChatSelection } from "./side-chat-context"

const root = document.createElement("div")

function prose(html: string) {
  root.innerHTML = `<article data-slot="row" data-row-id="a" data-role="assistant">
    <div data-slot="text" data-markdown data-part-id="p"><div data-component="markdown">${html}</div></div>
  </article>`
  document.body.append(root)
  return root.querySelector<HTMLElement>('[data-component="markdown"]')!
}

function between(start: Node, from: number, end: Node, to: number) {
  const range = document.createRange()
  range.setStart(start, from)
  range.setEnd(end, to)
  return range
}

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  root.remove()
})

test("clips both boundaries even within a single formatted run", () => {
  const body = prose('<p>before <a href="guide.md#part"><strong>abcde</strong></a> and <code>ab`cd</code> after</p>')
  const link = body.querySelector("strong")!.firstChild!
  const code = body.querySelector("code")!.firstChild!
  expect(selectionMarkdown(between(link, 1, link, 3))).toBe("[**bc**](guide.md#part)")
  expect(selectionMarkdown(between(link, 2, code, 4))).toBe("[**cde**](guide.md#part) and ``ab`c``")
  expect(selectionMarkdown(between(code, 0, code, 0))).toBe("")
})

test("partial tables retain column positions without importing headers, rows or cell tails", () => {
  const body = prose(`<table><thead><tr><th>Name</th><th>Value</th></tr></thead>
    <tbody><tr><td>before</td><td>one</td></tr><tr><td>a|b</td><td>after</td></tr></tbody></table>`)
  const cells = body.querySelectorAll("td")
  const range = between(cells[1].firstChild!, 1, cells[2].firstChild!, 3)
  expect(selectionMarkdown(range)).toBe("|  |  |\n| --- | --- |\n|  | ne |\n| a\\|b |  |")
  range.selectNodeContents(body)
  expect(selectionMarkdown(range)).toStartWith("| Name | Value |\n| --- | --- |\n| before | one |")
})

test("keeps ordered and nested list structure, excludes controls and hidden siblings", () => {
  const body = prose(`<ol start="4"><li>outside</li><li>first<ul><li>nested</li></ul></li><li>last</li></ol>
    <p><span hidden>secret</span><span aria-hidden="true">alt</span><i style="display:none">private</i>
    <button>copy</button><span inert>inert</span><span role="button">toolbar</span></p>
    <div><pre><code><span>foo</span>()</code></pre><button>copy code</button></div>`)
  const range = between(body.querySelectorAll("li")[1].firstChild!, 1, body, body.childNodes.length)
  expect(selectionMarkdown(range)).toBe("5. irst\n   - nested\n6. last\n\n```\nfoo()\n```")
})

test("the selection popup copies Markdown without intercepting native copy, even without side chat", async () => {
  const body = prose('<p><a href="https://example.org">example</a></p>')
  const node = body.querySelector("a")!.firstChild!
  const selection = window.getSelection()!
  const host = document.createElement("div")
  const dispose = render(() => <SideSelection ask={() => false} selection={(current) =>
    sideChatSelection(root, new Map([["a", [{ id: "p", type: "text", messageID: "a", sessionID: "s", text: "unrendered" }]]]), current)
  } />, host)
  try {
    selection.removeAllRanges()
    selection.addRange(between(node, 1, node, 4))
    document.dispatchEvent(new Event("selectionchange"))
    const button = document.querySelector<HTMLButtonElement>('[data-action="copy-selection-markdown"]')!
    expect(button).not.toBeNull()
    expect(body.dispatchEvent(new Event("copy", { bubbles: true, cancelable: true }))).toBe(true)
    button.click()
    await Promise.resolve()
    expect(await navigator.clipboard.readText()).toBe("[xam](https://example.org)")
    expect(selection.toString()).toBe("xam")
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(button.isConnected).toBe(false)
  } finally {
    dispose()
  }
})
