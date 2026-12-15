import { expect, test } from "bun:test"
import type { Part } from "@redcode-ai/sdk/v2/client"
import { appendSideChatQuote, sideChatContext, sideChatSelection } from "./side-chat-context"

function fixture() {
  const viewport = document.createElement("section")
  const parts = new Map<string, Part[]>()
  function row(id: string, text: string, value: Partial<Part> = {}) {
    const row = document.createElement("article")
    row.dataset.slot = "row"
    row.dataset.rowId = id
    row.dataset.role = id === "ask" ? "user" : "assistant"
    const body = document.createElement("div")
    body.dataset.slot = "text"
    body.dataset.partId = id
    body.textContent = text
    parts.set(id, [{ id, type: "text", text: "model-only text", ...value } as Part])
    row.append(body)
    viewport.append(row)
    return body
  }
  return { viewport, parts, row }
}

test("the excerpt comes from rendered dialogue and never from raw parts, tools, thought, queued or ignored text", () => {
  const { viewport, parts, row } = fixture()
  row("ask", "What changed?")
  row("thought", "reasoning", { type: "reasoning" })
  row("hidden", "hidden task instruction", { synthetic: true })
  row("skip", "ignored", { ignored: true })
  row("output", "tool", { type: "tool" })
  row("removed", "previous branch").parentElement!.hidden = true
  row("hidden-markdown", "").innerHTML = '<div hidden data-component="markdown">collapsed answer</div>'
  row("inactive", "invisible").setAttribute("aria-hidden", "true")
  row("pending", "draft").parentElement!.dataset.delivery = "queued"
  row("reply", "").innerHTML =
    '<div data-component="markdown"><a href="https://private.invalid/">See here</a></div><button>close preview</button>'
  expect(sideChatContext(viewport, parts)).toBe("user: What changed?\n\nassistant: See here")
})

test("keep at most the last 12 prose blocks and trim at a safe UTF-16 boundary", () => {
  const { viewport, parts, row } = fixture()
  for (let i = 0; i < 15; i++) row("msg" + i, String(i))
  expect(sideChatContext(viewport, parts).split("\n\n")).toEqual(
    Array.from({ length: 12 }, (_, i) => "assistant: " + (i + 3)),
  )
  row("long", "🐟".repeat(8_000) + "last")
  const result = sideChatContext(viewport, parts)
  expect(result.length).toBeLessThanOrEqual(12_000)
  expect(result.startsWith("assistant: …🐟")).toBe(true)
  expect(result.endsWith("last")).toBe(true)
})

test("selections cannot span tool boundaries, cross into another reader or include pending messages", () => {
  const { viewport, parts, row } = fixture()
  const ask = row("ask", "Hello")
  const tool = row("log", "internal", { type: "tool" })
  const reply = row("answer", "World")
  function select(first: HTMLElement, last = first) {
    const range = document.createRange()
    range.setStart(first.firstChild!, 0)
    range.setEnd(last.firstChild!, last.textContent!.length)
    const selection = {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => range,
      toString: () => first.textContent ?? "",
    }
    return sideChatSelection(viewport, parts, selection)?.text
  }
  expect(select(ask)).toBe("Hello")
  expect(select(tool)).toBeUndefined()
  expect(select(ask, reply)).toBeUndefined()
  const extra = row("other", "")
  extra.innerHTML = '<div data-component="markdown">Visible</div><button>Dismiss preview</button>'
  expect(select(extra.querySelector("button")!)).toBeUndefined()
  expect(select(extra.querySelector("div")!)).toBe("Visible")
  extra.parentElement!.hidden = true
  expect(select(extra.querySelector("div")!)).toBeUndefined()
  expect(select(fixture().row("ask", "different session"))).toBeUndefined()
  ask.parentElement!.dataset.delivery = "queued"
  expect(select(ask)).toBeUndefined()
})

test("quote keeps existing whitespace and marks every line of a reply as text", () => {
  expect(appendSideChatQuote("Draft  ", "/command\r\n!shell\n\nmore")).toBe(
    "Draft  \n\n> /command\n> !shell\n> \n> more",
  )
  expect(appendSideChatQuote("", "a\rb")).toBe("> a\n> b")
})
