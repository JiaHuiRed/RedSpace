import { afterEach, expect, test, vi } from "bun:test"
import { render } from "solid-js/web"
import { guiV2Locale } from "./strings"
import type { TurnDeliverable } from "./turn-deliverables"
import { TurnDeliverablesPanel } from "./turn-deliverables-panel"

const zh = guiV2Locale === "zh"
const cleanups: Array<() => void> = []

const patchOne = [
  "Index: src/demo.ts",
  "===================================================================",
  "--- src/demo.ts",
  "+++ src/demo.ts",
  "@@ -1,3 +1,4 @@",
  " const a = 1",
  "-const oldValue = 'before'",
  "+const newValue = 'after'",
  "+export const extra = true",
  "",
].join("\n")

const patchTwo = [
  "Index: src/demo.ts",
  "--- src/demo.ts",
  "+++ src/demo.ts",
  "@@ -10,2 +10,2 @@",
  " const b = 2",
  "-return oldValue",
  "+return newValue",
  "",
].join("\n")

function item(patches?: string[]): TurnDeliverable {
  return {
    path: "src/demo.ts",
    kind: "file",
    change: "updated",
    messageID: "msg_1",
    partID: "part_1",
    ...(patches ? { patches } : {}),
  }
}

function mount(patches?: string[], previousPaths?: string[]) {
  const root = document.createElement("div")
  document.body.append(root)
  cleanups.push(render(() => (
    <TurnDeliverablesPanel files={[{ ...item(patches), previousPaths }]} directory="/work" onSource={() => {}} />
  ), root))
  return root
}

async function waitFor(assertion: () => boolean, label: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
})

test("offers the dialog only when patches exist and renders structured diff rows", async () => {
  const without = mount()
  expect(without.querySelector('[data-action="turn-patch"]')).toBeNull()
  without.remove()

  const root = mount([patchOne])
  const dialog = root.querySelector<HTMLDialogElement>("dialog.gui-v2-turn-patch")!
  expect(dialog.open).toBe(false)
  expect(dialog.querySelector(".gui-v2-turn-patch-table")).toBeNull()

  root.querySelector<HTMLButtonElement>('[data-action="turn-patch"]')!.click()
  await waitFor(() => dialog.open && !!dialog.querySelector(".gui-v2-turn-patch-table"), "dialog open")

  const table = dialog.querySelector(".gui-v2-turn-patch-table")!
  expect(dialog.querySelector("pre")).toBeNull()
  expect(table.textContent).not.toContain("Index:")
  expect(table.textContent).not.toContain("===")
  const kinds = [...dialog.querySelectorAll(".gui-v2-turn-patch-line")].map((row) => row.getAttribute("data-kind"))
  expect(kinds).toEqual(["hunk", "context", "del", "add", "add"])

  const removed = dialog.querySelector('.gui-v2-turn-patch-line[data-kind="del"]')!
  expect(removed.querySelector('[data-side="old"]')?.textContent).toBe("2")
  expect(removed.querySelector('[data-side="new"]')?.textContent).toBe("")
  expect(removed.querySelector("code")?.textContent).toBe("-const oldValue = 'before'")

  const added = dialog.querySelector('.gui-v2-turn-patch-line[data-kind="add"]')!
  expect(added.querySelector('[data-side="old"]')?.textContent).toBe("")
  expect(added.querySelector('[data-side="new"]')?.textContent).toBe("2")

  const totals = dialog.querySelector(".gui-v2-turn-patch-totals")!.textContent!
  expect(totals).toContain("+2")
  expect(totals).toContain("−1")

  // Shiki 异步高亮就绪后应渲染 token span，同时保留逐字一致的行文本与 +/- 前缀。
  await waitFor(() => removed.querySelectorAll("[data-syntax-token]").length > 1, "syntax tokens")
  expect(removed.querySelector("code")?.textContent).toBe("-const oldValue = 'before'")
  expect(added.querySelector("code")?.textContent).toBe("+const newValue = 'after'")

  dialog.querySelector<HTMLButtonElement>('[data-action="turn-patch-close"]')!.click()
  expect(dialog.open).toBe(false)
  expect(dialog.querySelector(".gui-v2-turn-patch-table")).toBeNull()
})

test("groups sequential patches in order and keeps sections mounted when toggling wrap", async () => {
  const root = mount([patchOne, patchTwo])
  root.querySelector<HTMLButtonElement>('[data-action="turn-patch"]')!.click()
  const dialog = root.querySelector<HTMLDialogElement>("dialog.gui-v2-turn-patch")!
  await waitFor(() => dialog.querySelectorAll(".gui-v2-turn-patch-section").length === 2, "two patch sections")

  const sections = dialog.querySelectorAll(".gui-v2-turn-patch-section")
  expect(sections[0]!.textContent).not.toContain("return newValue")
  expect(sections[1]!.textContent).toContain("return newValue")
  expect(dialog.querySelectorAll("[data-patch-jump]").length).toBe(2)

  const wrap = dialog.querySelector<HTMLButtonElement>('[data-action="turn-patch-wrap"]')!
  expect(wrap.getAttribute("aria-pressed")).toBe("false")
  wrap.click()
  expect(wrap.getAttribute("aria-pressed")).toBe("true")
  expect(dialog.hasAttribute("data-wrap")).toBe(true)
  expect(dialog.querySelectorAll(".gui-v2-turn-patch-section")[0]).toBe(sections[0])
})

test("copies the raw patch sequence with feedback and preserves Escape default close", async () => {
  const writeText = vi.fn(async (_text: string) => {})
  const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  const previousExec = Object.getOwnPropertyDescriptor(document, "execCommand")
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  Object.defineProperty(document, "execCommand", { configurable: true, value: () => false })

  try {
    const root = mount([patchOne, patchTwo], ["old/demo.ts", "lib/demo.ts"])
    root.querySelector<HTMLButtonElement>('[data-action="turn-patch"]')!.click()
    const dialog = root.querySelector<HTMLDialogElement>("dialog.gui-v2-turn-patch")!
    await waitFor(() => !!dialog.querySelector('[data-action="turn-patch-copy"]'), "copy button")
    const path = "old/demo.ts → lib/demo.ts → src/demo.ts"
    expect(dialog.querySelector(".gui-v2-turn-patch-path")?.textContent).toBe(path)
    expect(dialog.getAttribute("aria-label")).toContain(path)

    dialog.querySelector<HTMLButtonElement>('[data-action="turn-patch-copy"]')!.click()
    await waitFor(
      () => dialog.querySelector('[data-action="turn-patch-copy"]')?.getAttribute("data-copy") === "copied",
      "copied state",
    )
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText.mock.calls[0]?.[0]).toBe(`${patchOne}\n\n${patchTwo}`)

    let windowSawEscape = false
    const onWindowKey = () => { windowSawEscape = true }
    window.addEventListener("keydown", onWindowKey)
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    dialog.dispatchEvent(escape)
    window.removeEventListener("keydown", onWindowKey)
    expect(windowSawEscape).toBe(false)
    expect(escape.defaultPrevented).toBe(false)

    dialog.close()
    expect(dialog.open).toBe(false)
  } finally {
    if (previousClipboard) Object.defineProperty(navigator, "clipboard", previousClipboard)
    else delete (navigator as { clipboard?: unknown }).clipboard
    if (previousExec) Object.defineProperty(document, "execCommand", previousExec)
    else delete (document as unknown as { execCommand?: unknown }).execCommand
  }
})
