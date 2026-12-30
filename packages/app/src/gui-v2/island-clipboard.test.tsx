import { afterEach, expect, spyOn, test } from "bun:test"
import { render } from "solid-js/web"
import { MAX_ATTACHMENT_BYTES } from "@/components/prompt-input/attachment-budget"
import {
  CLIPBOARD_BYTES,
  CLIPBOARD_LIMIT,
  CLIPBOARD_MIME,
  CLIPBOARD_TEXT_BYTES,
  clipboardText,
  createIslandClipboard,
  type ClipboardItem,
  type ClipboardSource,
} from "./island-clipboard"
import { IslandClipboardCapture, IslandClipboardPanel } from "./island-clipboard-panel"
import type { ClipboardStorage } from "./island-clipboard-storage"

const cleanups: Array<() => void> = []
const source: ClipboardSource = {
  href: "#code/project/one",
  title: "Review",
  directory: "/project",
  sessionID: "one",
  messageID: "message-one",
  path: "src/main.ts",
  line: 12,
  revision: "worktree",
}

function memoryStorage(initial: ClipboardItem[] = []) {
  const rows = new Map(initial.map((item) => [item.id, item]))
  const calls: string[] = []
  const storage: ClipboardStorage = {
    async load() {
      calls.push("load")
      return [...rows.values()]
    },
    async put(item) {
      calls.push("put")
      rows.set(item.id, item)
    },
    async remove(id) {
      calls.push("remove")
      rows.delete(id)
    },
    async clear() {
      calls.push("clear")
      rows.clear()
    },
    close() {
      calls.push("close")
    },
  }
  return { rows, calls, storage }
}

function clipboard(initial: ClipboardItem[] = []) {
  const memory = memoryStorage(initial)
  const value = createIslandClipboard({ scope: "test", storage: memory.storage, source: () => source })
  cleanups.push(value.dispose)
  return { value, memory }
}

async function waitFor(check: () => boolean) {
  const until = Date.now() + 1500
  while (!check()) {
    if (Date.now() >= until) throw new Error("clipboard state did not arrive")
    await Bun.sleep(5)
  }
}

afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  document.body.replaceChildren()
})

test("latest edit clipboard entries keep the exact hunk after reload", async () => {
  const latest = { ...source, revision: "latest" as const, patchRow: 18 }
  const { value, memory } = clipboard()
  expect(await value.add({ text: "changed twice", source: latest })).toBe(1)
  await value.settled()
  const { value: restored } = clipboard([...memory.rows.values()])
  await restored.load()
  expect(restored.state.items[0]?.source).toEqual(latest)
})

test("a text and file batch keeps its order and sources until explicitly inserted into a draft", async () => {
  const { value: c, memory } = clipboard()
  const image = new File(["image"], "shot.png", { type: "image/png" })
  const log = new File(["error"], "build.log", { type: "text/plain" })
  const inserted: Array<readonly ClipboardItem[]> = []
  c.register({
    available: () => true,
    async insert(items) {
      inserted.push(items)
      return true
    },
  })
  expect(memory.calls).toEqual([])
  expect(await c.add({ text: "check this", files: [image, log], source })).toBe(3)
  await c.settled()
  expect(inserted).toHaveLength(0)
  expect(memory.rows.size).toBe(3)
  expect(await c.insert()).toBe(true)
  expect(inserted[0]!.map((item) => item.text ?? item.file?.name)).toEqual(["check this", "shot.png", "build.log"])
  expect(inserted[0]!.every((item) => item.source?.messageID === source.messageID)).toBe(true)
  expect(inserted[0]![1]!.file).toBe(image)
  expect(clipboardText(inserted[0]!)).toBe("【Review · src/main.ts:12】\ncheck this")
  expect(c.state.items).toHaveLength(3)
  expect(c.state.message).toBe("inserted")

  const restored = createIslandClipboard({ scope: "test", storage: memory.storage })
  cleanups.push(restored.dispose)
  await restored.load()
  expect(restored.state.items.map((item) => item.id)).toEqual(c.state.items.map((item) => item.id))
  expect(restored.state.items.find((item) => item.file?.name === "build.log")?.file).toBe(log)
  await restored.clear()
  await restored.settled()
  expect(memory.rows.size).toBe(0)
})

test("count and UTF-8 limits reject excess content without replacing saved items", async () => {
  const { value: c } = clipboard()
  expect(await c.add({ text: "x".repeat(CLIPBOARD_TEXT_BYTES + 1) })).toBe(0)
  expect(await c.add({ text: "界".repeat(Math.ceil(CLIPBOARD_TEXT_BYTES / 3)) })).toBe(0)
  expect(c.select({ text: "x".repeat(CLIPBOARD_TEXT_BYTES + 1) })).toBe(false)
  expect(c.state.selection).toBeUndefined()
  for (let index = 0; index < CLIPBOARD_LIMIT; index++) expect(await c.add({ text: `item ${index}` })).toBe(1)
  const ids = c.state.items.map((item) => item.id)
  expect(await c.add({ text: "overflow" })).toBe(0)
  expect(c.state.message).toBe("limit")
  expect(c.state.items.map((item) => item.id)).toEqual(ids)
})

test("dragging an in-app image stores its bytes and source instead of an expiring blob URL", async () => {
  const { value: c } = clipboard()
  using fetched = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(new Blob(["pixels"], { type: "image/png" })),
  )
  c.imageDrag("blob:test-image", "screen.png", source)
  const transfer = {
    files: [],
    types: ["text/uri-list"],
    getData: (type: string) => (type === "text/uri-list" ? "blob:test-image" : ""),
  } as unknown as DataTransfer
  expect(await c.drop(transfer)).toBe(1)
  expect(fetched).toHaveBeenCalledTimes(1)
  expect(c.state.items[0]?.file?.name).toBe("screen.png")
  expect(c.state.items[0]?.file?.size).toBe(6)
  expect(c.state.items[0]?.source).toEqual(source)
  expect(c.state.items[0]?.text).toBeUndefined()
})

test("single file and aggregate byte limits apply before accepting attachments", async () => {
  const { value: c } = clipboard()
  const huge = new File([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)], "too-big.bin")
  expect(await c.add({ files: [huge] })).toBe(0)
  const chunk = new File([new Uint8Array(CLIPBOARD_BYTES / 3)], "part.bin")
  expect(await c.add({ files: [chunk, chunk, chunk] })).toBe(3)
  expect(await c.add({ text: "x" })).toBe(0)
  expect(c.state.items.reduce((bytes, item) => bytes + (item.file?.size ?? 0), 0)).toBe(CLIPBOARD_BYTES)
})

test("unknown cross-window drag IDs fall back to both files and text before the protected store is cleared", async () => {
  const { value: c } = clipboard()
  const transfer = new DataTransfer()
  const file = new File(["image"], "shot.png", { type: "image/png" })
  transfer.setData(CLIPBOARD_MIME, JSON.stringify({ scope: "test", ids: ["from-another-window"] }))
  transfer.setData("text/plain", "the note with this screenshot")
  transfer.items.add(file)
  expect(c.readDrag(transfer)).toBeUndefined()
  const done = c.drop(transfer, source)
  transfer.clearData()
  transfer.items.clear()
  expect(await done).toBe(2)
  expect(c.state.items.some((item) => item.text === "the note with this screenshot")).toBe(true)
  expect(c.state.items.find((item) => item.file)?.file).toBe(file)

  const local = new DataTransfer()
  local.setData(CLIPBOARD_MIME, JSON.stringify({ scope: "test", ids: c.state.items.map((item) => item.id) }))
  expect(c.readDrag(local)).toHaveLength(2)
  await c.drop(local)
  expect(c.state.items).toHaveLength(2)
})

test("a full clipboard keeps the typed note on Enter and clears it only after accepting it", async () => {
  const { value: c } = clipboard(
    Array.from({ length: CLIPBOARD_LIMIT }, (_, index) => ({
      id: `item-${index}`,
      created: index + 1,
      text: `saved ${index}`,
    })),
  )
  await c.load()
  cleanups.push(render(() => <IslandClipboardPanel clipboard={c} />, document.body))
  const field = document.querySelector<HTMLTextAreaElement>(".island-clipboard-paste")!
  field.value = "keep my note"
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
  await waitFor(() => c.state.message === "limit")
  expect(field.value).toBe("keep my note")
  c.remove(c.state.items[0]!.id)
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
  await waitFor(() => field.value === "")
  expect(c.state.items.some((item) => item.text === "keep my note")).toBe(true)
})

test("disposing an older composer cannot unregister the current draft and failed insertion keeps the items", async () => {
  const { value: c } = clipboard()
  const calls: string[] = []
  await c.add({ text: "retained" })
  const old = c.register({
    available: () => true,
    async insert() {
      calls.push("old")
      return true
    },
  })
  const current = c.register({
    available: () => true,
    async insert() {
      calls.push("current")
      return false
    },
  })
  old()
  expect(c.canInsert()).toBe(true)
  expect(await c.insert()).toBe(false)
  expect(calls).toEqual(["current"])
  expect(c.state.items[0]?.text).toBe("retained")
  expect(c.state.message).toBe("insertFailed")
  current()
  expect(c.canInsert()).toBe(false)
  expect(await c.insert()).toBe(false)
  expect(c.state.message).toBe("noComposer")
  expect(calls).toEqual(["current"])
})

test("selection capture is explicit and its document listeners detach when the capture UI is removed", async () => {
  const { value: first } = clipboard()
  const mount = (value: typeof first) =>
    render(
      () => (
        <div data-component="gui-v2">
          <textarea data-selection-test="" />
          <input inputMode="numeric" value="12" />
          <IslandClipboardCapture clipboard={value} />
        </div>
      ),
      document.body,
    )
  const dispose = mount(first)
  cleanups.push(dispose)
  await Bun.sleep(0)
  const select = () => {
    const field = document.querySelector<HTMLTextAreaElement>("[data-selection-test]")!
    field.value = "keep this passage"
    field.setSelectionRange(5, 9)
    field.dispatchEvent(new Event("pointerup", { bubbles: true }))
  }
  const page = document.querySelector<HTMLInputElement>("input")!
  page.select()
  page.dispatchEvent(new Event("pointerup", { bubbles: true }))
  expect(first.state.selection).toBeUndefined()
  expect(document.querySelector('[data-action="clipboard-selection"]')).toBeNull()
  select()
  expect(first.state.selection?.text).toBe("this")
  expect(first.state.items).toHaveLength(0)
  document.querySelector<HTMLButtonElement>('[data-action="clipboard-selection"]')!.click()
  await waitFor(() => first.state.items.length === 1)
  expect(first.state.items[0]?.source?.href).toBe(source.href)
  dispose()
  document.body.replaceChildren()
  first.select(undefined)
  const { value: second } = clipboard()
  cleanups.push(mount(second))
  await Bun.sleep(0)
  select()
  expect(second.state.selection?.text).toBe("this")
  expect(first.state.selection).toBeUndefined()
  expect(second.state.items).toHaveLength(0)
})

test("IME candidate Enter never stores a partial note and the next real Enter stores it once", async () => {
  const { value: c } = clipboard()
  await c.load()
  cleanups.push(render(() => <IslandClipboardPanel clipboard={c} />, document.body))
  const field = document.querySelector<HTMLTextAreaElement>(".island-clipboard-paste")!
  const enter = (code = 13, isComposing = false) => {
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    Object.defineProperties(key, { keyCode: { value: code }, isComposing: { value: isComposing } })
    return field.dispatchEvent(key)
  }

  field.value = "xuan"
  expect(enter(13, true)).toBe(true)
  field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
  expect(enter()).toBe(true)
  field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
  expect(enter(229)).toBe(true)
  expect(field.value).toBe("xuan")
  expect(c.state.items).toHaveLength(0)

  field.value = "选"
  expect(enter()).toBe(false)
  await waitFor(() => field.value === "")
  expect(c.state.items.map((item) => item.text)).toEqual(["选"])
})
